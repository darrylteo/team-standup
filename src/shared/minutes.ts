// Meeting minutes: what the LLM is asked, how its answer is checked, and the Markdown people accept. Pure: no I/O.
import { clock } from "./transcript";
import type { Milestone, Update } from "./types";

export const MINUTES_MODEL = "claude-opus-5-5";

export interface MinutesItem {
  text: string;
  owner: string; // a name from the roster, or "" when nobody owns it
  due: string; // as said in the meeting ("next Thursday"), or ""
  quote: string; // words copied from the transcript that support the item
  at: string; // the transcript time of the quote, "m:ss"
  verified?: boolean; // set by checkQuotes: the quote really is in the transcript
}

export interface MinutesDraft {
  summary: string;
  people: { name: string; notes: string[] }[];
  decisions: MinutesItem[];
  actions: MinutesItem[];
  last_week: string[]; // each of last meeting's actions: done, still open or not mentioned
  open_questions: string[];
  transcript_fixes: string[]; // misheard words, wrong speakers and made-up lines, as `[m:ss] "heard" → "meant" (why)`
  please_check: string[];
}

const ITEM = {
  type: "object",
  additionalProperties: false,
  required: ["text", "owner", "due", "quote", "at"],
  properties: {
    text: { type: "string" },
    owner: { type: "string" },
    due: { type: "string" },
    quote: { type: "string" },
    at: { type: "string" },
  },
} as const;

const STRINGS = { type: "array", items: { type: "string" } } as const;

/** JSON schema the model must answer in (structured outputs). */
export const MINUTES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "people", "decisions", "actions", "last_week", "open_questions", "transcript_fixes", "please_check"],
  properties: {
    summary: { type: "string" },
    people: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "notes"],
        properties: { name: { type: "string" }, notes: STRINGS },
      },
    },
    decisions: { type: "array", items: ITEM },
    actions: { type: "array", items: ITEM },
    last_week: STRINGS,
    open_questions: STRINGS,
    transcript_fixes: STRINGS,
    please_check: STRINGS,
  },
} as const;

// The instructions come in three parts so the API prompt and the copied prompt say the same thing. The copied prompt
// adds a step for the team's own files, which only a chat or agent with those files can take. The model is capable:
// each line covers something it can't know (how the transcript was made, the app's rules) or a known way minutes of a
// research meeting go wrong. Add a line only for a failure seen in practice.
const ABOUT = `Write the minutes of this weekly meeting of a research group at SUTD.

The transcript came from one room microphone through Whisper, which often mishears names, technical terms and numbers. Speakers were named by voice matching: "?" is unknown and "(guess)" is whoever was presenting.`;

const FILES_STEP = `Before you start, read the team's documents: attached files, project knowledge or folders you can open. Each check-in's "Files" line says where that person's work lives. If you can see none, stop and ask me for them, and continue without only if I say so.`;

const RULES = `Correct the transcript first, listing every fix under transcript fixes as [m:ss] "heard" → "meant" (why), [m:ss] speaker → Name (why) or [m:ss] "line" → remove (why).
- Change a word only when the roster, check-ins, milestones or a document show what was meant. Never rephrase.
- Change a speaker only when the content shows who was talking.
- Remove lines Whisper made up in silence or noise ("thank you for watching", a phrase looping, a line that only repeats a name or the project title).
- Put a number you can't settle under please check.

Then write the minutes: a summary of 3 to 6 sentences and 1 to 4 notes per person who gave an update.
- Report what was said. Check-ins and documents are for spelling and context only.
- Keep hedges and numbers as said; a preliminary result stays preliminary.
- A professor's suggestion is an action only if the person agreed. Otherwise note it as a suggestion.
- Credit an idea only to a known speaker. A "?" or "(guess)" line is not enough.
- Quote 5 to 25 words exactly from the uncorrected transcript, with the time, for each decision and action. Owners come from the roster. Give a due date only if one was said, adding the calendar date to a relative one ("next Friday (2026-11-20)").
- Mark each of last meeting's actions as reported done, still open or not mentioned.

Leave out small talk, personal matters and anything said off the record. Never report who spoke most, talk time or participation, and never rank people.`;

/** System prompt for one-click drafting through the API, which answers in MINUTES_SCHEMA. */
export const MINUTES_SYSTEM = `${ABOUT}\n\n${RULES}\n\nAnswer in the JSON fields summary, people, decisions, actions, last_week, open_questions, transcript_fixes and please_check.`;

/** Check-in content that every member can see. Private "needs input" items never reach a prompt (rule S4). */
export function publicCheckIn(u: Update): { done: string[]; issues: string[]; next: string[]; waiting: string[]; deep_dive: string; figure: string; files: string } {
  return {
    done: u.done,
    issues: u.issues,
    next: u.next,
    waiting: u.waiting.filter((w) => !w.private).map((w) => w.text),
    deep_dive: u.deep_dive?.topic ?? "",
    figure: u.figure_caption,
    files: u.files,
  };
}

export interface MinutesInput {
  date: string;
  project: string;
  roster: { id: number; name: string; role: string }[];
  updates: Update[];
  milestones: (Pick<Milestone, "title" | "due_date" | "status"> & { owners?: number[] })[];
  segments: { start_ms: number; text: string; speaker_id: number | null; speaker_source: string | null }[];
  whiteboard?: { author_id: number; text: string }[]; // this meeting's whiteboard notes
  away?: { member_id: number; from_date: string; to_date: string }[]; // who is away that day (dates only, no notes)
  previous?: { date: string; markdown: string } | null; // the last accepted minutes before this meeting
}

/** Transcript lines as the model reads them: "[12:03] Alex: …". */
export function transcriptLines(input: Pick<MinutesInput, "roster" | "segments">): string {
  const names = new Map(input.roster.map((p) => [p.id, p.name]));
  return input.segments
    .map((s) => {
      const who = s.speaker_id === null ? "?" : `${names.get(s.speaker_id) ?? "?"}${s.speaker_source === "presenter" ? " (guess)" : ""}`;
      return `[${clock(s.start_ms)}] ${who}: ${s.text}`;
    })
    .join("\n");
}

/** One "## <heading>" section of a minutes Markdown file, without its quote lines; "" when it is missing or empty. */
export function minutesSection(markdown: string, heading: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  const body = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .filter((l) => !/^\s*>/.test(l) && l.trim())
    .map((l) => l.trimEnd())
    .join("\n");
  return /^- None$/.test(body.trim()) ? "" : body;
}

const MILESTONE_STATUS: Record<string, string> = { planned: "planned", in_progress: "in progress", at_risk: "at risk", done: "done" };

/** What the team wrote that week, then the transcript: the long material goes before any instructions. */
export function minutesPrompt(input: MinutesInput): string {
  const names = new Map(input.roster.map((p) => [p.id, p.name]));
  const nameOf = (id: number) => names.get(id) ?? "someone";
  const field = (label: string, v: string | string[]) => {
    const s = Array.isArray(v) ? v.filter((x) => x.trim()).join("; ") : v.trim();
    return s ? [`${label}: ${s}`] : [];
  };
  const checkIns = input.updates
    .filter((u) => u.submitted_at && names.has(u.member_id))
    .map((u) => {
      const c = publicCheckIn(u);
      return [
        `### ${nameOf(u.member_id)}`,
        ...field("Done", c.done),
        ...field("Issues", c.issues),
        ...field("Next", c.next),
        ...field("Waiting on", c.waiting),
        ...field("Deep dive requested", c.deep_dive),
        ...field("Figure", c.figure),
        ...field("Files", c.files),
      ].join("\n");
    });
  const block = (tag: string, lines: string[], attrs = "") => (lines.length ? [`<${tag}${attrs}>\n${lines.join("\n")}\n</${tag}>`] : []);
  const lastActions = input.previous ? minutesSection(input.previous.markdown, "Actions") : "";
  return [
    `<meeting project=${JSON.stringify(input.project)} date="${input.date}">`,
    ...block(
      "roster",
      input.roster.map((p) => `${p.name} (${p.role === "prof" ? "professor" : "researcher"})`),
    ),
    ...block("check_ins", checkIns),
    ...block(
      "whiteboard",
      (input.whiteboard ?? []).filter((n) => n.text.trim()).map((n) => `- ${nameOf(n.author_id)}: ${n.text.trim().replace(/\s*\n\s*/g, " / ")}`),
    ),
    ...block(
      "away",
      (input.away ?? []).filter((a) => names.has(a.member_id)).map((a) => `${nameOf(a.member_id)}: ${a.from_date} to ${a.to_date}`),
    ),
    ...block(
      "milestones",
      input.milestones.map((m) => {
        const owners = (m.owners ?? []).filter((id) => names.has(id)).map(nameOf);
        return `- ${m.title} (due ${m.due_date}, ${MILESTONE_STATUS[m.status] ?? m.status}${owners.length ? `; ${owners.join(", ")}` : ""})`;
      }),
    ),
    ...(lastActions ? block("last_meeting_actions", [lastActions], ` date="${input.previous!.date}"`) : []),
    `<transcript>\n${transcriptLines(input)}\n</transcript>`,
    "</meeting>",
  ].join("\n\n");
}

/** How the copied prompt asks for its answer: the same Markdown the app writes, so it pastes straight into Minutes. */
const MANUAL_FORMAT = `Answer in Markdown only, in this layout. Keep every heading and write "- None" under an empty one.

# Minutes, <meeting date>

<summary>

## Updates

### <name>

- <note>

## Decisions

- <decision>
  > "<exact quote from the transcript>" [<time>]

## Actions

- **<owner>**: <action> (due <due date, if one was said>)
  > "<exact quote from the transcript>" [<time>]

## Last week's actions

- <action>: <done, still open or not mentioned>

## Open questions

- <question>

## Transcript fixes

- [<time>] "<heard>" → "<meant>" (<why>)

## Please check

- <item>`;

/**
 * Everything to paste into a chat or agent by hand (Claude, ChatGPT…): this week's material and the transcript first,
 * then the app's instructions with a step for the team's own files, asking for the app's Markdown layout.
 * Built from public check-in content only (rule S4).
 */
export function manualMinutesPrompt(input: MinutesInput): string {
  const lead = "Below are a meeting transcript and what the team wrote that week. Your instructions follow them.";
  // Windows checkouts give these template strings \r\n line ends; the pasted prompt uses plain \n.
  return [lead, minutesPrompt(input), `<instructions>\n${ABOUT}\n\n${FILES_STEP}\n\n${RULES}\n\n${MANUAL_FORMAT}\n</instructions>`].join("\n\n").replace(/\r\n/g, "\n");
}

/** The transcript as Markdown: who said what and when, for people to read and for LLM context. */
export function transcriptMarkdown(input: Pick<MinutesInput, "project" | "date" | "roster" | "segments">): string {
  const names = new Map(input.roster.map((p) => [p.id, p.name]));
  const turns: { who: string; at: number; text: string[] }[] = [];
  for (const s of input.segments) {
    const who = s.speaker_id === null ? "Unknown speaker" : `${names.get(s.speaker_id) ?? "Unknown speaker"}${s.speaker_source === "presenter" ? " (guess)" : ""}`;
    const last = turns[turns.length - 1];
    if (last && last.who === who) last.text.push(s.text);
    else turns.push({ who, at: s.start_ms, text: [s.text] });
  }
  const speakers = [...new Set(input.segments.flatMap((s) => (s.speaker_id !== null && names.has(s.speaker_id) ? [names.get(s.speaker_id)!] : [])))];
  return [
    "---",
    `project: ${JSON.stringify(input.project)}`,
    `date: ${input.date}`,
    `speakers: [${speakers.map((n) => JSON.stringify(n)).join(", ")}]`,
    "source: Team Standup transcript (automatic speech recognition; names come from voice samples and may be wrong)",
    "---",
    "",
    `# Transcript, ${input.date}`,
    "",
    ...turns.map((t) => `**[${clock(t.at)}] ${t.who}:** ${t.text.join(" ")}\n`),
  ].join("\n");
}

const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Mark each decision and action whose quote really appears in the transcript (ignoring case and punctuation). */
export function checkQuotes(draft: MinutesDraft, segments: { text: string }[]): MinutesDraft {
  const all = ` ${plain(segments.map((s) => s.text).join(" "))} `;
  const mark = (i: MinutesItem) => ({ ...i, verified: plain(i.quote).length > 0 && all.includes(` ${plain(i.quote)} `) });
  return { ...draft, decisions: draft.decisions.map(mark), actions: draft.actions.map(mark) };
}

/** Pull the model's JSON out of its reply and coerce it to the expected shape; null if it is unusable. */
export function parseDraft(text: string): MinutesDraft | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const items = (v: unknown): MinutesItem[] =>
    Array.isArray(v)
      ? v.map((x: Record<string, unknown>) => ({ text: str(x?.text), owner: str(x?.owner), due: str(x?.due), quote: str(x?.quote), at: str(x?.at) })).filter((x) => x.text)
      : [];
  if (typeof raw?.summary !== "string") return null;
  return {
    summary: raw.summary,
    people: Array.isArray(raw.people) ? raw.people.map((p: Record<string, unknown>) => ({ name: str(p?.name), notes: strs(p?.notes) })).filter((p) => p.name) : [],
    decisions: items(raw.decisions),
    actions: items(raw.actions),
    last_week: strs(raw.last_week),
    open_questions: strs(raw.open_questions),
    transcript_fixes: strs(raw.transcript_fixes),
    please_check: strs(raw.please_check),
  };
}

const yamlString = (s: string) => JSON.stringify(s);

/** Markdown with YAML front matter: what people edit and accept, and what LLMs read later. */
export function minutesMarkdown(meta: { project: string; date: string; attendees: string[] }, d: MinutesDraft): string {
  const item = (i: MinutesItem) => {
    const who = i.owner ? `**${i.owner}**: ` : "";
    const due = i.due ? ` (due ${i.due})` : "";
    const check = i.verified === false ? " ⚠ quote not found in transcript" : "";
    return `- ${who}${i.text}${due}  \n  > "${i.quote}" [${i.at}]${check}`;
  };
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "- None");
  return [
    "---",
    `project: ${yamlString(meta.project)}`,
    `date: ${meta.date}`,
    `attendees: [${meta.attendees.map(yamlString).join(", ")}]`,
    "source: Team Standup transcript (automatic; check names and numbers)",
    "---",
    "",
    `# Minutes, ${meta.date}`,
    "",
    d.summary,
    "",
    "## Updates",
    "",
    d.people.length ? d.people.map((p) => `### ${p.name}\n\n${list(p.notes)}`).join("\n\n") : "- None",
    "",
    "## Decisions",
    "",
    d.decisions.length ? d.decisions.map(item).join("\n") : "- None",
    "",
    "## Actions",
    "",
    d.actions.length ? d.actions.map(item).join("\n") : "- None",
    "",
    "## Last week's actions",
    "",
    list(d.last_week),
    "",
    "## Open questions",
    "",
    list(d.open_questions),
    "",
    "## Transcript fixes",
    "",
    list(d.transcript_fixes),
    "",
    "## Please check",
    "",
    list(d.please_check),
    "",
  ].join("\n");
}
