# Team Standup

Multi-project weekly-update and meeting app; project 1 is Harbour Lab (7 researchers, 2 professors). Spec: [docs/SPEC.md](docs/SPEC.md). Transcript and minutes: [docs/TRANSCRIPTION.md](docs/TRANSCRIPTION.md). Releases: [docs/MAINTAINING.md](docs/MAINTAINING.md). Alex's rules: `.claude/skills/house-rules`.

## Stack
Cloudflare Worker (Hono, `src/worker`), D1 (`migrations/`), Workers AI, React/Vite (`src/client`). `src/shared` stays pure and unit-tested.

## Commands
- `npm run dev`: localhost as `.dev.vars` `DEV_USER`; header `x-dev-user` switches persona.
- `npm run db:reset:local`: local database with demo data.
- `npm run check` (typecheck + Vitest), `npm run e2e` (Playwright), `npm run deploy` (Alex runs account steps).

## Rules
[hook] `.claude/hooks/guard.mjs`, [script] tests, [judgment] review.
- C1 [hook] CLAUDE.md ≤350 words.
- C2 [hook] Committed migrations are immutable; add a numbered file.
- C3 [hook] Client colours only from `src/client/styles/tokens.css`, light and dark.
- C4 [hook] No scratch files in the project; use the scratchpad.
- C5 [script] `npm run check` passes before every commit; report every failure.
- S1 [hook] `DEV_USER` and API keys never appear in `wrangler.jsonc`; keys are Worker secrets.
- S2 [judgment] Write routes take ownership from `me(c)`, never the body.
- S3 [script] Uploads: avatar (≤1 MB), one figure per person per meeting, voice samples (WAV ≤1 MB); magic-byte checked. Meeting audio is never stored server-side.
- S4 [script] Private "needs input" items reach only the two people involved and never an LLM prompt.
- S5 [script] Admin routes check `is_admin`; badges are pilot-only.
- S6 [script] Project data lives under `/api/p/:pid`, for that project's active members only.
- S7 [script] `TRIAL_SWITCHER` only on `*-trial` databases.
- S8 [script] Only the owner hears or deletes their voice samples; recorders get voiceprints of active members only.
- M1 [script] User-visible changes add an "Unreleased" line in CHANGELOG.md.
- F1 [script] Badges are light-hearted skills, never rankings; minutes never report talk time.
- F2 [judgment] Nothing invites people to leave early.
- F3 [judgment] Timer, sound and recording stay gentle and optional; anyone can pause recording.
- U1 [judgment] Check UI in the built-in browser at 375px and 1440px; no console errors.
- U2 [hook] No native `confirm`/`prompt`/`alert`; use `useAsk()` (`src/client/ask.tsx`).
