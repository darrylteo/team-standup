// Main-thread handle on the voice model worker. One worker per page, created on first use.

type Pending = { resolve: (v: number[][]) => void; reject: (e: Error) => void };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();
const listeners = new Set<(s: VoiceModelStatus) => void>();

export type VoiceModelStatus = { state: "idle" | "loading" | "ready" | "error"; progress: number; error?: string };
let status: VoiceModelStatus = { state: "idle", progress: 0 };
const setStatus = (s: VoiceModelStatus) => {
  status = s;
  listeners.forEach((l) => l(s));
};

function start(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./voice.worker.ts", import.meta.url), { type: "module" });
  setStatus({ state: "loading", progress: 0 });
  worker.onmessage = (ev: MessageEvent<{ type?: string; progress?: number; id?: number; vectors?: number[][]; error?: string }>) => {
    const d = ev.data;
    if (d.type === "progress") return setStatus({ state: "loading", progress: Math.round(d.progress ?? 0) });
    if (d.type === "ready") return setStatus({ state: "ready", progress: 100 });
    const p = d.id !== undefined ? pending.get(d.id) : undefined;
    if (!p) return;
    pending.delete(d.id!);
    if (d.error) {
      if (status.state !== "ready") setStatus({ state: "error", progress: 0, error: d.error });
      p.reject(new Error(d.error));
    } else p.resolve(d.vectors ?? []);
  };
  worker.onerror = (e) => {
    setStatus({ state: "error", progress: 0, error: e.message || "The voice model couldn't start" });
    pending.forEach((p) => p.reject(new Error("The voice model stopped")));
    pending.clear();
    worker = null;
  };
  return worker;
}

/** Unit-length speaker embeddings for each 16 kHz clip. Loads the model on first use. */
export function embed(clips: Float32Array[]): Promise<number[][]> {
  const w = start();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, clips });
  });
}

/** Start downloading the model ahead of time (e.g. when the Record button appears). */
export const warmVoiceModel = () => embed([]).catch(() => undefined);

export function onVoiceModel(l: (s: VoiceModelStatus) => void): () => void {
  listeners.add(l);
  l(status);
  return () => listeners.delete(l);
}
