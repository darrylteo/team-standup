import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeWav, VOICE_MODEL } from "../../src/shared/transcript";
import type { Member } from "../../src/shared/types";
import { toBase64 } from "../../src/worker/photo";

const GLOBAL = /^\/(session|projects|account|avatars|health|export)(\/|\?|$)/;
const url = (path: string) => (GLOBAL.test(path) ? `/api${path}` : `/api/p/1${path}`);
const call = async (path: string, opts: { as?: string; method?: string; body?: unknown } = {}) => {
  const res = await exports.default.fetch(`http://localhost${url(path)}`, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", "x-dev-user": opts.as ?? "alex@lab.test" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
const ids = async () => Object.fromEntries(((await call("/members")).json as Member[]).map((m) => [m.name, m.id])) as Record<string, number>;
const b64 = toBase64;
const WAV = b64(encodeWav(new Float32Array(1600)));
const vec = (k: number) => Array.from({ length: 64 }, (_, i) => (i === k ? 1 : 0));

const DATE = "2026-11-19";
// What Workers AI returns for a piece: one segment, two sentences, with word timings.
const WHISPER = {
  text: "We ran it. It works.",
  segments: [
    {
      start: 0,
      end: 3,
      text: " We ran it. It works.",
      words: [
        { word: " We", start: 0, end: 0.3 },
        { word: " ran", start: 0.3, end: 0.6 },
        { word: " it.", start: 0.6, end: 0.9 },
        { word: " It", start: 2, end: 2.2 },
        { word: " works.", start: 2.2, end: 2.8 },
      ],
    },
  ],
};
const ai = () => vi.spyOn(env.AI!, "run").mockResolvedValue(WHISPER as never);

afterEach(() => vi.restoreAllMocks());

describe("voice samples (rules S3, S8)", () => {
  it("keeps a WAV sample that only its owner can hear or delete", async () => {
    const add = await call("/account/voice", { as: "priya@lab.test", body: { audio: WAV, seconds: 9, embedding: [vec(1), vec(2)], model: VOICE_MODEL } });
    expect(add.status).toBe(201);
    const id = add.json.sample.id;
    const mine = await exports.default.fetch(`http://localhost/api/account/voice/${id}/audio`, { headers: { "x-dev-user": "priya@lab.test" } });
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("audio/wav");
    // Teammates and admins can't play or delete it.
    expect((await call(`/account/voice/${id}/audio`, { as: "alex@lab.test" })).status).toBe(404);
    expect((await call(`/account/voice/${id}`, { as: "elena@lab.test", method: "DELETE" })).status).toBe(404);
    expect((await call("/account/voice", { as: "alex@lab.test" })).json.samples).toEqual([]);
    expect((await call(`/account/voice/${id}`, { as: "priya@lab.test", method: "DELETE" })).status).toBe(200);
  });

  it("refuses anything that isn't a WAV, oversize samples and odd fingerprints", async () => {
    const svg = btoa("<svg onload=alert(1)></svg>");
    expect((await call("/account/voice", { body: { audio: svg, seconds: 9, embedding: [vec(1)], model: VOICE_MODEL } })).status).toBe(415);
    const big = b64(encodeWav(new Float32Array(510_000)));
    expect((await call("/account/voice", { body: { audio: big, seconds: 30, embedding: [vec(1)], model: VOICE_MODEL } })).status).toBe(413);
    expect((await call("/account/voice", { body: { audio: WAV, seconds: 9, embedding: [[1, 2]], model: VOICE_MODEL } })).status).toBe(400);
    expect((await call("/account/voice", { body: { audio: WAV, seconds: 9, embedding: [vec(1)], model: "other/model" } })).status).toBe(400);
  });

  it("recorders get voiceprints of the project's active members, never the audio", async () => {
    await call("/account/voice", { as: "leo@lab.test", body: { audio: WAV, seconds: 9, embedding: [vec(3), vec(4)], model: VOICE_MODEL } });
    const res = await call("/voiceprints");
    const leo = (await ids()).Leo;
    const p = res.json.voiceprints.find((v: { member_id: number }) => v.member_id === leo);
    expect(p.vectors).toEqual([vec(3), vec(4)]);
    expect(res.text).not.toContain(WAV.slice(0, 40));
    // Someone outside the project gets nothing.
    expect((await call("/voiceprints", { as: "lurker@example.edu" })).status).toBe(403);
  });
});

describe("transcript pieces", () => {
  it("transcribes a piece into sentence lines named from the recorder's voice windows", async () => {
    const run = ai();
    const { Priya, Alex } = await ids();
    const res = await call(`/meetings/${DATE}/transcript/pieces`, {
      body: {
        seq: 0,
        start_ms: 60_000,
        duration_ms: 30_000,
        audio: WAV,
        presenter_id: Alex,
        windows: [
          { start_ms: 60_000, end_ms: 61_500, member_id: Priya, score: 0.9 },
          { start_ms: 61_500, end_ms: 63_000, member_id: null, score: 0.4 },
          { start_ms: 63_000, end_ms: 66_000, member_id: 99_999, score: 0.95 }, // not in the project: ignored
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json.segments.map((s: { text: string; start_ms: number; speaker_id: number; speaker_source: string }) => [s.text, s.start_ms, s.speaker_id, s.speaker_source])).toEqual([
      ["We ran it.", 60_000, Priya, "voice"],
      ["It works.", 62_000, Alex, "presenter"],
    ]);
    const input = run.mock.calls[0][1] as { audio: string; initial_prompt: string };
    expect(input.audio).toBe(WAV);
    expect(input.initial_prompt).toContain("Alex");
  });

  it("a retried piece replaces its lines instead of doubling them", async () => {
    ai();
    const piece = { seq: 1, start_ms: 90_000, duration_ms: 30_000, audio: WAV, windows: [], presenter_id: null };
    await call(`/meetings/${DATE}/transcript/pieces`, { body: piece });
    await call(`/meetings/${DATE}/transcript/pieces`, { body: piece });
    const all = (await call(`/meetings/${DATE}/transcript`)).json.segments;
    expect(all.filter((s: { seq: number }) => s.seq === 1)).toHaveLength(2);
  });

  it("never stores meeting audio and refuses non-WAV or oversize pieces (S3)", async () => {
    ai();
    const piece = { seq: 9, start_ms: 0, duration_ms: 30_000, windows: [], presenter_id: null };
    expect((await call(`/meetings/${DATE}/transcript/pieces`, { body: { ...piece, audio: btoa("<html>") } })).status).toBe(415);
    expect((await call(`/meetings/${DATE}/transcript/pieces`, { body: { ...piece, audio: b64(encodeWav(new Float32Array(700_000))) } })).status).toBe(413);
    expect((await call(`/meetings/${DATE}/transcript/pieces`, { body: { ...piece, duration_ms: 120_000, audio: WAV } })).status).toBe(400);
    const tables = await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all<{ name: string; sql: string }>();
    // Only voice samples hold audio; transcript tables have no audio column.
    expect(tables.results.filter((t) => /\baudio\b/i.test(t.sql)).map((t) => t.name)).toEqual(["voice_samples"]);
  });

  it("tells the recorder to retry when Workers AI fails", async () => {
    vi.spyOn(env.AI!, "run").mockRejectedValue(new Error("capacity"));
    const res = await call(`/meetings/${DATE}/transcript/pieces`, { body: { seq: 5, start_ms: 0, duration_ms: 30_000, audio: WAV, windows: [] } });
    expect(res.status).toBe(502);
  });

  it("anyone in the project fixes names; only active teammates can be named; outsiders see nothing (S6)", async () => {
    ai();
    const { Leo } = await ids();
    const lines = (await call(`/meetings/${DATE}/transcript`, { as: "priya@lab.test" })).json.segments;
    const res = await call(`/meetings/${DATE}/transcript/speakers`, { as: "priya@lab.test", method: "PATCH", body: { ids: [lines[0].id], speaker_id: Leo } });
    expect(res.status).toBe(200);
    expect(res.json.segments.find((s: { id: number }) => s.id === lines[0].id)).toMatchObject({ speaker_id: Leo, speaker_source: "person" });
    expect((await call(`/meetings/${DATE}/transcript/speakers`, { method: "PATCH", body: { ids: [lines[0].id], speaker_id: 99_999 } })).status).toBe(400);
    expect((await call(`/meetings/${DATE}/transcript`, { as: "lurker@example.edu" })).status).toBe(403);
    expect((await call(`/meetings/${DATE}/transcript/pieces`, { as: "lurker@example.edu", body: { seq: 0, start_ms: 0, duration_ms: 1000, audio: WAV } })).status).toBe(403);
  });

  it("only admins delete a transcript (S5)", async () => {
    expect((await call(`/meetings/${DATE}/transcript`, { as: "priya@lab.test", method: "DELETE" })).status).toBe(403);
    expect((await call(`/meetings/2026-11-26/transcript`, { method: "DELETE" })).status).toBe(200);
  });
});

describe("minutes", () => {
  it("says drafting isn't set up without an API key, but people can still write and accept minutes", async () => {
    expect((await call(`/meetings/${DATE}/transcript`)).json.minutes_ready).toBe(!!env.ANTHROPIC_API_KEY);
    if (!env.ANTHROPIC_API_KEY) expect((await call(`/meetings/${DATE}/minutes/draft`, { body: {} })).status).toBe(503);
    const md = "---\ndate: 2026-11-19\n---\n\n# Minutes\n\n- We ran it.";
    expect((await call(`/meetings/${DATE}/minutes`, { method: "PUT", body: { markdown: md } })).status).toBe(200);
    expect((await call(`/meetings/${DATE}/transcript`)).json.minutes).toMatchObject({ markdown: md, accepted_at: null });
    const accepted = await call(`/meetings/${DATE}/minutes`, { as: "elena@lab.test", method: "PUT", body: { markdown: md, accept: true } });
    expect(accepted.json.accepted_at).toBeTruthy();
    const file = await exports.default.fetch(`http://localhost/api/p/1/meetings/${DATE}/minutes.md`, { headers: { "x-dev-user": "priya@lab.test" } });
    expect(file.headers.get("content-type")).toContain("text/markdown");
    expect(await file.text()).toBe(md);
    expect((await call(`/meetings/${DATE}/minutes`, { method: "PUT", body: { markdown: "  " } })).status).toBe(400);
  });

  it("recording state: whoever starts it is taken from the session, not the body (S2)", async () => {
    const { Priya } = await ids();
    const res = await call(`/meetings/${DATE}/actions`, { as: "priya@lab.test", body: { type: "recording", state: "on", by: 1 } });
    expect(res.json.state).toMatchObject({ recording: "on", recording_by: Priya });
    expect((await call(`/meetings/${DATE}/actions`, { body: { type: "recording", state: "paused" } })).json.state).toMatchObject({ recording: "paused", recording_by: Priya });
    expect((await call(`/meetings/${DATE}/actions`, { body: { type: "recording", state: "off" } })).json.state).toMatchObject({ recording: "off", recording_by: null });
  });
});

describe("exports (no API key needed)", () => {
  it("downloads the transcript as Markdown with names and times", async () => {
    const res = await exports.default.fetch(`http://localhost/api/p/1/meetings/${DATE}/transcript.md`, { headers: { "x-dev-user": "priya@lab.test" } });
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toContain(`transcript-${DATE}.md`);
    const md = await res.text();
    expect(md).toMatch(/^---\nproject: "Harbour Lab"\ndate: 2026-11-19\n/);
    expect(md).toMatch(/\*\*\[\d+:\d\d\] \w+( \(guess\))?:\*\* /);
    expect((await call(`/meetings/2026-12-31/transcript.md`)).status).toBe(404);
    expect((await call(`/meetings/${DATE}/transcript.md`, { as: "lurker@example.edu" })).status).toBe(403);
  });

  it("the copy-for-an-LLM prompt has the instructions and transcript but never a private item (S4)", async () => {
    const { Elena } = await ids();
    const secret = "PRIVATE-should-never-reach-an-LLM";
    await call(`/updates/${DATE}`, { method: "PUT", as: "leo@lab.test", body: { done: ["Ran the MILP"], waiting: [{ member_id: Elena, text: secret, private: true }, { member_id: Elena, text: "public ask" }], submit: true } });
    for (const as of ["leo@lab.test", "elena@lab.test", "priya@lab.test"]) {
      const { prompt } = (await call(`/meetings/${DATE}/minutes-prompt`, { as })).json;
      expect(prompt).not.toContain(secret);
      expect(prompt).toContain("public ask");
      expect(prompt).toContain("<instructions>");
      expect(prompt).toContain("## Actions");
      expect(prompt).toContain("<transcript>");
    }
  });

  it("the copied prompt carries the week's whiteboard, away dates without their note, and last week's actions", async () => {
    await call(`/notes/${DATE}`, { as: "leo@lab.test", body: { text: "Whiteboard: rerun with the 2025 fleet" } });
    await call("/account/away", { as: "elena@lab.test", body: { from_date: DATE, to_date: DATE, note: "SECRET-away-note" } });
    const earlier = "2026-11-12";
    await call(`/meetings/${earlier}/minutes`, { method: "PUT", body: { markdown: '# Minutes\n\n## Actions\n\n- **Leo**: Rerun the MILP  \n  > "I will rerun it" [1:00]\n\n## Open questions\n\n- None\n', accept: true } });
    const { prompt } = (await call(`/meetings/${DATE}/minutes-prompt`)).json;
    expect(prompt).toMatch(/<whiteboard>\n- Leo\w*: Whiteboard: rerun with the 2025 fleet/);
    expect(prompt).toMatch(new RegExp(`<away>\\nElena\\w*: ${DATE} to ${DATE}`));
    expect(prompt).not.toContain("SECRET-away-note");
    expect(prompt).toContain(`<last_meeting_actions date="${earlier}">\n- **Leo**: Rerun the MILP\n</last_meeting_actions>`);
  });

  it("the project export carries every transcript line and all minutes", async () => {
    const lines = (await call(`/meetings/${DATE}/transcript`)).json.segments;
    const exp = (await call("/project/export")).json;
    expect(exp.tables.transcript_segments.filter((s: { meeting_date: string }) => s.meeting_date === DATE)).toHaveLength(lines.length);
    expect(exp.tables.minutes.some((m: { meeting_date: string; markdown: string }) => m.meeting_date === DATE && m.markdown.includes("We ran it."))).toBe(true);
    // Voice samples stay out of exports: only their owner may hear them (S8).
    expect(exp.tables.voice_samples).toBeUndefined();
  });
});
