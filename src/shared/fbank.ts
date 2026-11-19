// Kaldi-style log mel filterbank features, the input the ERes2Net speaker model was exported with. Pure: no I/O.
// Written to match kaldi-native-fbank as sherpa-onnx drives it for this model (tests/unit/fbank.test.ts holds reference
// values from that library). Small changes matter: dropping the edge reflection alone moves embeddings by about 4%.
//   25 ms frames every 10 ms, centred on the frame (snip_edges off), DC removed, pre-emphasis 0.97, Povey window,
//   512-point FFT power spectrum, 80 mel bins from 20 Hz to 7600 Hz, natural log, then each bin minus its mean over the clip.

const SAMPLE_RATE = 16_000;
const FRAME = 400; // 25 ms
const SHIFT = 160; // 10 ms
const FFT = 512;
const BINS = 80;
const LOW_HZ = 20;
const HIGH_HZ = SAMPLE_RATE / 2 - 400;
const PREEMPH = 0.97;
const FLOOR = 1.1920929e-7; // float32 epsilon, Kaldi's floor before the log

export const FBANK_DIM = BINS;

const mel = (hz: number) => 1127 * Math.log(1 + hz / 700);

const povey = Float64Array.from({ length: FRAME }, (_, i) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)), 0.85));

// Triangular filters over FFT bins 0..255 (Kaldi leaves out the Nyquist bin): [first bin, weights].
const filters: { first: number; w: number[] }[] = (() => {
  const binHz = SAMPLE_RATE / FFT;
  const lowMel = mel(LOW_HZ);
  const delta = (mel(HIGH_HZ) - lowMel) / (BINS + 1);
  return Array.from({ length: BINS }, (_, b) => {
    const left = lowMel + b * delta;
    const centre = lowMel + (b + 1) * delta;
    const right = lowMel + (b + 2) * delta;
    let first = -1;
    const w: number[] = [];
    for (let i = 0; i < FFT / 2; i++) {
      const m = mel(binHz * i);
      if (m > left && m < right) {
        if (first < 0) first = i;
        w.push(m <= centre ? (m - left) / (centre - left) : (right - m) / (right - centre));
      }
    }
    return { first, w };
  });
})();

const cos = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT));
const sin = Float64Array.from({ length: FFT / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / FFT));
const reversed = (() => {
  const bits = Math.log2(FFT);
  return Uint16Array.from({ length: FFT }, (_, i) => {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    return r;
  });
})();

/** In-place radix-2 FFT of FFT points. */
function fft(re: Float64Array, im: Float64Array) {
  for (let i = 0; i < FFT; i++) {
    const j = reversed[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= FFT; size *= 2) {
    const half = size / 2;
    const step = FFT / size;
    for (let start = 0; start < FFT; start += size) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const wr = cos[k * step];
        const wi = sin[k * step];
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/** Number of frames Kaldi cuts from `n` samples when frames are centred (snip_edges off). */
export const fbankFrames = (n: number) => Math.floor((n + SHIFT / 2) / SHIFT);

/** Log mel filterbank for 16 kHz mono samples in [-1, 1]: frames × 80, row-major, before mean removal. */
export function logFbank(samples: ArrayLike<number>): Float32Array {
  const n = samples.length;
  const frames = fbankFrames(n);
  const out = new Float32Array(frames * BINS);
  const win = new Float64Array(FRAME);
  const re = new Float64Array(FFT);
  const im = new Float64Array(FFT);
  for (let f = 0; f < frames; f++) {
    const start = f * SHIFT + SHIFT / 2 - FRAME / 2;
    let mean = 0;
    for (let i = 0; i < FRAME; i++) {
      let s = start + i;
      while (s < 0 || s >= n) s = s < 0 ? -s - 1 : 2 * n - 1 - s; // reflect about the edges, as Kaldi does
      win[i] = samples[s];
      mean += win[i];
    }
    mean /= FRAME;
    for (let i = 0; i < FRAME; i++) win[i] -= mean;
    for (let i = FRAME - 1; i > 0; i--) win[i] -= PREEMPH * win[i - 1];
    win[0] -= PREEMPH * win[0];
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME; i++) re[i] = win[i] * povey[i];
    fft(re, im);
    for (let b = 0; b < BINS; b++) {
      const { first, w } = filters[b];
      let e = 0;
      for (let k = 0; k < w.length; k++) e += w[k] * (re[first + k] * re[first + k] + im[first + k] * im[first + k]);
      out[f * BINS + b] = Math.log(Math.max(e, FLOOR));
    }
  }
  return out;
}

/** What the ERes2Net model takes: the log filterbank with each bin's mean over the clip taken off. */
export function speakerFeatures(samples: ArrayLike<number>): { data: Float32Array; frames: number } {
  const data = logFbank(samples);
  const frames = data.length / BINS;
  for (let b = 0; b < BINS; b++) {
    let mean = 0;
    for (let f = 0; f < frames; f++) mean += data[f * BINS + b];
    mean /= frames || 1;
    for (let f = 0; f < frames; f++) data[f * BINS + b] -= mean;
  }
  return { data, frames };
}
