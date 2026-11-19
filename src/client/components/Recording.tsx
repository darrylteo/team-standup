import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { MeetingAction } from "../../shared/meeting";
import { clock } from "../../shared/transcript";
import type { MeetingState } from "../../shared/types";
import { useAsk, type Ask } from "../ask";
import { micLevel, onRecorder, pauseRecording, recorderState, resumeRecording, startRecording, stopRecording, type RecorderState } from "../recorder/recorder";
import { onVoiceModel, warmVoiceModel, type VoiceModelStatus } from "../recorder/voice";
import { useTeam } from "../state";

// The public demo transcribes with the browser's own speech recognition and never loads the voice model (src/demo/speech.ts).
const DEMO = Boolean(import.meta.env.VITE_DEMO);

export function useRecorder(): RecorderState {
  const [s, setS] = useState(recorderState());
  useEffect(() => onRecorder(setS), []);
  return s;
}

export function useVoiceModel(): VoiceModelStatus {
  const [s, setS] = useState<VoiceModelStatus>({ state: "idle", progress: 0 });
  useEffect(() => onVoiceModel(setS), []);
  return s;
}

function Level() {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      if (bar.current) bar.current.style.transform = `scaleX(${Math.max(0.04, micLevel())})`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span className="rec-level" aria-hidden="true">
      <span ref={bar} />
    </span>
  );
}

/**
 * Asking to record and starting it, shared by ● Record and by Start meeting, which offers recording so nobody forgets.
 * Recording stays optional (F3): `offer` resolves to false when the person declines or the browser has no microphone.
 */
export function useStartRecording(date: string, act: (a: MeetingAction) => Promise<void>, presenter: () => number | null) {
  const { project } = useTeam();
  const ask = useAsk();
  const offer = async (a: Pick<Ask, "title" | "confirm" | "cancel">) =>
    !!navigator.mediaDevices?.getUserMedia &&
    (await ask({
      ...a,
      body: DEMO ? (
        <>
          <p>This tab records your microphone and keeps the audio in this browser's storage. Your browser's own speech recognition writes the lines (Chrome, Edge or Safari), and each line takes the name of the person presenting.</p>
          <p className="muted">Nothing reaches our servers, though Chrome and Edge use Google, and Safari uses Apple, to recognise the speech. Press ▶ Next as each person starts presenting, so their lines carry their name.</p>
        </>
      ) : (
        <>
          <p>This laptop records the room and sends the audio in 30-second pieces to Cloudflare Workers AI to write the transcript. A copy stays in this browser's storage on this laptop until the minutes are accepted or for a week, so nothing is lost if the wifi drops.</p>
          <p className="muted">Tell the room you're recording. Anyone can pause it from their screen. Lines are named from people's voice samples on My profile.</p>
        </>
      ),
    })) !== null;
  const begin = async () => {
    if (!DEMO) void warmVoiceModel();
    await startRecording(project.id, date, presenter);
    if (recorderState().status === "recording") await act({ type: "recording", state: "on" });
  };
  return { offer, begin };
}

/**
 * The recording light and controls in the Board bar. Recording is optional and off by default (F3). The laptop that
 * starts it holds the audio; every screen shows the light, and anyone can pause or resume, which that laptop follows.
 */
export function RecordControl({ date, state, act, presenter }: { date: string; state: MeetingState; act: (a: MeetingAction) => Promise<void>; presenter: () => number | null }) {
  const { project, me, byId, toast } = useTeam();
  const rec = useRecorder();
  const model = useVoiceModel();
  const here = rec.projectId === project.id && rec.date === date && rec.mode === "mic";
  const capturing = here && (rec.status === "recording" || rec.status === "paused" || rec.status === "starting");
  const owner = state.recording_by === me.id;
  const who = state.recording_by ? (byId.get(state.recording_by)?.name ?? "someone") : null;

  // This laptop follows pause and resume pressed on any screen.
  useEffect(() => {
    if (!capturing) return;
    if (state.recording === "paused") pauseRecording();
    else if (state.recording === "on") resumeRecording();
  }, [state.recording, capturing]);

  useEffect(() => {
    if (rec.status === "error" && here && rec.error) toast(rec.error);
  }, [rec.status, rec.error]); // eslint-disable-line react-hooks/exhaustive-deps

  const recording = useStartRecording(date, act, presenter);
  const start = async () => {
    if (await recording.offer({ title: "Record this meeting?", confirm: "● Start recording" })) await recording.begin();
  };

  const stop = async () => {
    await act({ type: "recording", state: "off" });
    await stopRecording();
  };

  if (here && rec.status === "finishing") {
    return (
      <span className="rec on paused" role="status">
        <span className="rec-dot" aria-hidden="true" />
        <b>Saving the recording</b>
        <span className="hint">{rec.queued} piece(s) left · keep this tab open</span>
      </span>
    );
  }

  if (state.recording === "off" && !capturing) {
    return (
      <span className="rec">
        <button className="toggle" onClick={start} title="Record the meeting for a transcript and minutes (optional)">
          ● Record
        </button>
        <Link className="toggle" to={`/minutes?date=${date}`}>
          Transcript & minutes
        </Link>
      </span>
    );
  }

  const paused = state.recording === "paused";
  return (
    <span className={`rec on ${paused ? "paused" : ""}`} role="status">
      <span className="rec-dot" aria-hidden="true" />
      <b>{paused ? "Recording paused" : "Recording"}</b>
      {capturing ? (
        <>
          <span className="rec-time">{clock(rec.recordedMs)}</span>
          {!paused && <Level />}
          {model.state === "loading" && <span className="hint">voice model {model.progress}%</span>}
          {rec.failed > 0 && <span className="hint">{rec.failed} piece(s) kept on this laptop</span>}
        </>
      ) : (
        who && <span className="hint">on {owner ? "your laptop (reload stopped it)" : `${who}'s laptop`}</span>
      )}
      <button className="toggle" onClick={() => act({ type: "recording", state: paused ? "on" : "paused" })}>
        {paused ? "▶ Resume" : "❚❚ Pause"}
      </button>
      {capturing && (
        <button className="toggle" onClick={stop}>
          ■ Stop
        </button>
      )}
      {owner && !capturing && (
        <button className="toggle" onClick={() => startRecording(project.id, date, presenter)}>
          ● Continue on this laptop
        </button>
      )}
      {!capturing && (owner || me.is_admin) && (
        <button className="x" onClick={() => act({ type: "recording", state: "off" })} title="Clear the recording light">
          clear
        </button>
      )}
      <Link className="hint" to={`/minutes?date=${date}`}>
        transcript →
      </Link>
    </span>
  );
}
