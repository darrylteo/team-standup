// Meeting transcript logic shared by the recorder (browser), the Worker and the tests. Pure: no I/O.
// How the pieces fit together is in docs/TRANSCRIPTION.md.

export const SAMPLE_RATE = 16_000;
/**
 * Voice windows: 3 s of audio every 3 s, aligned to the start of the recording. On the AMI test a 3 s hop named
 * speakers as well as a 1.5 s hop (95% right after smoothing) for half the work, which a laptop needs to keep up.
 */
export const WINDOW_MS = 3_000;
export const HOP_MS = 3_000;
/** The recorder cuts a piece at the quietest moment between these lengths. */
export const PIECE_MIN_MS = 20_000;
export const PIECE_MAX_MS = 30_000;
/**
 * A window names someone only if their score (cosine, mean of their 3 closest samples) is at least this and beats
 * the runner-up by MARGIN. Tuned on the AMI meeting corpus (4 people, one distant microphone, enrolled from one meeting
 * and tested on the other, both ways): 91 to 98% of solo-speech windows get a name, 99.8% or more of those are right
 * after smoothing, and someone who never enrolled is named by mistake in 0 to 1% of windows (docs/TRANSCRIPTION.md,
 * "How it was tested"). Scores are on ERes2Net's scale: the right person's median is about 0.6, a wrong one's about 0.3.
 */
export const VOICE_THRESHOLD = 0.4;
export const VOICE_MARGIN = 0.05;
/** Enrolment cuts each voice sample into 3 s clips; each clip's embedding is one vector of the person's voiceprint. */
export const ENROL_CLIP_MS = 3_000;
export const MAX_VOICE_SAMPLE_BYTES = 1_000_000;
/** One recorder piece: 30 s of 16-bit 16 kHz mono WAV is 960 KB, so 1.2 MB leaves room. */
export const MAX_PIECE_BYTES = 1_200_000;
/** The speaker model the recorder and enrolment use. Embeddings from a different model are never compared. */
export const VOICE_MODEL = "3dspeaker/eres2net-sv-en-voxceleb-16k";

export type SpeakerSource = "voice" | "presenter" | "person";

/** One voice window's verdict, in ms from the start of the recording. */
export interface VoiceWindow {
  start_ms: number;
  end_ms: number;
  member_id: number | null;
  score: number;
}

export interface Voiceprint {
  member_id: number;
  vectors: number[][]; // unit-length embeddings, one per 3 s of enrolled speech
}

/** A stretch of speech as Whisper returns it, in seconds from the start of the piece. */
export interface RawSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscriptSegment {
  id: number;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker_id: number | null;
  speaker_source: SpeakerSource | null;
  score: number | null;
}

// ---------- audio ----------

/** 16-bit PCM WAV bytes for mono float samples in [-1, 1]. */
export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const ascii = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

/** True for a RIFF/WAVE header. Only the first 12 bytes are needed, so the Worker can check base64 cheaply. */
export const isWav = (b: Uint8Array) =>
  b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WAVE";

/** Decode just enough of a base64 string to read its header. */
export function base64Head(b64: string, bytes = 12): Uint8Array {
  const bin = atob(b64.slice(0, Math.ceil(bytes / 3) * 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

/** Decoded size of a base64 string without decoding it. */
export const base64Bytes = (b64: string) => Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

/** Loudness per frame (root mean square), used to find quiet moments to cut at. */
export function frameLevels(samples: Float32Array, frame = SAMPLE_RATE / 10): number[] {
  const out: number[] = [];
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) sum += samples[j] * samples[j];
    out.push(Math.sqrt(sum / frame));
  }
  return out;
}

/**
 * Where to end the next piece, in samples from the start of `pending`, or null to keep listening.
 * Cuts at the quietest 100 ms frame between PIECE_MIN_MS and PIECE_MAX_MS so words are rarely split;
 * `final` flushes whatever is left when recording stops.
 */
export function nextCut(pending: Float32Array, final = false): number | null {
  const frame = SAMPLE_RATE / 10;
  const min = (PIECE_MIN_MS / 1000) * SAMPLE_RATE;
  const max = (PIECE_MAX_MS / 1000) * SAMPLE_RATE;
  if (pending.length < max) return final && pending.length > 0 ? pending.length : null;
  const levels = frameLevels(pending.subarray(min, max), frame);
  let best = 0;
  for (let i = 1; i < levels.length; i++) if (levels[i] < levels[best]) best = i;
  return min + best * frame + frame / 2;
}

// ---------- voices ----------

export function normalise(v: ArrayLike<number>): number[] {
  const out = Array.from(v);
  const n = Math.hypot(...out) || 1;
  return out.map((x) => x / n);
}

const dot = (a: number[], b: number[]) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/**
 * How much a window sounds like one person: the mean of its 3 best matches among their enrolled clips. On the AMI
 * test this beat a single averaged voiceprint (92% against 84% after smoothing), since voices vary within a person.
 */
export function voiceScore(embedding: number[], vectors: number[][]): number {
  const best = vectors.map((v) => dot(embedding, v)).sort((a, b) => b - a).slice(0, 3);
  return best.length ? best.reduce((s, x) => s + x, 0) / best.length : 0;
}

/** Name one window: the closest voiceprint, if it is close enough and clearly closer than the next person. */
export function matchVoice(embedding: number[], prints: Voiceprint[]): { member_id: number | null; score: number } {
  const scored = prints.filter((p) => p.vectors.length).map((p) => ({ id: p.member_id, s: voiceScore(embedding, p.vectors) }));
  scored.sort((a, b) => b.s - a.s);
  if (!scored.length) return { member_id: null, score: 0 };
  const [best, next] = scored;
  const clear = best.s >= VOICE_THRESHOLD && (!next || best.s - next.s >= VOICE_MARGIN);
  return { member_id: clear ? best.id : null, score: best.s };
}

/** The 3 s clips enrolment takes from a voice sample (start offsets in samples); a short tail is dropped. */
export function enrolClips(length: number): number[] {
  const n = (ENROL_CLIP_MS / 1000) * SAMPLE_RATE;
  const out: number[] = [];
  for (let at = 0; at + n <= length; at += n) out.push(at);
  return out;
}

/** Start times of the voice windows that fit inside one piece, aligned to the recording's 3 s grid. */
export function windowStarts(pieceStartMs: number, pieceLengthMs: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(pieceStartMs / HOP_MS) * HOP_MS; t + WINDOW_MS <= pieceStartMs + pieceLengthMs; t += HOP_MS) out.push(t);
  return out;
}

/** Majority vote over each window and its neighbour either side, which removes one-window flips. */
export function smoothWindows(ws: VoiceWindow[], reach = 1): VoiceWindow[] {
  return ws.map((w, i) => {
    const counts = new Map<number | null, number>();
    for (const n of ws.slice(Math.max(0, i - reach), i + reach + 1)) counts.set(n.member_id, (counts.get(n.member_id) ?? 0) + 1);
    const [top, topCount] = [...counts].sort((a, b) => b[1] - a[1])[0];
    return topCount > (counts.get(w.member_id) ?? 0) ? { ...w, member_id: top } : w;
  });
}

/**
 * Name each Whisper segment by the windows that overlap it: the person with most of the named windows wins if they
 * hold at least half. Otherwise the person presenting at the time is the fallback, marked as a guess.
 */
export function assignSpeakers(
  segs: { start_ms: number; end_ms: number }[],
  windows: VoiceWindow[],
  presenterId: number | null,
): { speaker_id: number | null; speaker_source: SpeakerSource | null; score: number | null }[] {
  return segs.map((seg) => {
    const votes = new Map<number, number>();
    let named = 0;
    for (const w of windows) {
      const overlap = Math.min(seg.end_ms, w.end_ms) - Math.max(seg.start_ms, w.start_ms);
      if (overlap <= 0 || w.member_id === null) continue;
      votes.set(w.member_id, (votes.get(w.member_id) ?? 0) + overlap);
      named += overlap;
    }
    const top = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] / named >= 0.5) return { speaker_id: top[0], speaker_source: "voice", score: Math.round((top[1] / named) * 100) / 100 };
    if (presenterId !== null) return { speaker_id: presenterId, speaker_source: "presenter", score: null };
    return { speaker_id: null, speaker_source: null, score: null };
  });
}

/** A Whisper segment as Workers AI returns it, with optional word timings (seconds from the start of the piece). */
export interface WhisperSegment {
  start?: number;
  end?: number;
  text?: string;
  words?: { word?: string; start?: number; end?: number }[];
}

/**
 * Cut Whisper's segments into sentences using its word timings: a line ends at ". ? !", at a pause of over a
 * second, or after 40 words. Shorter lines let each one get its own speaker. Segments without words stay whole.
 */
export function splitSentences(segs: WhisperSegment[], pauseS = 1, maxWords = 40): RawSegment[] {
  const out: RawSegment[] = [];
  for (const s of segs) {
    const words = (s.words ?? []).filter((w) => typeof w.word === "string" && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end));
    if (!words.length) {
      if (s.text?.trim()) out.push({ start: Number(s.start ?? 0), end: Number(s.end ?? 0), text: s.text });
      continue;
    }
    let line: typeof words = [];
    const flush = () => {
      if (line.length) out.push({ start: line[0].start!, end: line[line.length - 1].end!, text: line.map((w) => w.word).join("") });
      line = [];
    };
    words.forEach((w, i) => {
      if (line.length && w.start! - line[line.length - 1].end! > pauseS) flush();
      line.push(w);
      const next = words[i + 1];
      if (/[.?!]["')\]]?$/.test(w.word!.trim()) || line.length >= maxWords || !next) flush();
    });
  }
  return out;
}

/** Whisper segments from one piece, moved onto the recording's clock and tidied. Empty and filler-only lines go. */
export function placeSegments(raw: RawSegment[], pieceStartMs: number, pieceLengthMs: number): { start_ms: number; end_ms: number; text: string }[] {
  return raw
    .map((r) => ({
      start_ms: pieceStartMs + Math.max(0, Math.round(r.start * 1000)),
      end_ms: pieceStartMs + Math.min(pieceLengthMs, Math.round(r.end * 1000)),
      text: r.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((s) => s.text && s.end_ms > s.start_ms && !/^[\s.,!?…-]*$/.test(s.text));
}

/**
 * Text Whisper reads before each piece, so it spells our names and terms right. Whisper only uses the last
 * 224 tokens, so this keeps to about 600 characters, names first.
 */
export function whisperPrompt(names: string[], terms: string[]): string {
  const parts = [`Weekly research meeting with ${names.join(", ")}.`, ...terms.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean)];
  let out = "";
  for (const p of parts) {
    const next = out ? `${out} ${p}${/[.!?]$/.test(p) ? "" : "."}` : p;
    if (next.length > 600) break;
    out = next;
  }
  return out;
}

const plainWords = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Whisper sometimes "hears" its own prompt in silence or noise (on the AMI test it wrote a milestone title on its
 * own). A short line that appears word for word in the prompt is dropped.
 */
export function dropPromptEcho<T extends { text: string }>(lines: T[], prompt: string, maxWords = 8): T[] {
  const p = ` ${plainWords(prompt)} `;
  return lines.filter((l) => {
    const t = plainWords(l.text);
    return !t || t.split(" ").length > maxWords || !p.includes(` ${t} `);
  });
}

// ---------- display ----------

/** "1:02:03" or "2:03" from ms. */
export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Consecutive lines by the same speaker, shown as one turn. */
export function turns<T extends { speaker_id: number | null }>(segs: T[]): T[][] {
  const out: T[][] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && last[0].speaker_id === s.speaker_id) last.push(s);
    else out.push([s]);
  }
  return out;
}
