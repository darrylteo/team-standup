/// <reference lib="webworker" />
// Speaker embeddings in a Web Worker, so the page stays smooth while the model runs. The model (ERes2Net, 3D-Speaker,
// 26 MB) downloads from Hugging Face once, is checked against its SHA-256 and kept in the browser's Cache Storage.
// Messages: { id, clips: Float32Array[] } → { id, vectors } or { id, error }. Features: shared/fbank.ts.
import * as ort from "onnxruntime-web/wasm"; // CPU only: its WebAssembly file is half the size of the WebGPU build's
import { speakerFeatures } from "../../shared/fbank";
import { normalise } from "../../shared/transcript";

// Pinned to a commit of csukuangfj/speaker-embedding-models (sherpa-onnx's export of iic/speech_eres2net_sv_en_voxceleb_16k),
// so the file cannot change under us. To move the model, change all three constants and VOICE_MODEL (docs/MAINTAINING.md).
const MODEL_URL =
  "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx";
const MODEL_SHA256 = "c59158379255ad66e161679cca6af8d52d51e389e3224ab7d7a7baae295c2db5";
const MODEL_BYTES = 26_485_263;
const CACHE_NAME = "standup-voice-model";

// The runtime's WebAssembly files come from jsDelivr, the same place transformers.js got them (public/.assetsignore).
ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;
// Several threads when the page is cross-origin isolated (COOP/COEP headers); about twice as fast as one.
ort.env.wasm.numThreads = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 2));

async function download(): Promise<Uint8Array> {
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  const hit = await cache?.match(MODEL_URL);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  // Hugging Face answers 404, without CORS headers, to any request whose Referer is on *.workers.dev, so send none.
  const res = await fetch(MODEL_URL, { referrerPolicy: "no-referrer" });
  if (!res.ok || !res.body) throw new Error(`The voice model download failed (${res.status})`);
  const total = Number(res.headers.get("content-length")) || MODEL_BYTES;
  const bytes = new Uint8Array(total);
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > bytes.length) throw new Error("The voice model download was larger than expected");
    bytes.set(value, got);
    got += value.length;
    postMessage({ type: "progress", progress: (got / total) * 100 });
  }
  const model = bytes.subarray(0, got);
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", model))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== MODEL_SHA256) throw new Error("The voice model download did not match its checksum, so it was not used");
  await cache?.put(MODEL_URL, new Response(model, { headers: { "content-type": "application/octet-stream" } })).catch(() => undefined);
  return model;
}

let ready: Promise<ort.InferenceSession> | null = null;

function load() {
  ready ??= (async () => {
    const session = await ort.InferenceSession.create(await download(), { executionProviders: ["wasm"] });
    postMessage({ type: "ready" });
    return session;
  })();
  ready.catch(() => (ready = null)); // let the next request try again
  return ready;
}

self.onmessage = async (ev: MessageEvent<{ id: number; clips?: Float32Array[]; warm?: boolean }>) => {
  const { id, clips, warm } = ev.data;
  try {
    const session = await load();
    if (warm) return postMessage({ id, vectors: [] });
    const vectors: number[][] = [];
    for (const clip of clips ?? []) {
      const { data, frames } = speakerFeatures(clip);
      const out = await session.run({ x: new ort.Tensor("float32", data, [1, frames, 80]) });
      vectors.push(normalise(out.embedding.data as Float32Array));
    }
    postMessage({ id, vectors });
  } catch (err) {
    postMessage({ id, error: (err as Error).message || "The voice model failed to run" });
  }
};
