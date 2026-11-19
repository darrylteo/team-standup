// Audio in: the microphone as 16 kHz mono samples, or a recorded file decoded to the same.
import { SAMPLE_RATE } from "../../shared/transcript";

// Collects 128-sample render quanta into ~0.25 s blocks before posting them to the page.
const TAP = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("standup-tap", Tap);
`;

export interface MicCapture {
  stop: () => void;
  /** Loudness of the last block, 0..1, for the level meter. */
  level: () => number;
}

/**
 * Start the microphone with the browser's call processing off (echo cancelling, noise suppression, gain control).
 * That processing hurts far-field speech, and enrolment and meetings must hear voices the same way.
 */
export async function openMic(onSamples: (block: Float32Array) => void): Promise<MicCapture> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't record audio here. Use Chrome or Edge on the meeting laptop.");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const url = URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }));
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);
  const src = ctx.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(ctx, "standup-tap");
  let last = 0;
  tap.port.onmessage = (ev: MessageEvent<Float32Array>) => {
    let sum = 0;
    for (let i = 0; i < ev.data.length; i++) sum += ev.data[i] * ev.data[i];
    last = Math.min(1, Math.sqrt(sum / ev.data.length) * 4);
    onSamples(ev.data);
  };
  src.connect(tap);
  // Some browsers only pull audio through a node that reaches the output; a muted gain keeps the room silent.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  tap.connect(mute).connect(ctx.destination);
  let lock: WakeLockSentinel | null = null;
  const relock = async () => {
    if (document.visibilityState === "visible") lock = await navigator.wakeLock?.request("screen").catch(() => null);
  };
  void relock();
  document.addEventListener("visibilitychange", relock);
  return {
    stop: () => {
      document.removeEventListener("visibilitychange", relock);
      void lock?.release().catch(() => undefined);
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
    level: () => last,
  };
}

/** Decode a recorded file (WAV, MP3, M4A, WebM, MP4…) to 16 kHz mono. Very long files may not fit in memory. */
export async function decodeFile(file: File): Promise<Float32Array> {
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    if (audio.numberOfChannels === 1) return audio.getChannelData(0);
    const out = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < out.length; i++) out[i] += ch[i] / audio.numberOfChannels;
    }
    return out;
  } catch {
    throw new Error("This file couldn't be read as audio. Try a WAV, MP3, M4A or MP4 file.");
  } finally {
    void ctx.close();
  }
}
