import { useEffect, useRef, useState } from "react";
import { encodeWav, enrolClips, ENROL_CLIP_MS, SAMPLE_RATE, VOICE_MODEL } from "../../shared/transcript";
import { api, fetchBlob, useApi } from "../api";
import { useAsk } from "../ask";
import { fmtAgo } from "../format";
import { openMic, type MicCapture } from "../recorder/capture";
import { embed } from "../recorder/voice";
import { useTeam } from "../state";
import { useVoiceModel } from "./Recording";

interface Sample {
  id: number;
  seconds: number;
  model: string;
  created_at: string;
}

const MAX_S = 30;
const MIN_S = 9;
const PASSAGE =
  "Last week I worked on the model and ran a few more experiments. Some results look promising, but one case still fails and I need data from the team. Next week I'll fix the bug, tidy the code and write up the method for the report.";

const toBase64 = (bytes: Uint8Array) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([new Uint8Array(bytes)]));
  });

/**
 * My voice samples (rule S8: only I can hear or delete them). Each sample becomes a voiceprint: one fingerprint per
 * 3 s of speech, which recording laptops compare with the room to put names on transcript lines.
 */
export function VoiceSamples() {
  const { toast } = useTeam();
  const ask = useAsk();
  const list = useApi<{ samples: Sample[]; max: number }>("/account/voice");
  const model = useVoiceModel();
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<"idle" | "recording" | "saving">("idle");
  const [secs, setSecs] = useState(0);
  const mic = useRef<MicCapture | null>(null);
  const chunks = useRef<Float32Array[]>([]);
  const [playing, setPlaying] = useState<number | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  const samples = (list.data?.samples ?? []).filter((s) => s.model === VOICE_MODEL);
  const old = (list.data?.samples ?? []).length - samples.length;
  const full = (list.data?.samples.length ?? 0) >= (list.data?.max ?? 6);

  useEffect(() => () => mic.current?.stop(), []);

  const finish = async () => {
    const m = mic.current;
    mic.current = null;
    m?.stop();
    const total = chunks.current.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(total);
    let at = 0;
    for (const c of chunks.current) {
      all.set(c, at);
      at += c.length;
    }
    chunks.current = [];
    const seconds = total / SAMPLE_RATE;
    if (seconds < MIN_S) {
      setPhase("idle");
      return toast(`Keep going for at least ${MIN_S} seconds`);
    }
    setPhase("saving");
    try {
      const n = (ENROL_CLIP_MS / 1000) * SAMPLE_RATE;
      const vectors = await embed(enrolClips(all.length).map((s) => all.subarray(s, s + n)));
      await api("/account/voice", { body: { audio: await toBase64(encodeWav(all)), seconds, embedding: vectors, model: VOICE_MODEL } });
      await list.reload();
      toast("Voice sample saved ✓");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setPhase("idle");
    }
  };

  const start = async () => {
    chunks.current = [];
    setSecs(0);
    try {
      mic.current = await openMic((block) => {
        chunks.current.push(block.slice());
        const s = chunks.current.reduce((n, c) => n + c.length, 0) / SAMPLE_RATE;
        setSecs(Math.floor(s));
        if (s >= MAX_S && mic.current) void finish();
      });
      setPhase("recording");
      void embed([]).catch(() => undefined); // start loading the voice model while you read
    } catch (e) {
      toast((e as Error).name === "NotAllowedError" ? "The browser wasn't allowed to use the microphone" : (e as Error).message);
    }
  };

  const play = async (s: Sample) => {
    audio.current?.pause();
    if (playing === s.id) return setPlaying(null);
    try {
      const url = URL.createObjectURL(await fetchBlob(`/account/voice/${s.id}/audio`));
      const a = new Audio(url);
      audio.current = a;
      a.onended = () => {
        setPlaying(null);
        URL.revokeObjectURL(url);
      };
      setPlaying(s.id);
      await a.play();
    } catch (e) {
      setPlaying(null);
      toast((e as Error).message);
    }
  };

  const remove = async (s: Sample) => {
    if ((await ask({ title: "Delete this voice sample?", body: "Recordings will stop using it to recognise you.", confirm: "Delete", danger: true })) === null) return;
    try {
      await api(`/account/voice/${s.id}`, { method: "DELETE" });
      await list.reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <section className="panel" aria-label="Your voice" data-focus="voice">
      <div className="ph cond">
        <b>Your voice</b>
        <span className="hint">{samples.length ? `${samples.length} sample${samples.length > 1 ? "s" : ""}` : "not set up"}</span>
      </div>
      <div className="pmain voice">
        <p className="muted">
          Meeting transcripts put your name on what you say by comparing the room with a short recording of your voice. Only you can play or delete your samples. Recording laptops receive a numeric
          voiceprint, never the audio.
        </p>
        {samples.length === 0 && (
          <label className="check">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> I agree to my voiceprint being used to name me in this app's meeting transcripts.
          </label>
        )}
        {phase === "recording" ? (
          <div className="voice-rec" role="status">
            <p className="voice-passage">{PASSAGE}</p>
            <div className="voice-bar">
              <span className="rec-dot" aria-hidden="true" />
              <b>{secs}s</b>
              <span className="hint">Read aloud at your normal pace. It stops at {MAX_S} s.</span>
              <span style={{ flex: 1 }} />
              <button className="btn" onClick={finish} disabled={secs < MIN_S}>
                {secs < MIN_S ? `Keep reading… ${MIN_S - secs}s` : "■ Done"}
              </button>
            </div>
          </div>
        ) : (
          <div className="voice-bar">
            <button className="btn primary" disabled={phase === "saving" || full || (samples.length === 0 && !consent)} onClick={start}>
              {phase === "saving" ? (model.state === "loading" ? `Loading voice model ${model.progress}%…` : "Saving…") : samples.length ? "● Add another sample" : "● Record a voice sample"}
            </button>
            <span className="hint">Best at the meeting table, on the laptop that records. Two or three samples help.</span>
          </div>
        )}
        {samples.length > 0 && (
          <ul className="voice-list">
            {samples.map((s, i) => (
              <li key={s.id}>
                <button className="toggle" onClick={() => play(s)} aria-label={`${playing === s.id ? "Stop" : "Play"} sample ${i + 1}`}>
                  {playing === s.id ? "■" : "▶"}
                </button>
                <span>Sample {i + 1}</span>
                <span className="hint">
                  {Math.round(s.seconds)} s · {fmtAgo(s.created_at)}
                </span>
                <button className="x" onClick={() => remove(s)} aria-label={`Delete sample ${i + 1}`}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
        {old > 0 && <p className="hint">{old} older sample(s) were made with a previous voice model and are no longer used. Delete them and record again.</p>}
        {model.state === "error" && <p className="hint err">The voice model couldn't load here: {model.error}</p>}
      </div>
    </section>
  );
}
