import { describe, expect, it } from "vitest";
import { applyMeeting, initialMeeting } from "../../src/shared/meeting";
import { checkQuotes, manualMinutesPrompt, MINUTES_SYSTEM, minutesMarkdown, minutesPrompt, minutesSection, parseDraft, publicCheckIn, transcriptMarkdown, type MinutesDraft } from "../../src/shared/minutes";
import {
  assignSpeakers,
  base64Bytes,
  base64Head,
  clock,
  dropPromptEcho,
  encodeWav,
  enrolClips,
  isWav,
  matchVoice,
  nextCut,
  PIECE_MAX_MS,
  PIECE_MIN_MS,
  placeSegments,
  SAMPLE_RATE,
  smoothWindows,
  splitSentences,
  turns,
  voiceScore,
  whisperPrompt,
  windowStarts,
  type VoiceWindow,
} from "../../src/shared/transcript";
import type { Update } from "../../src/shared/types";

const unit = (v: number[]) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

describe("audio pieces", () => {
  it("writes a 16 kHz mono WAV that the server recognises from its base64 head alone", () => {
    const wav = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1, 2]));
    expect(wav.length).toBe(44 + 12);
    expect(isWav(wav)).toBe(true);
    expect(isWav(base64Head(b64(wav)))).toBe(true);
    expect(base64Bytes(b64(wav))).toBe(wav.length);
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(SAMPLE_RATE);
    expect(new DataView(wav.buffer).getInt16(44 + 10, true)).toBe(0x7fff); // 2 is clipped to full scale
    expect(isWav(new TextEncoder().encode("<svg onload=alert(1)>"))).toBe(false);
  });

  it("cuts a piece at the quietest moment between 20 and 30 s, and flushes the rest at the end", () => {
    const len = (s: number) => Math.round(s * SAMPLE_RATE);
    const loud = new Float32Array(len(31)).fill(0.3);
    expect(nextCut(loud.subarray(0, len(29)))).toBeNull(); // still listening
    loud.fill(0, len(24), len(24.3)); // a pause at 24 s
    const cut = nextCut(loud)!;
    expect(cut / SAMPLE_RATE).toBeGreaterThan(24);
    expect(cut / SAMPLE_RATE).toBeLessThan(24.3);
    expect(cut).toBeGreaterThanOrEqual((PIECE_MIN_MS / 1000) * SAMPLE_RATE);
    expect(cut).toBeLessThanOrEqual((PIECE_MAX_MS / 1000) * SAMPLE_RATE);
    expect(nextCut(new Float32Array(len(5)), true)).toBe(len(5));
    expect(nextCut(new Float32Array(0), true)).toBeNull();
  });

  it("lines voice windows up on the recording's 3 s grid inside each piece", () => {
    expect(windowStarts(0, 10_000)).toEqual([0, 3000, 6000]);
    expect(windowStarts(25_000, 30_000)).toEqual([27_000, 30_000, 33_000, 36_000, 39_000, 42_000, 45_000, 48_000, 51_000]);
    expect(enrolClips(SAMPLE_RATE * 10)).toEqual([0, 3, 6].map((s) => s * SAMPLE_RATE)); // 1 s tail dropped
  });
});

describe("naming voices", () => {
  const ana = [unit([1, 0, 0, 0]), unit([0.95, 0.1, 0, 0]), unit([0.9, 0, 0.1, 0])];
  const ben = [unit([0, 1, 0, 0]), unit([0.1, 0.95, 0, 0])];
  const prints = [
    { member_id: 1, vectors: ana },
    { member_id: 2, vectors: ben },
  ];

  it("scores by the mean of a person's 3 closest clips", () => {
    expect(voiceScore(unit([1, 0, 0, 0]), ana)).toBeCloseTo((1 + 0.9945 + 0.9939) / 3, 3);
    expect(voiceScore([1, 0], [])).toBe(0);
  });

  it("names a clear voice and leaves faint or ambiguous ones unknown", () => {
    expect(matchVoice(unit([1, 0.05, 0, 0]), prints).member_id).toBe(1);
    expect(matchVoice(unit([0.05, 1, 0, 0]), prints).member_id).toBe(2);
    expect(matchVoice(unit([0, 0, 0, 1]), prints).member_id).toBeNull(); // nobody enrolled sounds like this
    expect(matchVoice(unit([1, 1, 0, 0]), prints).member_id).toBeNull(); // too close to call
    expect(matchVoice(unit([1, 0, 0, 0]), []).member_id).toBeNull();
  });

  it("smoothing removes a one-window flip but keeps a real change of speaker", () => {
    const w = (ids: (number | null)[]): VoiceWindow[] => ids.map((member_id, i) => ({ start_ms: i * 3000, end_ms: i * 3000 + 3000, member_id, score: 0.9 }));
    expect(smoothWindows(w([1, 1, 2, 1, 1])).map((x) => x.member_id)).toEqual([1, 1, 1, 1, 1]);
    expect(smoothWindows(w([1, 1, 1, 2, 2, 2])).map((x) => x.member_id)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  it("gives each line the person holding most of its named windows, else the presenter as a guess", () => {
    const windows: VoiceWindow[] = [
      { start_ms: 0, end_ms: 3000, member_id: 1, score: 0.9 },
      { start_ms: 3000, end_ms: 6000, member_id: 1, score: 0.9 },
      { start_ms: 6000, end_ms: 9000, member_id: 2, score: 0.9 },
      { start_ms: 9000, end_ms: 12000, member_id: null, score: 0.5 },
    ];
    const lines = [
      { start_ms: 500, end_ms: 5500 }, // all Ana
      { start_ms: 6500, end_ms: 8500 }, // Ben
      { start_ms: 9500, end_ms: 11500 }, // nobody named
    ];
    expect(assignSpeakers(lines, windows, 7)).toEqual([
      { speaker_id: 1, speaker_source: "voice", score: 1 },
      { speaker_id: 2, speaker_source: "voice", score: 1 },
      { speaker_id: 7, speaker_source: "presenter", score: null },
    ]);
    expect(assignSpeakers(lines.slice(2), windows, null)).toEqual([{ speaker_id: null, speaker_source: null, score: null }]);
  });
});

describe("Whisper output", () => {
  it("cuts segments into sentences from word timings, at pauses and long runs", () => {
    const words = (s: string, at: number, gap = 0.2) => s.split(" ").map((w, i) => ({ word: ` ${w}`, start: at + i * gap, end: at + i * gap + 0.15 }));
    const lines = splitSentences([
      { start: 0, end: 9, text: "x", words: [...words("Hello there. How are", 0), ...words("you today", 3)] },
      { start: 10, end: 12, text: " No words here." },
    ]);
    expect(lines.map((l) => l.text.trim())).toEqual(["Hello there.", "How are", "you today", "No words here."]);
    expect(lines[0]).toMatchObject({ start: 0, end: 0.35 });
    const long = splitSentences([{ words: words(Array.from({ length: 45 }, (_, i) => `w${i}`).join(" "), 0) }]);
    expect(long.map((l) => l.text.trim().split(" ").length)).toEqual([40, 5]);
  });

  it("moves lines onto the recording clock and drops empty ones", () => {
    const placed = placeSegments(
      [
        { start: 1, end: 2.5, text: "  Okay,   so  " },
        { start: 3, end: 4, text: " ... " },
        { start: 29, end: 31, text: "past the end" },
      ],
      60_000,
      30_000,
    );
    expect(placed).toEqual([
      { start_ms: 61_000, end_ms: 62_500, text: "Okay, so" },
      { start_ms: 89_000, end_ms: 90_000, text: "past the end" },
    ]);
  });

  it("drops short lines that only echo the prompt back", () => {
    const prompt = whisperPrompt(["Alex"], ["Harbour Lab final report"]);
    const lines = [{ text: "Harbour Lab final report." }, { text: "The Harbour Lab final report is due Friday." }, { text: "Okay." }];
    expect(dropPromptEcho(lines, prompt).map((l) => l.text)).toEqual(["The Harbour Lab final report is due Friday.", "Okay."]);
  });

  it("primes Whisper with names first and stays within its prompt window", () => {
    const p = whisperPrompt(["Alex", "Elena"], ["INFORMS 2026 talk", ...Array.from({ length: 50 }, (_, i) => `Milestone number ${i}`)]);
    expect(p.startsWith("Weekly research meeting with Alex, Elena.")).toBe(true);
    expect(p).toContain("INFORMS 2026 talk.");
    expect(p.length).toBeLessThanOrEqual(600);
  });

  it("formats times and groups a speaker's consecutive lines", () => {
    expect(clock(65_000)).toBe("1:05");
    expect(clock(3_725_000)).toBe("1:02:05");
    expect(turns([{ speaker_id: 1 }, { speaker_id: 1 }, { speaker_id: null }, { speaker_id: 1 }]).map((t) => t.length)).toEqual([2, 1, 1]);
  });
});

describe("minutes", () => {
  const update = (member_id: number, privateText: string): Update => ({
    id: member_id,
    member_id,
    meeting_date: "2026-11-12",
    submitted_at: "2026-11-11T10:00:00Z",
    updated_at: "2026-11-11T10:00:00Z",
    figure: null,
    weather: "sunny",
    done: ["Ran the MILP"],
    issues: [],
    next: ["Write section 3"],
    waiting: [
      { id: "a", member_id: 2, who: "", text: "Data from Ben", private: false, state: "open" },
      { id: "b", member_id: 2, who: "", text: privateText, private: true, state: "open" },
    ],
    fun: "",
    files: "",
    figure_caption: "",
    deep_dive: null,
  });

  it("never puts a private needs-input item in the prompt (S4)", () => {
    const secret = "PRIVATE-ITEM-should-never-leave";
    expect(publicCheckIn(update(1, secret)).waiting).toEqual(["Data from Ben"]);
    const prompt = minutesPrompt({
      date: "2026-11-12",
      project: "Harbour Lab",
      roster: [
        { id: 1, name: "Ana", role: "researcher" },
        { id: 2, name: "Ben", role: "prof" },
      ],
      updates: [update(1, secret)],
      milestones: [{ title: "Final report", due_date: "2026-12-01", status: "in_progress" }],
      segments: [
        { start_ms: 0, text: "Let's start.", speaker_id: 2, speaker_source: "voice" },
        { start_ms: 5000, text: "I ran the MILP.", speaker_id: 1, speaker_source: "presenter" },
        { start_ms: 9000, text: "Nice.", speaker_id: null, speaker_source: null },
      ],
    });
    expect(prompt).not.toContain(secret);
    expect(prompt).toContain("Data from Ben");
    expect(prompt).toContain("[0:05] Ana (guess): I ran the MILP.");
    expect(prompt).toContain("[0:09] ?: Nice.");
    expect(prompt).toContain("Ben (professor)");
  });

  it("asks for no talk time or rankings (F1)", () => {
    expect(MINUTES_SYSTEM).toMatch(/Never report who spoke most, talk time or participation, and never rank people/);
  });

  const draft: MinutesDraft = {
    summary: "We agreed the plan.",
    people: [{ name: "Ana", notes: ["Ran the MILP"] }],
    decisions: [{ text: "Use the new solver", owner: "", due: "", quote: "let's use the NEW solver!", at: "0:05" }],
    actions: [{ text: "Send data", owner: "Ben", due: "Friday", quote: "I will email it tomorrow", at: "0:09" }],
    last_week: ["Ana: book the GPU: done"],
    open_questions: [],
    transcript_fixes: ['[0:05] "milk" → "MILP" (check-in)'],
    please_check: ["Was it Ben?"],
  };

  it("checks each quote against the transcript, ignoring case and punctuation", () => {
    const checked = checkQuotes(draft, [{ text: "OK so, let's use the new solver." }, { text: "And Ben sends the data." }]);
    expect(checked.decisions[0].verified).toBe(true);
    expect(checked.actions[0].verified).toBe(false);
  });

  it("reads the model's JSON defensively", () => {
    expect(parseDraft("not json")).toBeNull();
    expect(parseDraft('{"people": []}')).toBeNull();
    const d = parseDraft(JSON.stringify({ summary: "S", people: [{ name: "Ana", notes: ["x", 3] }], decisions: [{ text: "", quote: "q" }, { text: "T", quote: "q" }], actions: "nope" }))!;
    expect(d.people[0].notes).toEqual(["x"]);
    expect(d.decisions).toHaveLength(1);
    expect(d.actions).toEqual([]);
  });

  it("writes Markdown with YAML front matter and flags unverified quotes", () => {
    const md = minutesMarkdown({ project: 'Harbour Lab "Standup"', date: "2026-11-12", attendees: ["Ana", "Ben"] }, checkQuotes(draft, [{ text: "let's use the new solver" }]));
    expect(md.startsWith('---\nproject: "Harbour Lab \\"Standup\\""\ndate: 2026-11-12\nattendees: ["Ana", "Ben"]')).toBe(true);
    expect(md).toContain("## Decisions");
    expect(md).toContain("**Ben**: Send data (due Friday)");
    expect(md).toContain("⚠ quote not found in transcript");
    expect(md.split("⚠").length).toBe(2);
    expect(md).toContain("## Last week's actions\n\n- Ana: book the GPU: done");
    expect(md).toContain('## Transcript fixes\n\n- [0:05] "milk" → "MILP" (check-in)');
  });

  it("the API and the copied prompt share the same rules and both ask for transcript fixes", () => {
    const manual = manualMinutesPrompt({ date: "2026-11-12", project: "Harbour Lab", roster: [], updates: [], milestones: [], segments: [] });
    for (const rule of ["Never rephrase.", "from the uncorrected transcript", "only if the person agreed", "said off the record"]) {
      expect(MINUTES_SYSTEM).toContain(rule);
      expect(manual).toContain(rule);
    }
    expect(MINUTES_SYSTEM).toContain("transcript_fixes");
    // Only the copied prompt reaches a chat that may hold the team's files, so only it asks for them.
    expect(manual).toContain("stop and ask me for them");
    expect(MINUTES_SYSTEM).not.toContain("ask me");
  });
});

describe("recording light (meeting state)", () => {
  it("whoever starts recording owns it, anyone pauses or resumes, and stopping clears the owner", () => {
    let s = applyMeeting(initialMeeting(), { type: "recording", state: "on" }, 0);
    expect(s.recording).toBe("off"); // no owner, no recording
    s = applyMeeting(s, { type: "recording", state: "on", by: 3 }, 0);
    expect(s).toMatchObject({ recording: "on", recording_by: 3 });
    s = applyMeeting(s, { type: "recording", state: "paused", by: 5 }, 0);
    expect(s).toMatchObject({ recording: "paused", recording_by: 3 });
    s = applyMeeting(s, { type: "reset" }, 0);
    expect(s).toMatchObject({ recording: "paused", recording_by: 3 }); // resetting the round doesn't stop the recorder
    s = applyMeeting(s, { type: "recording", state: "off", by: 5 }, 0);
    expect(s).toMatchObject({ recording: "off", recording_by: null });
  });
});

describe("exports", () => {
  const input = {
    date: "2026-11-12",
    project: "Harbour Lab",
    roster: [
      { id: 1, name: "Ana", role: "researcher" },
      { id: 2, name: "Ben", role: "prof" },
    ],
    segments: [
      { start_ms: 0, text: "Let's start.", speaker_id: 2, speaker_source: "voice" },
      { start_ms: 2000, text: "Agenda first.", speaker_id: 2, speaker_source: "voice" },
      { start_ms: 65_000, text: "I ran it.", speaker_id: 1, speaker_source: "presenter" },
      { start_ms: 70_000, text: "Nice.", speaker_id: null, speaker_source: null },
    ],
  };

  it("writes the transcript as Markdown turns with YAML front matter", () => {
    const md = transcriptMarkdown(input);
    expect(md).toContain('---\nproject: "Harbour Lab"\ndate: 2026-11-12\nspeakers: ["Ben", "Ana"]');
    expect(md).toContain("**[0:00] Ben:** Let's start. Agenda first.");
    expect(md).toContain("**[1:05] Ana (guess):** I ran it.");
    expect(md).toContain("**[1:10] Unknown speaker:** Nice.");
  });

  it("the manual prompt puts the material first, the instructions last, and asks for the app's Markdown layout", () => {
    const p = manualMinutesPrompt({ ...input, updates: [], milestones: [] });
    expect(p.startsWith("Below are a meeting transcript")).toBe(true);
    expect(p.indexOf("</transcript>")).toBeLessThan(p.indexOf("<instructions>"));
    expect(p.trimEnd().endsWith("</instructions>")).toBe(true);
    for (const h of ["## Updates", "## Decisions", "## Actions", "## Last week's actions", "## Open questions", "## Transcript fixes", "## Please check"]) expect(p).toContain(h);
    expect(p).toContain("[1:05] Ana (guess): I ran it.");
    expect(p).not.toContain("\r");
  });

  it("the prompt carries the week's whiteboard, who is away, milestone owners and last week's actions", () => {
    const previous = [
      "# Minutes, 2026-11-05",
      "",
      "## Decisions",
      "",
      "- Keep the solver",
      "",
      "## Actions",
      "",
      "- **Ana**: Book the GPU (due Friday)  ",
      '  > "I\'ll book the GPU" [3:10]',
      "",
      "## Open questions",
      "",
      "- None",
    ].join("\n");
    const p = minutesPrompt({
      ...input,
      updates: [],
      milestones: [{ title: "Final report", due_date: "2026-12-01", status: "at_risk", owners: [1, 99] }],
      whiteboard: [{ author_id: 2, text: "Budget\nby Friday" }, { author_id: 1, text: "  " }],
      away: [{ member_id: 1, from_date: "2026-11-10", to_date: "2026-11-14" }],
      previous: { date: "2026-11-05", markdown: previous },
    });
    expect(p).toContain("<whiteboard>\n- Ben: Budget / by Friday\n</whiteboard>");
    expect(p).toContain("<away>\nAna: 2026-11-10 to 2026-11-14\n</away>");
    expect(p).toContain("- Final report (due 2026-12-01, at risk; Ana)");
    expect(p).toContain('<last_meeting_actions date="2026-11-05">\n- **Ana**: Book the GPU (due Friday)\n</last_meeting_actions>');
    expect(p).not.toContain("I'll book the GPU"); // quotes stay out
    expect(p).not.toContain("Keep the solver");
    // Empty blocks are left out rather than sent empty.
    const bare = minutesPrompt({ ...input, updates: [], milestones: [] });
    for (const tag of ["<check_ins>", "<whiteboard>", "<away>", "<milestones>", "<last_meeting_actions"]) expect(bare).not.toContain(tag);
  });

  it("reads one section of saved minutes, without quotes, and treats '- None' as empty", () => {
    const md = "## Actions\r\n\r\n- **Ben**: Send data\r\n  > \"quote\" [0:09]\r\n\r\n## Open questions\r\n\r\n- None\r\n";
    expect(minutesSection(md, "Actions")).toBe("- **Ben**: Send data");
    expect(minutesSection(md, "Open questions")).toBe("");
    expect(minutesSection(md, "Decisions")).toBe("");
  });
});
