# Transcript and minutes

Status: released in 1.1.0 on 2026-11-10. Setup and costs are in docs/MAINTAINING.md, "Transcripts and minutes".

The host presses ● Record on Boarding, or says yes when Start meeting offers to record. Their laptop records the room, cuts the audio into pieces of 20 to 30 s at
quiet moments and sends each piece to Whisper on Workers AI, so the transcript builds up during the meeting. While it
records, the same browser runs a small voice model that compares every 3 s of speech with the team's enrolled voice
samples, which puts a name on each transcript line. After the meeting a person fixes any wrong or unknown names on the
Minutes tab, Claude drafts the minutes, and someone accepts them. A recording made elsewhere (a phone, Teams, a video)
can be transcribed the same way from the Minutes tab. Everything runs on Cloudflare and the Anthropic API, paid per
use with no subscription.

## Pipeline

| Step | Where | Code |
|---|---|---|
| Enrol | My profile → Your voice. About 30 s of reading aloud, cut into 3 s clips; one embedding per clip. The WAV and the embeddings go to D1 (`voice_samples`). | `src/client/components/VoiceSamples.tsx`, `src/worker/routes/voice.ts` |
| Record | AudioWorklet at 16 kHz mono, browser audio processing off. Each piece is saved to IndexedDB before anything else, so a crash or closed tab loses nothing. | `src/client/recorder/capture.ts`, `src/client/recorder/store.ts` |
| Name voices | ERes2Net (3D-Speaker, 26 MB, onnxruntime-web) in a Web Worker, fed Kaldi-style filterbank features computed in TypeScript. A window takes the person whose 3 closest clips score highest, if that is at least 0.4 and 0.05 ahead of the next person; one-window flips are smoothed out. | `src/client/recorder/voice.worker.ts`, `src/shared/fbank.ts`, `src/shared/transcript.ts` |
| Transcribe | The Worker sends the piece to `@cf/openai/whisper-large-v3-turbo` with a prompt of names and milestone titles, cuts the output into sentences from Whisper's word timings, and names each sentence by the windows it overlaps. If no voice is clear, the person presenting at the time is used and marked "guess". | `src/worker/routes/transcript.ts` |
| Review | Minutes tab: lines grouped by speaker; a picker on each turn renames it. | `src/client/pages/Minutes.tsx` |
| Minutes | Claude Opus 5.5 with structured output. The prompt holds the roster, public check-in content (private items removed, rule S4), the whiteboard, who is away (dates only), milestones with owners, the actions from the last accepted minutes, and then the transcript. The model first lists transcript fixes (misheard words and wrong speakers, each with its reason), then writes the minutes. Every decision and action carries an uncorrected quote, and code checks the quote is in the transcript (⚠ if not). People edit the Markdown and accept it. | `src/shared/minutes.ts` |
| Share | Accepted minutes download as Markdown with YAML front matter and go into the JSON backup, which the daily sync puts in OneDrive. | `/meetings/:date/minutes.md` |

Without an API key, the Minutes tab offers Copy for an LLM. It copies the same material and rules the app sends
Claude, with the long material first and the instructions last, as Anthropic's long-context guidance advises. It adds
one step: read the team's own files (the folders named in each check-in's Files line, attached files or project
knowledge) to fix names and terms, and stop to ask for them if none are visible. The model lists word fixes as
find-and-replace pairs instead of rewriting the transcript, since free rewriting is where LLM correction of speech
recognition hallucinates. The answer comes back in the app's Markdown layout and pastes into Minutes. Speaker fixes
are applied by hand with the picker on each turn.

Download transcript gives the transcript as Markdown (YAML front matter, then one bold `[time] Name:` per speaker
turn). Admin → Export this project and the daily backup both include every transcript line and all minutes.

## Where the audio is kept

Only on the recording laptop, in the browser's IndexedDB (database `standup-recorder`), as 16 kHz mono WAV: about
115 MB an hour, so a 3-hour meeting takes about 350 MB. It is kept so a failed upload can be resent and the audio
downloaded. Once every piece has reached the server, it is deleted when the minutes are accepted or 7 days after
recording, whichever comes first; the check runs when the app opens and when minutes are accepted. Pieces that never
reached the server are never deleted automatically. The Minutes tab shows the size and has Delete audio here.

IndexedDB is the browser's own storage for each site. A site writes and deletes its own data there without asking,
and it never sees the laptop's folders. The audio lives inside the browser profile and never shows up as files in
Downloads or Documents. Download audio saves a real WAV file, which the app can no longer touch. The quota is large
(Chrome and Edge allow up to 60% of the disk per site). By default the storage is "best effort" and the browser may
clear it when the disk runs low, so the recorder asks for persistent storage when it starts
(`navigator.storage.persist()`). Chrome and Edge decide silently from how much the site is used; Firefox asks. The
audio is still lost if someone clears the browser's site data or records in a private window, and Safari clears it
after 7 days without a visit. See MDN, "Storage quotas and eviction criteria".

Recording state (on, paused, off, and whose laptop) is part of the shared meeting state, so every screen shows the
light and anyone can pause; the recording laptop follows. Meeting audio never reaches the database (rule S3).

## How it was tested

The voice settings were tuned on the AMI Meeting Corpus (CC BY 4.0): meetings ES2004a and ES2004b, the same 4 speakers,
one distant table microphone. Enrolment is 10 clips of 3 s per person from one meeting; testing is 3 s windows of solo
speech from the other. Everything was checked in both directions (enrol on b, test on a, and the reverse).

### Choosing the voice model (2026-11-10)

The first version used WavLM-base-plus-sv (2021, 100 MB). Models were compared on the same AMI protocol, best of the
mean-of-3-closest-clips and single-voiceprint scoring, accuracy of the closest person over solo windows after 5-window
smoothing. Public VoxCeleb scores did not predict this: the WeSpeaker models, which beat ERes2Net on VoxCeleb, did
worst on a far-field meeting microphone.

| Model | Size | Test on ES2004a | Test on ES2004b |
|---|---|---|---|
| WavLM-base-plus-sv (old) | 100 MB | 92.1% | 93.2% |
| WeSpeaker CAM++ | 29 MB | 71.7% | not run |
| WeSpeaker ResNet34 / ResNet293 | 27 / 114 MB | 79.6% | not run |
| 3D-Speaker CAM++ (VoxCeleb) | 30 MB | 78.8% | not run |
| NeMo TitaNet-small | 40 MB | 95.0% | 99.5% |
| **3D-Speaker ERes2Net (VoxCeleb), now used** | 26 MB | **98.8%** | **98.8%** |

ERes2Net clears the 5-point bar set for replacing WavLM in both directions (+6.7 and +5.6; +12 and +9.5 before
smoothing). TitaNet-small scored as high on b→a but is 40 MB and would need its own feature code; ERes2Net was within
a point of it and its Kaldi features were already ported. Its scores also separate people far better: the right person scores about 0.6 and a
wrong one about 0.3, where WavLM put everyone near 0.9.

| Test | Result |
|---|---|
| Features in TypeScript against kaldi-native-fbank | Within 5e-5 on every value (`tests/unit/fbank.test.ts`). The details matter: cutting frames without Kaldi's centring and edge reflection (snip_edges on) drops the embedding match with sherpa-onnx to a mean cosine of 0.96, worst 0.87, so the test covers the first and last frames. |
| Browser worker against sherpa-onnx on one clip | Embeddings equal to about 1e-6. |
| Threshold sweep with the app's own `matchVoice` and smoothing, both directions | At 0.4 with a 0.05 margin: 91% (b→a) and 98% (a→b) of solo windows get a name, 100% and 99.8% of those are right. Someone who never enrolled is named by mistake in 0% and 1.2% of windows. With WavLM this was about 65%, so an unenrolled speaker is now almost always left unnamed instead of being given a colleague's name. The threshold was chosen on these same two runs, so these figures are a little optimistic. |
| Window hop (WavLM) | A 3 s hop matched a 1.5 s hop (95% against 96%) for half the work. Not re-measured. |
| Speed in the browser (16-core laptop, Chrome, 8 threads, model cached) | 0.25 s per window, about 2.5 s of work per 30 s piece. The model loads in 1.2 s from cache, 5.5 s on the first download. WavLM was 0.86 s per window. WebGPU is not used. |
| End to end in the app: 4 people enrol through a fake microphone, then 8 minutes of ES2004a is transcribed as a file | Finished in 91 s (WavLM: 192 s). 67 lines; 79% of speech time named, 95.3% of named lines right by speech time (WavLM: 71% and 84%). Whisper's text was close to the audio; it twice wrote prompt words ("Harbour Lab") into the text, and short lines that only echo the prompt are now dropped. |
| Live recording on the Board through a fake microphone, a second phone-sized screen pausing and resuming (WavLM version) | The light showed on both screens within one poll, pause stopped the clock on the recording laptop, resume continued it, and the lines were named from voice samples. Not repeated with the new model. |
| Workers AI Whisper | A 30 s piece takes about 5 s. |

The end-to-end naming (95%) is a little lower than the offline result (99%+). The enrolment went through Chrome's fake
microphone while the test meeting was a decoded file, and the two paths differ; on real meetings both go through the
same microphone, which should help, but this has not been measured.

## In the public demo

The demo has no server, so nothing in it may cost money per visitor. Recording works as above, and the audio stays in
the visitor's browser (IndexedDB). In place of Whisper, `src/demo/speech.ts` runs the browser's own speech recognition
(the Web Speech API) while the recorder records, and `src/demo/boot.ts` gives the in-page Worker an `AI` binding that
answers each piece with the phrases heard during it. The transcript route, the local audio store and the presenter
fallback for names are the production code. Three things are switched off by `VITE_DEMO`: the voice model (enrolment is
hidden, so lines carry the presenter's name), transcribing a file (speech recognition only hears the microphone), and
one-click minutes (there is no API key; Copy for an LLM still works). Chrome and Edge send the audio to Google for
recognition and Safari to Apple; Firefox has none, so it keeps the audio and writes no lines. Last week's meeting
carries a sample transcript and minutes from `scripts/demo-data.mjs`.

## Known limits

- Nine people at one table is harder than AMI's four. Expect a share of unknown lines and some wrong names to fix by hand.
- The voice model needs a recent laptop with Chrome or Edge. Safari gets no cross-origin isolation, so it runs on one thread and may fall behind; pieces then queue and finish after the meeting.
- The free Workers AI allowance covers about 3.5 hours of audio a day across all projects.
- Very long files (over about 3 hours) may not fit in the browser's memory when transcribed from the Minutes tab.
- Minutes drafting is untested with a real API key (none was set during the build).
- Voice samples made with the previous model (WavLM) are not used; My profile asks people to record again. They are not converted automatically, though the WAVs are still in D1 and could be re-embedded.
- The voice model was trained on English interview speech (VoxCeleb) and checked on AMI's English meetings. Other languages and accents are untested.

## Not yet verified

| Item | How to check |
|---|---|
| Accuracy on a real Harbour Lab meeting (accents, nine voices, the room's acoustics). The AMI results are one group of four people, and the threshold was tuned on the same data | Record one meeting with everyone enrolled in the room, then count wrong and unknown lines. If many are unknown, lower `VOICE_THRESHOLD`; if colleagues are mixed up, raise it. |
| Live recording on the Board with the new voice model (only the file path was run end to end) | Record a few minutes on the Board with two screens open and check the lines are named. |
| Minutes quality and cost per meeting | Add `ANTHROPIC_API_KEY` and draft minutes for a recorded meeting. |
| The Worker's 10 ms CPU limit on the free plan for the transcribe route | Record a test meeting on the live site; failed pieces show as "kept on this laptop". |
| Recording on a real laptop for 1 to 3 hours (sleep, thermal throttling, memory) | The first real meeting. Keep the laptop plugged in and the Board tab in front. |
