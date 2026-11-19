// The recorder's own copy of the meeting audio, in this browser's IndexedDB ("standup-recorder"), as 16 kHz WAV:
// about 115 MB an hour. A crash or a failed upload loses nothing, and the audio can be downloaded. The server never
// keeps audio. Sent audio is deleted when the minutes are accepted or after KEEP_DAYS (recorder.ts, cleanupAudio);
// pieces that never reached the server stay until someone sends or deletes them on the Minutes tab.
import type { VoiceWindow } from "../../shared/transcript";

export interface StoredPiece {
  key: string; // "<project id>/<meeting date>"
  seq: number;
  start_ms: number;
  duration_ms: number;
  wav: Uint8Array;
  windows: VoiceWindow[];
  presenter_id: number | null;
  uploaded: boolean;
  saved_at?: number; // epoch ms when the piece was recorded
}

/** Sent audio is kept this long after recording, in case someone wants to download it, then deleted. */
export const KEEP_DAYS = 7;

/** What one meeting's stored audio amounts to, without loading the audio. */
export interface AudioSummary {
  key: string;
  bytes: number;
  pieces: number;
  unsent: number;
  saved_at: number; // newest piece
}

const DB_NAME = "standup-recorder";
let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("pieces", { keyPath: ["key", "seq"] }).createIndex("key", "key");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      opening = null;
      reject(req.error ?? new Error("This browser can't store the recording (IndexedDB is blocked)"));
    };
  });
  return opening;
}

function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction("pieces", mode);
        const req = run(t.objectStore("pieces"));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error ?? new Error("Couldn't save the recording piece"));
      }),
  );
}

export const meetingKey = (projectId: number, date: string) => `${projectId}/${date}`;

export const savePiece = (p: StoredPiece) => tx("readwrite", (s) => s.put({ ...p, saved_at: p.saved_at ?? Date.now() }));

/** Size and state of every meeting's stored audio, read one piece at a time so memory stays flat. */
export function audioSummaries(): Promise<Map<string, AudioSummary>> {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const out = new Map<string, AudioSummary>();
        const req = db.transaction("pieces", "readonly").objectStore("pieces").openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return resolve(out);
          const p = cur.value as StoredPiece;
          const s = out.get(p.key) ?? { key: p.key, bytes: 0, pieces: 0, unsent: 0, saved_at: 0 };
          s.bytes += p.wav.length;
          s.pieces++;
          if (!p.uploaded) s.unsent++;
          s.saved_at = Math.max(s.saved_at, p.saved_at ?? 0);
          out.set(p.key, s);
          cur.continue();
        };
        req.onerror = () => reject(req.error);
      }),
  );
}

export const piecesFor = (key: string) =>
  tx<StoredPiece[]>("readonly", (s) => s.index("key").getAll(key)).then((ps) => ps.sort((a, b) => a.seq - b.seq));

export async function markUploaded(key: string, seq: number) {
  const p = (await tx<StoredPiece | undefined>("readonly", (s) => s.get([key, seq]))) ?? null;
  if (p) await savePiece({ ...p, uploaded: true });
}

/** Delete one meeting's audio from this browser (all of its pieces, by key range, without loading them). */
export const deleteMeetingAudio = (key: string) => tx("readwrite", (s) => s.delete(IDBKeyRange.bound([key, -Infinity], [key, Infinity])));

/** One WAV of the whole recording, built from the stored pieces (each piece is a 44-byte header plus PCM). */
export function joinWav(pieces: StoredPiece[]): Blob {
  const pcm = pieces.map((p) => p.wav.subarray(44));
  const bytes = pcm.reduce((n, b) => n + b.length, 0);
  const head = new Uint8Array(pieces[0]?.wav.subarray(0, 44) ?? new Uint8Array(44));
  const v = new DataView(head.buffer);
  v.setUint32(4, 36 + bytes, true);
  v.setUint32(40, bytes, true);
  return new Blob([head, ...pcm.map((b) => new Uint8Array(b))], { type: "audio/wav" });
}
