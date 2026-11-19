import Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { isValidDate } from "../../shared/dates";
import {
  checkQuotes,
  manualMinutesPrompt,
  MINUTES_MODEL,
  MINUTES_SCHEMA,
  MINUTES_SYSTEM,
  minutesMarkdown,
  minutesPrompt,
  parseDraft,
  transcriptMarkdown,
  type MinutesDraft,
  type MinutesInput,
} from "../../shared/minutes";
import {
  assignSpeakers,
  base64Bytes,
  base64Head,
  dropPromptEcho,
  isWav,
  MAX_PIECE_BYTES,
  placeSegments,
  splitSentences,
  VOICE_MODEL,
  whisperPrompt,
  type RawSegment,
  type WhisperSegment,
  type TranscriptSegment,
  type VoiceWindow,
} from "../../shared/transcript";
import type { Milestone } from "../../shared/types";
import { body, me, pid, requireAdmin } from "../ctx";
import { allMembers, updatesFor } from "../db";
import type { AppEnv } from "../env";

// Meeting transcript and minutes (docs/TRANSCRIPTION.md). Meeting audio passes through to Workers AI and is never
// stored (rule S3); the recorder keeps its own copy until the minutes are accepted.
export const transcript = new Hono<AppEnv>();

const WHISPER = "@cf/openai/whisper-large-v3-turbo";

const badDate = (date: string) => (isValidDate(date) ? null : "date must be YYYY-MM-DD");

/** Voiceprints of the project's active members, for the recorder to name voices (rule S8: embeddings only). */
transcript.get("/voiceprints", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT v.member_id, v.embedding FROM voice_samples v JOIN memberships s ON s.member_id = v.member_id
     WHERE s.project_id = ? AND s.active = 1 AND s.deleted_at IS NULL AND v.model = ? ORDER BY v.member_id, v.id`,
  )
    .bind(pid(c), VOICE_MODEL)
    .all<{ member_id: number; embedding: string }>();
  const byMember = new Map<number, number[][]>();
  for (const r of results) byMember.set(r.member_id, [...(byMember.get(r.member_id) ?? []), ...(JSON.parse(r.embedding) as number[][])]);
  return c.json({ model: VOICE_MODEL, voiceprints: [...byMember].map(([member_id, vectors]) => ({ member_id, vectors })) });
});

const SEGMENT_SELECT = "SELECT id, seq, start_ms, end_ms, text, speaker_id, speaker_source, score FROM transcript_segments";

async function segmentsOf(db: D1Database, projectId: number, date: string): Promise<TranscriptSegment[]> {
  const { results } = await db.prepare(`${SEGMENT_SELECT} WHERE project_id = ? AND meeting_date = ? ORDER BY start_ms, id`).bind(projectId, date).all<TranscriptSegment>();
  return results;
}

transcript.get("/meetings/:date/transcript", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const [segments, minutes] = await Promise.all([
    segmentsOf(c.env.DB, pid(c), date),
    c.env.DB.prepare("SELECT draft, markdown, model, drafted_at, accepted_by, accepted_at, updated_at FROM minutes WHERE project_id = ? AND meeting_date = ?")
      .bind(pid(c), date)
      .first<Record<string, unknown>>(),
  ]);
  return c.json({
    date,
    segments,
    minutes: minutes ? { ...minutes, draft: minutes.draft ? JSON.parse(minutes.draft as string) : null } : null,
    minutes_ready: !!c.env.ANTHROPIC_API_KEY,
  });
});

/** Terms Whisper should spell right: people's names, then milestone titles. */
async function promptFor(c: Parameters<typeof me>[0]): Promise<string> {
  const [people, ms] = await Promise.all([
    allMembers(c.env.DB, pid(c)),
    c.env.DB.prepare("SELECT title FROM milestones WHERE project_id = ? AND deleted = 0 AND status != 'done' ORDER BY due_date LIMIT 12").bind(pid(c)).all<{ title: string }>(),
  ]);
  return whisperPrompt(
    people.filter((p) => p.active).map((p) => p.name),
    ms.results.map((m) => m.title),
  );
}

function cleanWindows(raw: unknown, pieceStart: number, pieceEnd: number, active: Set<number>): VoiceWindow[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 200).flatMap((w: Record<string, unknown>) => {
    const start_ms = Number(w?.start_ms);
    const end_ms = Number(w?.end_ms);
    const id = w?.member_id === null ? null : Number(w?.member_id);
    const score = Number(w?.score);
    if (!Number.isFinite(start_ms) || !Number.isFinite(end_ms) || end_ms <= start_ms || end_ms < pieceStart || start_ms > pieceEnd) return [];
    return [{ start_ms, end_ms, member_id: id !== null && active.has(id) ? id : null, score: Number.isFinite(score) ? score : 0 }];
  });
}

/**
 * One piece of a recording: about 30 s of 16 kHz mono WAV as base64, with the recorder's voice windows.
 * Whisper transcribes it, the windows name each line, and a retried piece replaces its earlier lines.
 */
transcript.post("/meetings/:date/transcript/pieces", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  if (!c.env.AI) return c.json({ error: "Transcription isn't set up on this server (no Workers AI binding)." }, 503);
  const b = await body<{ seq?: unknown; start_ms?: unknown; duration_ms?: unknown; audio?: unknown; windows?: unknown; presenter_id?: unknown }>(c);
  const seq = Number(b.seq);
  const start = Number(b.start_ms);
  const duration = Number(b.duration_ms);
  if (!Number.isInteger(seq) || seq < 0 || !Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0 || duration > 60_000)
    return c.json({ error: "A piece needs seq, start_ms and duration_ms (up to 60 s)" }, 400);
  if (typeof b.audio !== "string" || !b.audio) return c.json({ error: "No audio received" }, 400);
  if (base64Bytes(b.audio) > MAX_PIECE_BYTES) return c.json({ error: "Audio pieces must be under 1.2 MB" }, 413);
  if (!isWav(base64Head(b.audio))) return c.json({ error: "Audio pieces must be WAV" }, 415);

  const people = await allMembers(c.env.DB, pid(c));
  const active = new Set(people.filter((p) => p.active).map((p) => p.id));
  const presenter = b.presenter_id === null || b.presenter_id === undefined ? null : Number(b.presenter_id);
  const windows = cleanWindows(b.windows, start, start + duration, active);

  let raw: RawSegment[];
  const prompt = await promptFor(c);
  try {
    const out = (await c.env.AI.run(WHISPER, { audio: b.audio, language: "en", initial_prompt: prompt, vad_filter: true, condition_on_previous_text: false })) as {
      segments?: WhisperSegment[];
      text?: string;
    };
    // Whisper's segments can run 20 s and span two speakers, so lines are cut per sentence from its word timings.
    raw = splitSentences(out.segments ?? []);
    if (!raw.length && out.text?.trim()) raw = [{ start: 0, end: duration / 1000, text: out.text }];
  } catch (err) {
    console.error("whisper failed", err);
    return c.json({ error: "Workers AI couldn't transcribe this piece. It will be retried." }, 502);
  }
  const placed = dropPromptEcho(placeSegments(raw, start, duration), prompt);
  const names = assignSpeakers(placed, windows, presenter !== null && active.has(presenter) ? presenter : null);
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM transcript_segments WHERE project_id = ? AND meeting_date = ? AND seq = ?").bind(pid(c), date, seq),
    ...placed.map((s, i) =>
      db
        .prepare("INSERT INTO transcript_segments (project_id, meeting_date, seq, start_ms, end_ms, text, speaker_id, speaker_source, score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(pid(c), date, seq, s.start_ms, s.end_ms, s.text, names[i].speaker_id, names[i].speaker_source, names[i].score),
    ),
  ]);
  const { results } = await db.prepare(`${SEGMENT_SELECT} WHERE project_id = ? AND meeting_date = ? AND seq = ? ORDER BY start_ms`).bind(pid(c), date, seq).all<TranscriptSegment>();
  return c.json({ segments: results });
});

/** Put a name on lines (or clear it). Anyone in the meeting can fix a name; the change is marked as a person's. */
transcript.patch("/meetings/:date/transcript/speakers", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const b = await body<{ ids?: unknown; speaker_id?: unknown }>(c);
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x): x is number => Number.isInteger(x)))].slice(0, 500) : [];
  if (!ids.length) return c.json({ error: "Choose at least one line" }, 400);
  const speaker = b.speaker_id === null ? null : Number(b.speaker_id);
  if (speaker !== null) {
    const people = await allMembers(c.env.DB, pid(c));
    if (!people.some((p) => p.id === speaker && !p.deleted)) return c.json({ error: "That person isn't in this project" }, 400);
  }
  await c.env.DB.prepare(
    `UPDATE transcript_segments SET speaker_id = ?, speaker_source = ?, score = NULL
     WHERE project_id = ? AND meeting_date = ? AND id IN (${ids.map(() => "?").join(",")})`,
  )
    .bind(speaker, speaker === null ? null : "person", pid(c), date, ...ids)
    .run();
  return c.json({ segments: await segmentsOf(c.env.DB, pid(c), date) });
});

/** Start again: removes the transcript and minutes for one meeting. Admins only, since it can't be undone. */
transcript.delete("/meetings/:date/transcript", async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM transcript_segments WHERE project_id = ? AND meeting_date = ?").bind(pid(c), date),
    c.env.DB.prepare("DELETE FROM minutes WHERE project_id = ? AND meeting_date = ?").bind(pid(c), date),
  ]);
  return c.json({ ok: true });
});

/**
 * What a minutes prompt needs: the transcript, roster, check-ins (made public-only by the prompt builders), milestones,
 * the meeting's whiteboard, who is away that day (dates only) and the last accepted minutes, for last week's actions.
 */
async function minutesInput(c: Parameters<typeof me>[0], date: string): Promise<MinutesInput> {
  const db = c.env.DB;
  const [segments, people, { updates }, ms, notes, away, previous] = await Promise.all([
    segmentsOf(db, pid(c), date),
    allMembers(db, pid(c)),
    updatesFor(db, pid(c), date, me(c).id),
    db.prepare("SELECT title, due_date, status, owners FROM milestones WHERE project_id = ? AND deleted = 0 ORDER BY due_date").bind(pid(c)).all<Pick<Milestone, "title" | "due_date" | "status"> & { owners: string }>(),
    db.prepare("SELECT author_id, text FROM meeting_notes WHERE project_id = ? AND meeting_date = ? AND deleted = 0 ORDER BY y, x, id").bind(pid(c), date).all<{ author_id: number; text: string }>(),
    db
      .prepare(
        `SELECT a.member_id, a.from_date, a.to_date FROM away a JOIN memberships s ON s.member_id = a.member_id AND s.project_id = ? AND s.active = 1
         WHERE a.from_date <= ?2 AND a.to_date >= ?2 ORDER BY a.from_date`,
      )
      .bind(pid(c), date)
      .all<{ member_id: number; from_date: string; to_date: string }>(),
    db
      .prepare("SELECT meeting_date AS date, markdown FROM minutes WHERE project_id = ? AND meeting_date < ? AND accepted_at IS NOT NULL ORDER BY meeting_date DESC LIMIT 1")
      .bind(pid(c), date)
      .first<{ date: string; markdown: string }>(),
  ]);
  // Former members stay in the roster so their lines keep a name; only active people are offered as owners.
  const roster = people.filter((p) => !p.deleted).map((p) => ({ id: p.id, name: p.name, role: p.role }));
  const milestones = ms.results.map((m) => ({ ...m, owners: JSON.parse(m.owners || "[]") as number[] }));
  return { date, project: c.get("project")!.title, roster, updates, milestones, segments, whiteboard: notes.results, away: away.results, previous };
}

/** The transcript as Markdown, for people and for pasting into an LLM. */
transcript.get("/meetings/:date/transcript.md", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const input = await minutesInput(c, date);
  if (!input.segments.length) return c.json({ error: "No transcript for this meeting yet" }, 404);
  return new Response(transcriptMarkdown(input), {
    headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="transcript-${date}.md"`, "x-content-type-options": "nosniff" },
  });
});

/** The prompt the app would send Claude, asking for Markdown, to paste into any LLM by hand (no API key needed). */
transcript.get("/meetings/:date/minutes-prompt", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const input = await minutesInput(c, date);
  if (!input.segments.length) return c.json({ error: "No transcript for this meeting yet" }, 404);
  return c.json({ prompt: manualMinutesPrompt(input) });
});

/** Ask Claude for a draft. The prompt holds public check-in content only (rule S4); quotes are checked in code. */
transcript.post("/meetings/:date/minutes/draft", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  if (!c.env.ANTHROPIC_API_KEY) return c.json({ error: "Minutes aren't set up yet: the server has no ANTHROPIC_API_KEY (docs/MAINTAINING.md)." }, 503);
  const input = await minutesInput(c, date);
  const { segments, roster } = input;
  if (segments.length < 3) return c.json({ error: "There isn't enough transcript for minutes yet" }, 400);
  const prompt = minutesPrompt(input);

  const client = new Anthropic({ apiKey: c.env.ANTHROPIC_API_KEY });
  let draft: MinutesDraft | null = null;
  try {
    const res = await client.beta.messages.create({
      model: MINUTES_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: MINUTES_SYSTEM,
      output_config: { format: { type: "json_schema", schema: MINUTES_SCHEMA as unknown as Record<string, unknown> } },
      messages: [{ role: "user", content: prompt }],
    });
    if (res.stop_reason === "refusal") return c.json({ error: "The model declined to write these minutes. Try again, or write them by hand." }, 502);
    if (res.stop_reason === "max_tokens") return c.json({ error: "The minutes came out too long. Try again." }, 502);
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    draft = parseDraft(text);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return c.json({ error: "The Anthropic API key was refused. Check ANTHROPIC_API_KEY." }, 502);
    if (err instanceof Anthropic.RateLimitError) return c.json({ error: "The Anthropic API is busy. Try again in a minute." }, 503);
    console.error("minutes failed", err);
    return c.json({ error: "Couldn't reach the Anthropic API. Try again." }, 502);
  }
  if (!draft) return c.json({ error: "The model's answer couldn't be read. Try again." }, 502);
  const checked = checkQuotes(draft, segments);
  const spoke = new Set(segments.map((s) => s.speaker_id).filter((x) => x !== null));
  const markdown = minutesMarkdown({ project: c.get("project")!.title, date, attendees: roster.filter((p) => spoke.has(p.id)).map((p) => p.name) }, checked);
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO minutes (project_id, meeting_date, draft, markdown, model, drafted_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT (project_id, meeting_date) DO UPDATE SET draft = ?3, markdown = ?4, model = ?5, drafted_at = ?6, updated_at = ?6, accepted_by = NULL, accepted_at = NULL`,
  )
    .bind(pid(c), date, JSON.stringify(checked), markdown, MINUTES_MODEL, now)
    .run();
  return c.json({ draft: checked, markdown, drafted_at: now });
});

/** Save edited minutes, and accept them when `accept` is true. Accepted minutes show in the flight log. */
transcript.put("/meetings/:date/minutes", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const b = await body<{ markdown?: unknown; accept?: unknown }>(c);
  if (typeof b.markdown !== "string" || !b.markdown.trim()) return c.json({ error: "Minutes can't be empty" }, 400);
  if (b.markdown.length > 100_000) return c.json({ error: "Minutes are limited to 100,000 characters" }, 413);
  const now = new Date().toISOString();
  const accept = b.accept === true;
  await c.env.DB.prepare(
    `INSERT INTO minutes (project_id, meeting_date, markdown, accepted_by, accepted_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (project_id, meeting_date) DO UPDATE SET markdown = ?3, updated_at = ?6,
       accepted_by = CASE WHEN ?7 THEN ?4 ELSE minutes.accepted_by END, accepted_at = CASE WHEN ?7 THEN ?5 ELSE minutes.accepted_at END`,
  )
    .bind(pid(c), date, b.markdown, accept ? me(c).id : null, accept ? now : null, now, accept ? 1 : 0)
    .run();
  return c.json({ ok: true, accepted_at: accept ? now : null });
});

/** The minutes as a Markdown file, for people and for LLM context. */
transcript.get("/meetings/:date/minutes.md", async (c) => {
  const date = c.req.param("date");
  const bad = badDate(date);
  if (bad) return c.json({ error: bad }, 400);
  const row = await c.env.DB.prepare("SELECT markdown FROM minutes WHERE project_id = ? AND meeting_date = ?").bind(pid(c), date).first<{ markdown: string }>();
  if (!row?.markdown) return c.json({ error: "No minutes for this meeting yet" }, 404);
  return new Response(row.markdown, {
    headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="minutes-${date}.md"`, "x-content-type-options": "nosniff" },
  });
});
