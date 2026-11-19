// The meeting recorder. One per page, kept outside React so it keeps going while people switch tabs in the app.
// Audio (microphone or a file) → pieces of 20–30 s cut at quiet moments → voice windows named against the team's
// voiceprints → the piece is saved locally, then sent as WAV to the Worker, which transcribes it with Whisper.
import {
  encodeWav,
  matchVoice,
  nextCut,
  SAMPLE_RATE,
  smoothWindows,
  WINDOW_MS,
  windowStarts,
  type TranscriptSegment,
  type Voiceprint,
  type VoiceWindow,
} from "../../shared/transcript";
import { projectApi } from "../api";
import { decodeFile, openMic, type MicCapture } from "./capture";
import { audioSummaries, deleteMeetingAudio, KEEP_DAYS, markUploaded, meetingKey, piecesFor, savePiece, type StoredPiece } from "./store";
import { embed } from "./voice";

export type RecorderStatus = "idle" | "starting" | "recording" | "paused" | "finishing" | "done" | "error";

export interface RecorderState {
  status: RecorderStatus;
  mode: "mic" | "file" | null;
  projectId: number | null;
  date: string | null;
  recordedMs: number; // audio taken in so far (pauses excluded)
  totalMs: number | null; // file length, when transcribing a file
  sent: number; // pieces transcribed
  queued: number; // pieces waiting for the voice model or the server
  failed: number; // pieces kept locally after the upload failed
  voices: number; // people with voiceprints
  error: string | null;
}

const IDLE: RecorderState = { status: "idle", mode: null, projectId: null, date: null, recordedMs: 0, totalMs: null, sent: 0, queued: 0, failed: 0, voices: 0, error: null };

let state: RecorderState = IDLE;
const listeners = new Set<(s: RecorderState) => void>();
const segmentListeners = new Set<(key: string, segs: TranscriptSegment[]) => void>();
const set = (patch: Partial<RecorderState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
};

export const recorderState = () => state;
export function onRecorder(l: (s: RecorderState) => void): () => void {
  listeners.add(l);
  l(state);
  return () => listeners.delete(l);
}
/** New transcript lines as each piece comes back from the server. */
export function onSegments(l: (key: string, segs: TranscriptSegment[]) => void): () => void {
  segmentListeners.add(l);
  return () => segmentListeners.delete(l);
}

// Closing or reloading the tab mid-recording stops the microphone, so the browser asks first.
window.addEventListener("beforeunload", (e) => {
  if (["recording", "paused", "finishing"].includes(state.status) || state.queued > 0) e.preventDefault();
});

// ---------- the pipeline ----------

let mic: MicCapture | null = null;
let pending: Float32Array[] = [];
let pendingLen = 0;
let consumed = 0; // samples already cut into pieces
let seq = 0;
let prints: Voiceprint[] = [];
let presenter: () => number | null = () => null;
let chain: Promise<void> = Promise.resolve();

function takePending(): Float32Array {
  const all = new Float32Array(pendingLen);
  let at = 0;
  for (const b of pending) {
    all.set(b, at);
    at += b.length;
  }
  return all;
}

/** Add audio; cut and queue every piece that is ready. */
function feed(block: Float32Array | null, final = false) {
  if (block) {
    pending.push(block);
    pendingLen += block.length;
    set({ recordedMs: Math.round(((consumed + pendingLen) / SAMPLE_RATE) * 1000) });
  }
  for (;;) {
    if (!pendingLen) return;
    const all = takePending();
    const cut = nextCut(all, final);
    if (cut === null) {
      pending = [all];
      return;
    }
    const piece = all.slice(0, cut);
    pending = cut < all.length ? [all.slice(cut)] : [];
    pendingLen = all.length - cut;
    queuePiece(piece, Math.round((consumed / SAMPLE_RATE) * 1000), presenter());
    consumed += cut;
  }
}

function queuePiece(samples: Float32Array, startMs: number, presenterId: number | null) {
  const n = seq++;
  const key = meetingKey(state.projectId!, state.date!);
  set({ queued: state.queued + 1 });
  chain = chain.then(() => processPiece(key, n, samples, startMs, presenterId)).catch(() => undefined);
}

async function nameWindows(samples: Float32Array, startMs: number): Promise<VoiceWindow[]> {
  if (!prints.length) return [];
  const starts = windowStarts(startMs, (samples.length / SAMPLE_RATE) * 1000);
  const clips = starts.map((t) => {
    const from = Math.round(((t - startMs) / 1000) * SAMPLE_RATE);
    return samples.subarray(from, from + (WINDOW_MS / 1000) * SAMPLE_RATE);
  });
  const vectors = await embed(clips);
  const labels = vectors.map((v) => matchVoice(v, prints));
  return smoothWindows(starts.map((t, i) => ({ start_ms: t, end_ms: t + WINDOW_MS, member_id: labels[i].member_id, score: Math.round(labels[i].score * 1000) / 1000 })));
}

async function processPiece(key: string, n: number, samples: Float32Array, startMs: number, presenterId: number | null) {
  // Keep the audio first, so closing the tab while the voice model runs loses nothing.
  const piece: StoredPiece = {
    key,
    seq: n,
    start_ms: startMs,
    duration_ms: Math.round((samples.length / SAMPLE_RATE) * 1000),
    wav: encodeWav(samples),
    windows: [],
    presenter_id: presenterId,
    uploaded: false,
  };
  const keep = () => savePiece(piece).catch((err) => console.warn("couldn't keep a local copy of the piece", err));
  await keep();
  try {
    piece.windows = await nameWindows(samples, startMs);
    await keep();
  } catch (err) {
    console.warn("voice model unavailable; lines will be unnamed", err);
  }
  const ok = await sendPiece(piece);
  set({ queued: state.queued - 1, sent: state.sent + (ok ? 1 : 0), failed: state.failed + (ok ? 0 : 1) });
}

const toBase64 = (bytes: Uint8Array) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([new Uint8Array(bytes)]));
  });

/** Send one piece, retrying twice. Returns false if it stays local (it can be sent again from the transcript page). */
async function sendPiece(p: StoredPiece, projectId = Number(p.key.split("/")[0]), date = p.key.split("/")[1]): Promise<boolean> {
  const audio = await toBase64(p.wav);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await projectApi<{ segments: TranscriptSegment[] }>(projectId, `/meetings/${date}/transcript/pieces`, {
        body: { seq: p.seq, start_ms: p.start_ms, duration_ms: p.duration_ms, audio, windows: p.windows, presenter_id: p.presenter_id },
      });
      await markUploaded(p.key, p.seq).catch(() => undefined);
      segmentListeners.forEach((l) => l(p.key, res.segments));
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      if (status >= 400 && status < 500) return false; // the server refused it; retrying won't help
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return false;
}

async function loadVoiceprints(projectId: number) {
  try {
    const res = await projectApi<{ voiceprints: Voiceprint[] }>(projectId, "/voiceprints");
    prints = res.voiceprints;
  } catch {
    prints = [];
  }
  set({ voices: prints.length });
}

function reset(projectId: number, date: string, mode: "mic" | "file", firstSeq: number, startSamples: number) {
  pending = [];
  pendingLen = 0;
  consumed = startSamples;
  seq = firstSeq;
  chain = Promise.resolve();
  state = { ...IDLE, status: "starting", mode, projectId, date, recordedMs: Math.round((startSamples / SAMPLE_RATE) * 1000) };
  set({});
}

/** Continue an earlier recording of the same meeting after the pieces already stored here. */
async function resumePoint(projectId: number, date: string): Promise<{ seq: number; samples: number }> {
  const ps = await piecesFor(meetingKey(projectId, date)).catch(() => [] as StoredPiece[]);
  const last = ps[ps.length - 1];
  return last ? { seq: last.seq + 1, samples: Math.round(((last.start_ms + last.duration_ms) / 1000) * SAMPLE_RATE) } : { seq: 0, samples: 0 };
}

// ---------- controls ----------

/**
 * Ask the browser to keep this site's storage when the disk runs low. Without it the recording is "best effort" and
 * may be cleared under storage pressure. Chrome and Edge decide silently from how much the site is used; Firefox asks.
 * The browser's own "clear site data" still removes it, and Safari clears it after 7 days without a visit.
 */
function keepStorage() {
  void navigator.storage?.persist?.().catch(() => false);
}

/** Record the room. `whoIsPresenting` is read as each piece is cut, as a fallback name for unclear voices. */
export async function startRecording(projectId: number, date: string, whoIsPresenting: () => number | null) {
  if (state.status === "recording" || state.status === "paused" || state.status === "starting") return;
  keepStorage();
  const from = await resumePoint(projectId, date);
  reset(projectId, date, "mic", from.seq, from.samples);
  presenter = whoIsPresenting;
  await loadVoiceprints(projectId);
  try {
    mic = await openMic((block) => {
      if (state.status === "recording") feed(block);
    });
    set({ status: "recording" });
  } catch (err) {
    const denied = (err as Error).name === "NotAllowedError";
    set({ status: "error", error: denied ? "The browser wasn't allowed to use the microphone. Allow it in the address bar and try again." : (err as Error).message });
  }
}

export function pauseRecording() {
  if (state.status === "recording") set({ status: "paused" });
}
export function resumeRecording() {
  if (state.status === "paused") set({ status: "recording" });
}

/** Stop and send what's left. Resolves once every piece has been sent or kept locally. */
export async function stopRecording() {
  if (state.status !== "recording" && state.status !== "paused") return;
  mic?.stop();
  mic = null;
  set({ status: "finishing" });
  feed(null, true);
  await chain;
  set({ status: "done" });
}

/** Transcribe a recording made elsewhere (a phone, Teams, a video). Runs as fast as the voice model allows. */
export async function transcribeFile(projectId: number, date: string, file: File) {
  if (state.status === "recording" || state.status === "paused" || state.status === "finishing" || (state.status === "starting" && state.mode)) return;
  keepStorage();
  reset(projectId, date, "file", (await resumePoint(projectId, date)).seq, 0);
  presenter = () => null;
  try {
    await loadVoiceprints(projectId);
    const samples = await decodeFile(file);
    set({ status: "recording", totalMs: Math.round((samples.length / SAMPLE_RATE) * 1000) });
    // Feed in 10 s blocks and let the queue drain as it goes, so memory stays flat on long files.
    const block = 10 * SAMPLE_RATE;
    for (let i = 0; i < samples.length; i += block) {
      feed(samples.subarray(i, Math.min(samples.length, i + block)).slice());
      while (state.queued > 2) await new Promise((r) => setTimeout(r, 200));
    }
    set({ status: "finishing" });
    feed(null, true);
    await chain;
    set({ status: "done" });
  } catch (err) {
    set({ status: "error", error: (err as Error).message });
  }
}

/** Send any pieces of this meeting that are stored here but never reached the server. */
export async function sendStoredPieces(projectId: number, date: string): Promise<number> {
  const ps = (await piecesFor(meetingKey(projectId, date))).filter((p) => !p.uploaded);
  let sent = 0;
  for (const p of ps) if (await sendPiece(p, projectId, date)) sent++;
  if (state.projectId === projectId && state.date === date) set({ failed: Math.max(0, state.failed - sent) });
  return sent;
}

/**
 * Free the space recordings take on this laptop. A meeting's audio goes once every piece has reached the server and
 * either its minutes are accepted or it is older than KEEP_DAYS. Unsent pieces are never deleted automatically.
 * Runs when the app opens and after minutes are accepted; the meeting being recorded is left alone.
 */
export async function cleanupAudio(): Promise<number> {
  let freed = 0;
  const all = await audioSummaries().catch(() => new Map());
  for (const s of all.values()) {
    const [pid, date] = s.key.split("/");
    if (s.unsent > 0 || (state.projectId === Number(pid) && state.date === date && state.status !== "idle" && state.status !== "done")) continue;
    let done = Date.now() - s.saved_at > KEEP_DAYS * 86_400_000;
    if (!done) {
      try {
        const tx = await projectApi<{ minutes: { accepted_at: string | null } | null }>(Number(pid), `/meetings/${date}/transcript`);
        done = !!tx.minutes?.accepted_at;
      } catch {
        continue; // no longer in that project, or offline: try again next time
      }
    }
    if (done) {
      await deleteMeetingAudio(s.key);
      freed += s.bytes;
    }
  }
  return freed;
}

/** Microphone loudness 0..1 for the level meter, or 0 when not recording. */
export const micLevel = () => (state.status === "recording" ? (mic?.level() ?? 0) : 0);
