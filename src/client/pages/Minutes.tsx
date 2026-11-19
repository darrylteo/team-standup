import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { clock, turns, type TranscriptSegment } from "../../shared/transcript";
import type { MeetingDate } from "../../shared/types";
import { api, download, saveBlob, useApi } from "../api";
import { useAsk } from "../ask";
import { Face } from "../components/Avatar";
import { useRecorder, useVoiceModel } from "../components/Recording";
import { fmtAgo, fmtDate } from "../format";
import { cleanupAudio, onSegments, sendStoredPieces, transcribeFile } from "../recorder/recorder";
import { audioSummaries, deleteMeetingAudio, joinWav, KEEP_DAYS, meetingKey, piecesFor, type AudioSummary } from "../recorder/store";
import { useTeam } from "../state";

// The public demo has no Workers AI, voice model or API key (src/demo/speech.ts); a quiet note says what the app does instead.
const DEMO = Boolean(import.meta.env.VITE_DEMO);
const DEMO_SPEECH = DEMO && ("SpeechRecognition" in window || "webkitSpeechRecognition" in window);

interface TranscriptResponse {
  date: string;
  segments: TranscriptSegment[];
  minutes: { markdown: string; drafted_at: string | null; accepted_by: number | null; accepted_at: string | null; updated_at: string } | null;
  minutes_ready: boolean;
}

const SOURCE_HINT: Record<string, string> = {
  voice: "named from voice samples",
  presenter: "a guess: the person presenting at the time",
  person: "named by a teammate",
};

/** How much of this meeting's audio this browser holds (the audio itself loads only to download or resend it). */
function useLocalAudio(projectId: number, date: string, refreshKey: unknown) {
  const [summary, setSummary] = useState<AudioSummary | null>(null);
  const reload = () =>
    audioSummaries().then(
      (all) => setSummary(all.get(meetingKey(projectId, date)) ?? null),
      () => setSummary(null),
    );
  useEffect(() => {
    void reload();
  }, [projectId, date, refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return { summary, reload };
}

const mb = (bytes: number) => `${Math.max(0.1, bytes / 1_048_576).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;

function Turn({ segs, onName }: { segs: TranscriptSegment[]; onName: (ids: number[], id: number | null) => void }) {
  const { members, byId } = useTeam();
  const first = segs[0];
  const person = first.speaker_id ? byId.get(first.speaker_id) : undefined;
  const sources = new Set(segs.map((s) => s.speaker_source));
  const guess = sources.has("presenter") && !sources.has("voice") && !sources.has("person");
  return (
    <div className={`tx-turn ${person ? "" : "unknown"} ${guess ? "guess" : ""}`}>
      <div className="tx-who">
        {person ? <Face member={person} className="av tiny" /> : <span className="av tiny tx-q">?</span>}
        <select
          value={first.speaker_id ?? ""}
          onChange={(e) => onName(
            segs.map((s) => s.id),
            e.target.value ? Number(e.target.value) : null,
          )}
          aria-label={`Speaker at ${clock(first.start_ms)}`}
          title={[...sources].map((s) => (s ? SOURCE_HINT[s] : "no voice match")).join("; ")}
        >
          <option value="">Unknown</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <span className="tx-time">{clock(first.start_ms)}</span>
        {guess && <span className="flair small plain">guess</span>}
      </div>
      <p className="tx-text">{segs.map((s) => s.text).join(" ")}</p>
    </div>
  );
}

export function Minutes() {
  const { project, meeting, me, byId, members, toast } = useTeam();
  const ask = useAsk();
  const [params, setParams] = useSearchParams();
  const date = params.get("date") ?? meeting.date;
  const schedule = useApi<{ dates: MeetingDate[] }>("/schedule");
  const rec = useRecorder();
  const model = useVoiceModel();
  const busyHere = rec.projectId === project.id && rec.date === date && ["starting", "recording", "paused", "finishing"].includes(rec.status);
  const tx = useApi<TranscriptResponse>(`/meetings/${date}/transcript`, busyHere ? 15_000 : 60_000);
  const voices = useApi<{ voiceprints: { member_id: number }[] }>("/voiceprints");
  const local = useLocalAudio(project.id, date, rec.sent + rec.failed);
  const [markdown, setMarkdown] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [speechTrouble, setSpeechTrouble] = useState<string | null>(null);
  useEffect(() => {
    if (!DEMO) return;
    const on = (e: Event) => setSpeechTrouble(String((e as CustomEvent).detail));
    window.addEventListener("standup:speech", on);
    return () => window.removeEventListener("standup:speech", on);
  }, []);

  // New lines arrive piece by piece while this laptop records or transcribes a file.
  useEffect(
    () =>
      onSegments((key) => {
        if (key === meetingKey(project.id, date)) void tx.reload();
      }),
    [project.id, date, tx.reload],
  );
  const savedMarkdown = tx.data?.minutes?.markdown ?? "";
  useEffect(() => setMarkdown(savedMarkdown), [savedMarkdown]);

  const segments = tx.data?.segments ?? [];
  const grouped = useMemo(() => turns(segments), [segments]);
  const enrolled = new Set((voices.data?.voiceprints ?? []).map((v) => v.member_id));
  const missing = members.filter((m) => !enrolled.has(m.id));
  const audio = local.summary;
  const unsent = audio?.unsent ?? 0;
  const minutes = tx.data?.minutes;
  const dirty = markdown !== savedMarkdown;

  const name = async (ids: number[], speaker_id: number | null) => {
    try {
      const res = await api<{ segments: TranscriptSegment[] }>(`/meetings/${date}/transcript/speakers`, { method: "PATCH", body: { ids, speaker_id } });
      tx.setData((d) => d && { ...d, segments: res.segments });
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const draft = () =>
    run("draft", async () => {
      if (minutes?.accepted_at && (await ask({ title: "Draft new minutes?", body: "The accepted minutes will be replaced by a new draft.", confirm: "Draft again", danger: true })) === null) return;
      await api(`/meetings/${date}/minutes/draft`, { body: {} });
      await tx.reload();
    });

  const save = (accept: boolean) =>
    run(accept ? "accept" : "save", async () => {
      await api(`/meetings/${date}/minutes`, { method: "PUT", body: { markdown, accept } });
      await tx.reload();
      toast(accept ? "Minutes accepted ✓" : "Minutes saved");
      // Accepted minutes free this laptop's copy of the recording (unless some of it never reached the server).
      if (accept) await cleanupAudio().then(local.reload, () => undefined);
    });

  /** Everything an LLM needs to fix the transcript and write the minutes, for pasting into Claude or ChatGPT by hand. */
  const copyPrompt = () =>
    run("copy", async () => {
      const { prompt } = await api<{ prompt: string }>(`/meetings/${date}/minutes-prompt`);
      try {
        await navigator.clipboard.writeText(prompt);
        toast("Copied. Paste it into Claude or ChatGPT where it can see the team's files, then paste the answer into Minutes.");
      } catch {
        saveBlob(new Blob([prompt], { type: "text/plain" }), `minutes-prompt-${date}.txt`);
        toast("Couldn't reach the clipboard, so the prompt was downloaded as a text file");
      }
    });

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    void transcribeFile(project.id, date, file);
  };

  const dates = (schedule.data?.dates ?? []).filter((d) => !d.cancelled || d.date === date);
  const fileProgress = rec.mode === "file" && busyHere && rec.totalMs ? Math.min(100, Math.round((rec.recordedMs / rec.totalMs) * 100)) : null;

  return (
    <main className="minutes-page">
      <div className="boardbar">
        <label className="lbl" htmlFor="mdate">
          Meeting
        </label>
        <select id="mdate" value={date} onChange={(e) => setParams(e.target.value === meeting.date ? {} : { date: e.target.value })} style={{ width: "auto" }}>
          {!dates.some((d) => d.date === date) && <option value={date}>{fmtDate(date, true)}</option>}
          {dates.map((d) => (
            <option key={d.date} value={d.date}>
              {fmtDate(d.date, true)}
              {d.date === meeting.date ? " · next" : ""}
            </option>
          ))}
        </select>
        <Link className="toggle" to={date === meeting.date ? "/" : `/?date=${date}`}>
          ← Boarding
        </Link>
      </div>

      <div className="grid minutes-grid">
        <section className="panel tx" aria-label="Transcript">
          <header className="tx-head">
            <div>
              <div className="k">Transcript</div>
              <div className="v">{fmtDate(date, true)}</div>
            </div>
            <span className="hint">{segments.length ? `${segments.length} lines · ${clock(segments[segments.length - 1].end_ms)}` : "No transcript yet"}</span>
          </header>

          {busyHere && (
            <div className="tx-status" role="status">
              {rec.mode === "file" ? `Transcribing the file… ${fileProgress ?? 0}%` : rec.status === "paused" ? "Recording paused" : `Recording · ${clock(rec.recordedMs)}`}
              {" · "}
              {rec.sent} piece(s) transcribed{rec.queued ? `, ${rec.queued} in progress` : ""}
              {model.state === "loading" && ` · voice model ${model.progress}%`}
              {model.state === "error" && " · voice model unavailable, lines will be unnamed"}
            </div>
          )}
          {DEMO && busyHere && (speechTrouble || !DEMO_SPEECH) && (
            <p className="hint tx-note">{speechTrouble ?? "This browser has no speech recognition, so the audio is kept but no lines are written. Try Chrome, Edge or Safari."}</p>
          )}

          {!DEMO && voices.data && missing.length > 0 && (
            <p className="hint tx-note">
              {enrolled.size ? `${enrolled.size} of ${members.length} people have voice samples.` : "Nobody has a voice sample yet."} Voices without one are left unknown or mistaken for someone else.{" "}
              {missing.some((m) => m.id === me.id) ? (
                <Link to="/profile?focus=voice">Add yours on My profile</Link>
              ) : (
                <>Missing: {missing.map((m) => m.name).join(", ")}.</>
              )}
            </p>
          )}

          {grouped.length ? (
            <div className="tx-lines">
              {grouped.map((g) => (
                <Turn key={g[0].id} segs={g} onName={name} />
              ))}
            </div>
          ) : (
            <div className="tx-empty">
              <p>{DEMO ? "Start the meeting on Boarding and press ● Record. Last week's meeting has a sample transcript." : "Record from Boarding during the meeting, or transcribe a recording made on a phone or in Teams."}</p>
            </div>
          )}

          {audio && (
            <p className="hint tx-note tx-audio">
              Audio on this laptop: {mb(audio.bytes)}.{" "}
              {unsent > 0
                ? `${unsent} piece(s) never reached the server; they stay here until sent or deleted.`
                : `Deleted automatically once the minutes are accepted, or ${KEEP_DAYS} days after recording.`}
            </p>
          )}

          <footer className="tx-foot">
            {!DEMO && (
              <>
                <input ref={fileInput} type="file" accept="audio/*,video/*" hidden onChange={(e) => pickFile(e.target.files?.[0])} />
                <button className="btn" disabled={busyHere || rec.status === "starting"} onClick={() => fileInput.current?.click()}>
                  Transcribe a recording…
                </button>
              </>
            )}
            {segments.length > 0 && (
              <>
                <button className="btn ghost" onClick={() => download(`/meetings/${date}/transcript.md`, `transcript-${date}.md`)}>
                  Download transcript (.md)
                </button>
                <button className="btn ghost" disabled={!!busy} onClick={copyPrompt} title="The transcript with this week's check-ins, whiteboard, milestones and last week's actions, plus instructions to fix the transcript from the team's files and write the minutes">
                  Copy for an LLM
                </button>
              </>
            )}
            {unsent > 0 && !busyHere && (
              <button
                className="btn"
                disabled={!!busy}
                onClick={() =>
                  run("send", async () => {
                    const sent = await sendStoredPieces(project.id, date);
                    await Promise.all([local.reload(), tx.reload()]);
                    toast(sent === unsent ? "All pieces sent ✓" : `${sent} of ${unsent} sent. Try again later.`);
                  })
                }
              >
                Send {unsent} piece(s) kept on this laptop
              </button>
            )}
            {audio && !busyHere && (
              <>
                <button className="btn ghost" onClick={() => run("audio", async () => saveBlob(joinWav(await piecesFor(meetingKey(project.id, date))), `meeting-${date}.wav`))}>
                  Download audio
                </button>
                <button
                  className="btn ghost"
                  onClick={async () => {
                    if ((await ask({ title: "Delete the audio on this laptop?", body: "The transcript stays. The recording can't be downloaded or sent again afterwards.", confirm: "Delete audio", danger: true })) === null) return;
                    await deleteMeetingAudio(meetingKey(project.id, date));
                    await local.reload();
                  }}
                >
                  Delete audio here
                </button>
              </>
            )}
            {me.is_admin && segments.length > 0 && !busyHere && (
              <button
                className="btn ghost"
                onClick={async () => {
                  if ((await ask({ title: "Delete this meeting's transcript and minutes?", body: "Everyone loses them. This can't be undone.", confirm: "Delete transcript", danger: true })) === null) return;
                  await run("delete", async () => {
                    await api(`/meetings/${date}/transcript`, { method: "DELETE" });
                    await tx.reload();
                  });
                }}
              >
                Delete transcript
              </button>
            )}
          </footer>
        </section>

        <section className="panel minutes" aria-label="Minutes">
          <header className="tx-head">
            <div>
              <div className="k">Minutes</div>
              <div className="v">{minutes?.accepted_at ? "Accepted" : minutes ? "Draft" : "Not drafted"}</div>
            </div>
            {minutes?.accepted_at && (
              <span className="hint">
                by {byId.get(minutes.accepted_by ?? 0)?.name ?? "a teammate"} · {fmtAgo(minutes.accepted_at)}
              </span>
            )}
          </header>
          {DEMO ? (
            <p className="hint">
              In this demo, lines come from your browser's speech recognition and take the presenter's name. The full app transcribes with Whisper, recognises each voice with ERes2Net (3D-Speaker) and drafts the minutes in one click. Here, press Copy for an LLM and paste the answer below.
            </p>
          ) : tx.data && !tx.data.minutes_ready && (
            <p className="hint">
              One-click drafting needs an Anthropic API key on the server (docs/MAINTAINING.md). Until then, press Copy for an LLM, paste it into Claude or ChatGPT, and paste the answer below.
            </p>
          )}
          <div className="minutes-actions">
            {tx.data?.minutes_ready ? (
              <button className="btn primary" disabled={segments.length < 3 || !!busy || busyHere} onClick={draft}>
                {busy === "draft" ? "Drafting… (about a minute)" : minutes ? "Draft again" : "Draft minutes"}
              </button>
            ) : (
              <button className="btn primary" disabled={!segments.length || !!busy} onClick={copyPrompt}>
                Copy for an LLM
              </button>
            )}
            {minutes && (
              <button className="btn ghost" onClick={() => download(`/meetings/${date}/minutes.md`, `minutes-${date}.md`)}>
                Download minutes (.md)
              </button>
            )}
          </div>
          <textarea
            className="minutes-text"
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder={segments.length ? "Draft the minutes, or write them here." : "Minutes appear here once there is a transcript."}
            aria-label="Minutes (Markdown)"
            spellCheck
          />
          <div className="minutes-actions">
            <button className="btn" disabled={!dirty || !markdown.trim() || !!busy} onClick={() => save(false)}>
              Save
            </button>
            <button className="btn primary" disabled={!markdown.trim() || !!busy || (!dirty && !!minutes?.accepted_at)} onClick={() => save(true)}>
              Accept minutes ✓
            </button>
            <span className="hint">Check names, owners and numbers against the transcript before accepting. Items marked ⚠ have a quote that wasn't found.</span>
          </div>
        </section>
      </div>
    </main>
  );
}
