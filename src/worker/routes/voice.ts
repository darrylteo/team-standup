import { Hono } from "hono";
import { base64Bytes, base64Head, isWav, MAX_VOICE_SAMPLE_BYTES, VOICE_MODEL } from "../../shared/transcript";
import { account, body } from "../ctx";
import type { AppEnv } from "../env";

// Voice samples belong to the person, like the avatar. Only the owner can list, play or delete them (rule S8).
// Recorders get the embeddings of a project's active members from /api/p/:pid/voiceprints, never the audio.
export const voice = new Hono<AppEnv>();

const MAX_SAMPLES = 6;

voice.get("/account/voice", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, seconds, model, created_at FROM voice_samples WHERE member_id = ? ORDER BY id")
    .bind(account(c).id)
    .all();
  return c.json({ samples: results, model: VOICE_MODEL, max: MAX_SAMPLES });
});

voice.post("/account/voice", async (c) => {
  const b = await body<{ audio?: unknown; seconds?: unknown; embedding?: unknown; model?: unknown }>(c);
  if (typeof b.audio !== "string" || !b.audio || !/^[A-Za-z0-9+/]+=*$/.test(b.audio.slice(0, 64))) return c.json({ error: "No recording received" }, 400);
  if (base64Bytes(b.audio) > MAX_VOICE_SAMPLE_BYTES) return c.json({ error: "Keep a voice sample under 1 MB (about 30 seconds)" }, 413);
  if (!isWav(base64Head(b.audio))) return c.json({ error: "Voice samples must be WAV recordings" }, 415);
  const seconds = Number(b.seconds);
  if (!Number.isFinite(seconds) || seconds < 2 || seconds > 32) return c.json({ error: "A voice sample should be 2 to 30 seconds long" }, 400);
  if (b.model !== VOICE_MODEL) return c.json({ error: "This voice sample was made with an older version of the app. Reload the page and record it again." }, 400);
  // One unit-length vector per 3 s of the sample (shared/transcript.ts, enrolClips).
  const emb = b.embedding;
  const vector = (v: unknown) => Array.isArray(v) && v.length >= 64 && v.length <= 2048 && v.every((x) => typeof x === "number" && Number.isFinite(x));
  if (!Array.isArray(emb) || !emb.length || emb.length > 12 || !emb.every(vector) || new Set(emb.map((v: number[]) => v.length)).size !== 1)
    return c.json({ error: "The voice sample had no usable fingerprint" }, 400);
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM voice_samples WHERE member_id = ?").bind(account(c).id).first<number>("n");
  if ((count ?? 0) >= MAX_SAMPLES) return c.json({ error: `You already have ${MAX_SAMPLES} voice samples. Delete one first.` }, 409);
  const row = await c.env.DB.prepare("INSERT INTO voice_samples (member_id, audio, seconds, embedding, model) VALUES (?, ?, ?, ?, ?) RETURNING id, seconds, model, created_at")
    .bind(account(c).id, b.audio, Math.round(seconds * 10) / 10, JSON.stringify(emb.map((v: number[]) => v.map((x) => Math.round(x * 1e5) / 1e5))), VOICE_MODEL)
    .first();
  return c.json({ sample: row }, 201);
});

voice.get("/account/voice/:id/audio", async (c) => {
  const row = await c.env.DB.prepare("SELECT audio FROM voice_samples WHERE id = ? AND member_id = ?")
    .bind(Number(c.req.param("id")), account(c).id)
    .first<{ audio: string }>();
  if (!row) return c.json({ error: "Voice sample not found" }, 404);
  const bin = atob(row.audio);
  return new Response(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)), {
    headers: { "content-type": "audio/wav", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
  });
});

voice.delete("/account/voice/:id", async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM voice_samples WHERE id = ? AND member_id = ?").bind(Number(c.req.param("id")), account(c).id).run();
  return res.meta.changes ? c.json({ ok: true }) : c.json({ error: "Voice sample not found" }, 404);
});
