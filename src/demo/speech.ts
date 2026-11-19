// Public demo only: the browser's own speech recognition stands in for Whisper on Workers AI, so recording in the demo
// costs us nothing. It listens while the recorder records and notes each phrase on the recorder's clock (pauses
// excluded). When the recorder sends a piece, src/demo/boot.ts hands the Worker an AI binding that answers with the
// phrases heard during that piece, so the real transcript route, local audio store and presenter naming all still run.
// Chrome and Edge send the audio to Google, Safari to Apple; Firefox has no speech recognition.
import { onRecorder, recorderState } from "../client/recorder/recorder";

interface Phrase {
  start_ms: number;
  end_ms: number;
  text: string;
}
interface Recognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}
type RecognitionCtor = new () => Recognition;

const Ctor = ((window as unknown as Record<string, unknown>).SpeechRecognition ?? (window as unknown as Record<string, unknown>).webkitSpeechRecognition) as
  | RecognitionCtor
  | undefined;
export const speechSupported = !!Ctor;

/** Tell the page why there will be no lines (shown on the Minutes tab). */
export const SPEECH_EVENT = "standup:speech";
const report = (message: string) => window.dispatchEvent(new CustomEvent(SPEECH_EVENT, { detail: message }));

// Recognition reports a phrase a moment after it is spoken; start times are pulled back by this much.
const LAG_MS = 800;

const phrases: Phrase[] = [];
const started = new Map<number, number>(); // result index → recorder time when the phrase was first heard
let rec: Recognition | null = null;
let listening = false;
let blocked = false;

const now = () => recorderState().recordedMs;

function listen() {
  if (!Ctor || listening || blocked) return;
  listening = true;
  started.clear();
  rec = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || "en-US";
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (!started.has(i)) started.set(i, Math.max(0, now() - LAG_MS));
      if (r.isFinal) {
        const text = r[0].transcript.trim();
        const start_ms = started.get(i)!;
        if (text) phrases.push({ start_ms, end_ms: Math.max(start_ms + 500, now()), text });
        started.set(i, -1); // finished; -1 keeps the index from being counted again
      }
    }
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      blocked = true;
      report("The browser wouldn't let the demo use speech recognition, so the audio is kept but no lines are written.");
    } else if (e.error === "network") report("Speech recognition couldn't reach its service; lines will resume when it can.");
  };
  // Chrome ends a session after a silence or about a minute; carry on while the recorder records.
  rec.onend = () => {
    listening = false;
    rec = null;
    if (recorderState().status === "recording" && recorderState().mode === "mic") listen();
  };
  try {
    rec.start();
  } catch {
    listening = false;
  }
}

function quiet() {
  if (rec) rec.stop();
}

if (Ctor)
  onRecorder((s) => {
    if (s.status === "starting") {
      phrases.length = 0;
      blocked = false;
    }
    if (s.status === "recording" && s.mode === "mic") listen();
    else quiet();
  });

/** Phrases still being heard that began before `endMs`. */
const unfinishedBefore = (endMs: number) => [...started.values()].some((t) => t >= 0 && t < endMs);

/**
 * What the AI binding answers for one piece, in Whisper's shape (seconds from the piece's start). Waits up to 4 s for
 * phrases still being finalised, since recognition lags the audio. The last piece also takes anything heard after it.
 */
export async function transcribePiece(startMs: number, durationMs: number): Promise<{ segments: { start: number; end: number; text: string }[] }> {
  const endMs = startMs + durationMs;
  for (let waited = 0; waited < 4000 && unfinishedBefore(endMs); waited += 200) await new Promise((r) => setTimeout(r, 200));
  const last = recorderState().status !== "recording" && recorderState().status !== "paused" && recorderState().queued <= 1;
  return {
    segments: phrases
      .filter((p) => p.start_ms >= startMs && (p.start_ms < endMs || last))
      .map((p) => {
        // The route keeps lines inside the piece, so a phrase heard after the last piece ended is pulled back into it.
        const s = Math.min(p.start_ms, endMs - 300);
        const e = Math.max(s + 300, Math.min(p.end_ms, endMs));
        return { start: (s - startMs) / 1000, end: (e - startMs) / 1000, text: p.text };
      }),
  };
}
