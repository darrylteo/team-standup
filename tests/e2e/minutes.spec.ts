import { expect, test, type Page } from "@playwright/test";
import { addDays, upcomingMeeting } from "../../src/shared/dates";

// Transcript and minutes, against the demo transcript for the last demo meeting (scripts/demo-data.mjs).
// Recording from a microphone and transcribing need Workers AI and the voice model, so they are checked by hand
// (docs/TRANSCRIPTION.md, "How it was tested"); these tests click every other action that changes data.
const NEXT = upcomingMeeting(4); // the demo's dates follow the day it was seeded
const LAST = addDays(NEXT, -7);
const as = (page: Page, email: string) => page.addInitScript((e) => localStorage.setItem("standup.devUser", e), email);
const hdr = (email: string) => ({ headers: { "x-dev-user": email } });

const errors: string[] = [];
test.beforeEach(async ({ page }) => {
  errors.length = 0;
  // The URL says which request failed, e.g. "net::ERR_CONNECTION_REFUSED (http://localhost:5174/api/...)".
  page.on("console", (m) => m.type() === "error" && errors.push(`${m.text()} (${m.location().url})`));
  page.on("pageerror", (e) => errors.push(e.message));
});
test.afterEach(async ({ page }, info) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "page must not scroll sideways").toBeLessThanOrEqual(0);
  expect(errors, "console errors").toEqual([]);
  await page.screenshot({ path: `test-results/shots/${info.project.name}-${info.title.replace(/\W+/g, "-")}.png`, fullPage: true });
});

test("a teammate names an unknown speaker in the transcript", async ({ page, request }) => {
  await as(page, "priya.nair@example.edu");
  await page.goto(`/minutes?date=${LAST}`);
  const picker = page.getByRole("combobox", { name: "Speaker at 0:34" });
  await picker.selectOption({ label: "Leo" });
  await expect(picker).toHaveValue(/\d+/);
  const tx = await (await request.get(`/api/p/1/meetings/${LAST}/transcript`, hdr("priya.nair@example.edu"))).json();
  const line = tx.segments.find((s: { start_ms: number }) => s.start_ms === 34_000);
  expect(line.speaker_source).toBe("person");
  // Put it back so the test can run again.
  await request.patch(`/api/p/1/meetings/${LAST}/transcript/speakers`, { data: { ids: [line.id], speaker_id: null }, ...hdr("priya.nair@example.edu") });
});

test("a professor edits and accepts the minutes, then downloads them", async ({ page, request }) => {
  await as(page, "elena.rossi@example.edu");
  await page.goto(`/minutes?date=${LAST}`);
  const box = page.getByRole("textbox", { name: "Minutes (Markdown)" });
  await expect(box).toContainText("# Minutes");
  await box.fill(`${await box.inputValue()}\n- Elena: book the Partner call.\n`);
  await page.getByRole("button", { name: "Accept minutes ✓" }).click();
  await expect(page.getByText("Minutes accepted ✓")).toBeVisible();
  await expect(page.getByText("by Elena")).toBeVisible();
  const md = await (await request.get(`/api/p/1/meetings/${LAST}/minutes.md`, hdr("leo.martin@example.edu"))).text();
  expect(md).toContain("Elena: book the Partner call.");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download minutes (.md)" }).click();
  expect((await download).suggestedFilename()).toBe(`minutes-${LAST}.md`);
});

test("anyone pauses and resumes the recording light; the recorder's owner or an admin clears it", async ({ page, request }) => {
  const date = addDays(NEXT, 7);
  // Leo's laptop is recording (set through the API, as his browser would).
  await request.post(`/api/p/1/meetings/${date}/actions`, { data: { type: "recording", state: "on" }, ...hdr("leo.martin@example.edu") });
  await as(page, "alex.tan@example.edu");
  await page.goto(`/?date=${date}`);
  await expect(page.getByRole("status").getByText("on Leo's laptop")).toBeVisible();
  await page.getByRole("button", { name: "❚❚ Pause" }).click();
  await expect(page.getByText("Recording paused")).toBeVisible();
  await page.getByRole("button", { name: "▶ Resume" }).click();
  await expect(page.getByText("Recording", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "clear" }).click();
  await expect(page.getByRole("button", { name: "● Record" })).toBeVisible();
  const state = await (await request.get(`/api/p/1/meetings/${date}/state`, hdr("alex.tan@example.edu"))).json();
  expect(state.state).toMatchObject({ recording: "off", recording_by: null });
});

test("an admin deletes a meeting's transcript; others can't", async ({ page, request }) => {
  const date = addDays(LAST, -7);
  // A one-line transcript to delete, written as minutes would be (no Workers AI needed).
  await request.put(`/api/p/1/meetings/${date}/minutes`, { data: { markdown: "# Minutes\n\n- test" }, ...hdr("alex.tan@example.edu") });
  expect((await request.delete(`/api/p/1/meetings/${date}/transcript`, hdr("priya.nair@example.edu"))).status()).toBe(403);
  await as(page, "alex.tan@example.edu");
  await page.goto(`/minutes?date=${LAST}`);
  await expect(page.getByRole("button", { name: "Delete transcript" })).toBeVisible();
  await page.goto(`/minutes?date=${date}`);
  await expect(page.getByRole("textbox", { name: "Minutes (Markdown)" })).toHaveValue(/test/);
  const res = await request.delete(`/api/p/1/meetings/${date}/transcript`, hdr("alex.tan@example.edu"));
  expect(res.status()).toBe(200);
  await page.reload();
  await expect(page.getByText("Not drafted")).toBeVisible();
});

test("without an API key, the transcript exports as Markdown and as a prompt to paste into an LLM", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await as(page, "ravi.kumar@example.edu");
  await page.goto(`/minutes?date=${LAST}`);
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download transcript (.md)" }).click();
  expect((await file).suggestedFilename()).toBe(`transcript-${LAST}.md`);
  await page.getByRole("button", { name: "Copy for an LLM" }).first().click();
  await expect(page.getByText(/Copied\. Paste it into Claude or ChatGPT/)).toBeVisible();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt).toContain("<instructions>");
  expect(prompt).toContain("[0:07] Priya: This week I compared");
});
