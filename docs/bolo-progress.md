# Bolo — detection work progress

Plan: `C:\Users\ahmad\Documents\claude-code-prompt-6.md` (phases 1–7). Test scripts: `C:\Users\ahmad\Documents\bolo-test-scripts.md` (structured copy in `src/lib/debug/testScripts.ts`). Branch `improve-review`. The user pushes; never push, never add Claude attribution. This file is updated at every phase stop so a fresh session can resume after /clear.

## Status
- **Phase 1: done** (2026-12-13). The Closer recording (e) is deferred by the user.
- **Phase 2: done** (2026-12-13). Waiting for the user's go-ahead for Phase 3.
- **Phase 4: done** (2026-12-15), Script Mode alignment. **Phase 5: done** (2026-12-15), the live transcript line and the Free Practice / Script Mode layouts. Details below. Waiting for the user's re-recordings (no VPN) and one Script Mode reading.
- **Phase 7: done** (2026-12-15): rules tuned by leave-one-out, Script Mode cursor fixed. Signed-in E2E still blocked (see Phase 7).
- **Phase 6: done except the signed-in E2E run** (2026-12-15): T5–T10 in the regression set, review answers save, verbatim pass runs with status, E2E test. Waiting for `E2E_EMAIL` / `E2E_PASSWORD` in `.env.local` and a Rainy Day re-recording.
- **Phase 3: in progress** (2026-12-13). Step 1 tooling done, the user is labelling; step 2 research written (`docs/detection-research.md`); Options 2/3 on hold (user, 2026-12-13): verbatim bake-off first (below). Waiting for the user's keys and "yes" to run it.

## Tools (Phase 1)
- **Recorder** (`src/lib/debug/recorder.ts`): dev server + `?debug=1` only. Per session it writes `recordings/<id>/` (gitignored; loopback-only endpoint in `vite/recordingsPlugin.ts`):
  - `audio.wav`: raw mic PCM from the first worklet chunk, before any provider gating.
  - `events.jsonl`: socket lifecycle, every provider message (`m`), sample ranges each provider received, clock pin, DSP/token/tag diffs, the review payload, a DOM snapshot of the rendered transcript.
  - `meta.json`: mode, topic/passage, `firstSentSample` and `sentRanges` per provider.
  - Wired into Free Practice, Script Mode and Closer.
- **Replay** (`src/lib/debug/replay.ts`, `node scripts/replayRecording.mjs <id> [--run name]`): the WAV plays as the mic and the saved provider messages are replayed through fake sockets on the recorded timeline. No provider calls. If the app's first-sent sample changes, provider timestamps are rebased. Output goes to `recordings/<id>/replays/<run>/`. Live re-send mode (`&providers=live`) costs credit: ask the user first. Closer replay is not supported.
- **Labelling page** `/debug/label?debug=1` (dev only, localhost): waveform, region playback (Space), rows for true words / labels / Deepgram / Speechmatics / app transcript / app DSP, event marking (type, region, word or gap, sure/unsure). Saves `labels.json` next to the recording. App rows can come from a replay run.
- **Before → after table** `node scripts/compareRuns.mjs <before-run> <after-run>` (T1–T5 by default). **Regression** `npm run test:recordings` (Phase 2).
- **Checker** `npm run -s check:rec -- [<id>|latest] [--script Tn] [--run <replay>]`: provider start times, placement error per provider, a health line (token time, socket ready, share of audio sent, Deepgram final lag), INVALID when the network spoilt the session (provider never got audio, missed >25 %, lag >4 s, or a 1011 timeout), label pre-fill from the script, verdict (hits on the right word/gap, misses, false alarms, markers per moment).
- Shared audio-time model: `src/lib/debug/recordingModel.ts`. Evaluation: `src/lib/debug/evaluate.ts`.

## Recordings (all in `recordings/`, gitignored)

| Recording | Test | Valid? | Result (before Phase 2) |
|---|---|---|---|
| `2026-12-10T17-49-30-free` | early attempt | not used | — |
| `2026-12-10T17-50-16-free` | (a) 60 s natural speech | valid | 75/120 tokens tagged disfluent (56 revision, 4 block), block chip on mic-start silence, several chips per pause |
| `2026-12-13T08-47-29-free` | T1 | **valid** | FAIL: 27 false revision, 2 false block |
| `2026-12-13T11-10-41-free` | (T2, but contains the T1 passage) | INVALID: VPN, lag up to 22 s | — |
| `2026-12-13T11-11-41-free` | T3 | INVALID: VPN, sockets never opened | — |
| `2026-12-13T11-12-10-free` | (T4, but contains T1's end) | INVALID: VPN, first 28 s missed | — |
| `2026-12-13T11-13-10-free` | T5 | INVALID: VPN, sockets never opened | — |
| `2026-12-13T15-14-12-free` | T1 again | INVALID: upload stall, lag up to 10.8 s | 28 false revision, 1 false word repetition (usable for replay) |
| `2026-12-13T15-26-06-free` | T2 | **valid** | FAIL: 18 false revision, 7 pause chips (one "severe") on planned pauses |
| `2026-12-13T15-27-38-free` | T3 | **valid** | FAIL: 3/3 fillers found; 5 false revision, 1 false block, fillers drawn twice |
| `2026-12-13T15-28-29-free` | T4 | **valid** | FAIL: 3/3 repetitions on the right words; 5 false revision, 1 false block, 2 extra repetition markers |
| `2026-12-13T15-33-30-free` | T5 | **valid** | FAIL: 0/4 sound repetitions (Deepgram heard 3 words; Speechmatics kept "per per per Paris", Bolo ignored it) |
| `2026-12-13T15-34-23-free` | T6 | INVALID: Deepgram 1011 at 20.5 s | — |
| `2026-12-13T15-34-59-free` | T6 | INVALID: first 16 s missed, Deepgram 1011 | — |
| `2026-12-13T15-36-07-free` | T7 | INVALID: Deepgram 1011 at 36.1 s | — |
| `2026-12-13T15-36-59-free` | T7 | INVALID: Deepgram 1011 at 15.6 s | — |
| `2026-12-13T15-39-15-free` | — | INVALID: token fetch never reached Supabase | discard |

Totals over valid T1–T5: 6/10 expected events found, 64 false alarms, 56 of them (88 %) false "revision".

The user stammered naturally in many of these sessions (beyond the scripted events). Those real stammers are not labelled yet: see Phase 3, priority 0.

**Still to record** (stable network, VPN off, after Phase 2): T6, T7, T8, T9, T10, one Script Mode reading (hypothesis 7), and the Closer call (e).

### Network and the Deepgram error (2026-12-13)
- Morning: ProtonVPN on. TCP connect to Supabase/Deepgram/Speechmatics 0.7–1.1 s; token fetch 3–21 s; sockets opened late or never.
- Afternoon (VPN off): the Wi-Fi upload stalled repeatedly. Deepgram closed with **1011 NET-0001** ("did not receive audio data … within the timeout window") while the app was still calling send: the bytes were stuck in the browser's upload buffer. Finally the token request couldn't reach Supabase at all.
- Not quota: `provider_token_grants` showed Deepgram 15/30 and Speechmatics 15/30 for the day; every token POST returned 200 (edge logs). Not credit: the sockets opened and returned results first.
- The token edge function itself takes 1.2–3.4 s server-side (edge logs `execution_time_ms`).

## Phase 1 root causes (ranked by impact, with evidence)

1. **False "revision" from interim text changes**: rule E in `src/lib/deepgramDisfluency.ts` tags any word whose interim text changed as a revision. 56 of 64 false alarms (88 %) in valid T1–T5; 27–28 on a fluent 30 s T1 reading; 56 in recording (a). Layer: text detection. (Hypothesis 3: confirmed.)
2. **Stutters erased by word-level ASR**: T5 0/4. Deepgram heard 3 words of T5; "brother", "cat" and "Sunday" are missing in both providers. Speechmatics keeps some part-words ("per per per Paris", "May May May") that Bolo ignores. Whole-word repetitions survive (T4 3/3). Layer: provider + text detection. (Hypothesis 6: confirmed.)
3. **Silence treated as a block, and blocks put on words**: rule F checks `isSpeaking()` when the final arrives (while the user is already talking again). The DSP fires on mic-start silence and sentence pauses. Blocks land on the next word ("And", "Per", "was", "we"), not in the gap. Layers: text detection, DSP, fusion. (Hypothesis 4: confirmed. Hypothesis 5: partly; only 1 DSP false alarm in valid T2–T5, most false blocks come from rule F and word tags.)
4. **Several markers for one moment**: up to 4 per moment (tag + token filler, 3× word_repetition for one repetition, DSP + tag + token block). Ordinary pauses coloured hesitation/awkward/severe. Layer: fusion/render.
5. **Start audio lost; fragile on a weak network**: first audio sent at 1.5–7.4 s (both `sendAudio` drop audio until the socket is OPEN; the token function alone takes 1.2–3.4 s). No buffering, no reconnect after 1011, no connection warning. Speechmatics audio sent as float32 (twice the upload needed). Layer: audio sent. (Hypothesis 1: confirmed.)
6. **Speechmatics clock offset**: Speechmatics words drawn 216–472 ms early in every recording (the pin is taken at socket open, before Speechmatics' first audio); Deepgram within 16–65 ms. `sessionClock.now()` also mixes PCM-chunk and frame anchors (sawtooth). Layer: alignment. (Hypothesis 2: partly confirmed, Speechmatics only.)
7. **Late finals lost at Stop**: no EndOfStream/CloseStream is sent; Free Practice doesn't disconnect Deepgram on Stop (only on unmount); the review is built immediately. In 3 of 6 valid recordings the last words never became final ("I said three times right now, and it didn't", "the", "mat"). (Hypothesis 8: confirmed.)
8. **Script matcher**: `LOOKAHEAD 3` in `useScriptMatcher.ts` marks the words in between as skipped; `scriptCorrelation.ts` transfers labels by best temporal overlap. Confirmed in code; no Script Mode recording yet. (Hypothesis 7.)

Minor: Stop cleanup runs several times (up to 9 `mic.stop` per session).

## Phase 2 — pipeline foundations (done 2026-12-13)

Scope = the plan's Phase 2 + the user's additions (rules E/F off; Speechmatics PCM16; buffer from mic start and during reconnects; auto-reconnect; a visible "slow / reconnecting" status; end-of-stream on Stop and wait for finals with a timeout; prove each fix by replay with no provider calls).

### What changed (commits on `improve-review`)
- `6c693b4` **Rules E and F off** (`deepgramDisfluency.ts` options `revisionRule`, `gapBlockRule`, both default false; `tests/deepgramRules.test.ts`).
- `a40336f` **Transport module** `src/lib/providerStream.ts`:
  - `AudioBacklog` keeps audio from the first captured sample (20 s of sent audio for resends, up to 120 s unsent) and flushes it when a socket is ready.
  - PCM16 conversion.
  - Link health (`live / slow / reconnecting / lost / finishing`, lag in seconds), backoff 0.5/1/2/4 s, max 4 attempts, resume point after a drop (end of the last final word).
- `63e648f` **Replay harness**: exact sent ranges per message; per-stream offsets (`ws.<p>.stream {sample}` log lines; streams after a reconnect map correctly); fake sockets answer EndOfStream/CloseStream; `check:rec` measures placement on the live tokens.
- `8e74643` **One audio clock + resilient sockets**:
  - Session t = 0 is the first captured sample (`useAudioCapture` pins on the first worklet chunk; chunk-end anchors remove the sawtooth).
  - Each chunk carries its sample position. Words are placed at `streamStartSample / rate + provider time`.
  - Both hooks (`useSpeechmaticsWS`, `useDeepgramWS`): buffer before the socket is ready, Speechmatics `pcm_s16le`, reconnect on drop/1011/15 s stall (resume at the last final word, overlapping finals dropped), `finish()` sends EndOfStream / CloseStream and waits.
- `b4fa5bd` **Stop waits for the last finals** (Free Practice, Script Mode):
  - `lib/finishLanes.ts`: 4 s + up to 8 s when the upload is behind.
  - Status line in words: "Connection is slow — transcription is about N s behind", "Connection dropped — reconnecting… your speech is kept", "Finishing — waiting for your last words…". Design snapshots: no new colour.
- (Phase 2 final commit) **One moment = one event** `src/lib/sessionMoments.ts`:
  - Every lane's report is merged per word or per gap, with a stable id (`<category>:w<wordStartMs>` / `<category>:g<prevWordStartMs|^>`).
  - Blocks are gaps: never a word tag; on a word only if ≥ 50 % inside it; the DSP block no longer turns the Deepgram token into a "block" word.
  - Repetition runs ("we we we we") are one moment.
  - A filler heard by both providers on neighbouring words is one moment.
  - In the payload as `moments` (Free, Script, Closer). The live view logs `tap.moments`; `check:rec` reports how many live ids survived into the review.
- **Regression tests from the recordings**: `npm run test:recordings` (needs `npm run dev`; replays, no provider calls). Baseline in `recordings/regression.json` (gitignored). The current baseline is ONE replay taken just before the last merge fix (T1 0, T2 2, T3 4, T4 1, T5 1 false alarms), so it is lenient; the worst-of-3 refresh (`--update --repeat 3`) was stopped by low memory and should be rerun when the laptop has memory to spare. FAILS when a recording finds fewer expected events, places fewer on the right word/gap, has more false alarms than baseline + 1, loses start audio, or a live moment id changes. `--update --repeat 3` stores a new baseline after an intended improvement.

### "Deduplicate partial revisions" — how it is covered
- Interim text no longer produces events (rule E off).
- Deepgram finals are deduped by (start, end, word).
- After a reconnect, finals that start before the last final word ended are dropped (both providers).
- The same moment reported by several lanes (DSP + tag + token, Speechmatics + Deepgram) is one moment with one id.

### Before → after (replay, no provider calls; `node scripts/compareRuns.mjs p2-before p2-final`)
| Test | False alarms | Expected events found (right word/gap) | Start audio lost (s) | Speechmatics offset (ms) | Deepgram offset (ms) | Max markers on one moment |
|---|---|---|---|---|---|---|
| T1 | 28 (revision×27, block×1) → 0 | 0/0 → 0/0 | 6.14 → 0.00 | −248 → 0 | 8 → 0 | 2 → 1 |
| T2 | 21 (revision×18, block×3) → 1 (block×1) | 0/0 → 0/0 | 7.42 → 0.00 | −1000 → 0 | 24 → 0 | 3 → 2 |
| T3 | 10 (block×3, interjection×2, revision×5) → 0 | 3/3 (2 right) → 3/3 (3 right) | 2.56 → 0.00 | 24 → 0 | 25 → 0 | 4 → 2 |
| T4 | 7 (revision×5, word_repetition×2) → 0 | 3/3 (3) → 3/3 (3) | 3.58 → 0.00 | 24 → 0 | 24 → 0 | 4 → 2 |
| T5 | 4 (block×3, revision×1) → 1 (block×1) | 0/4 → 0/4 | 6.14 → 0.00 | −232 → 0 | 24 → 0 | 3 → 2 |
| **Total** | **70 → 2** | **5/10 → 6/10 on the right word/gap** | | | | |

Intermediate runs (same table, after each step): rules E/F off (`p2-rules`) 70 → 16; + transport (`p2-transport`) 70 → 15; + moments (`p2-final`) 70 → 2. T1, T3, T4 now PASS their labels. Replays of the same recording vary by a few DSP blocks (another replay of the same code gave T2 2, T3 4, T4 1; see below).

Recording (a) (no labels): first audio sent at 1.79 s (Speechmatics) and 2.56 s (Deepgram) → 0.00 s; Speechmatics placement −256 ms → 0 ms; 105 markers (56 revision) → 22 moments (8 fillers, 7 pauses, 3 prolongations, 3 blocks, 1 word repetition); all 22 live moment ids survived into the review.

Moment ids: in every replay all live moments kept their id in the review (T1 6/6, T2 5/5, T3 9/9, T4 9/9, T5 4/4, (a) 22/22).

### Known limits / open questions (for Phase 3)
- **Replay variance**: the DSP lane samples the analyser on timers, so DSP blocks vary between replays of the same recording (0–3 per test). The regression bar allows +1 over the baseline.
- **Remaining false alarms are all DSP blocks** in silence or on a word (T2 14.4–16.4 s and "somewhere", T5 ~7–8.6 s, T3/T4 sometimes). That is Phase 3 ("silence alone is never a block").
- **T5 still 0/4**: the word-level ASR erases the sound repetitions (Phase 3, phoneme-level evaluation).
- **The providers disagree on word timing by 0.3–0.7 s** on the same words (e.g. T4 "we" ×6, T3 "um"), already in the original recordings, so it is not our clock. The reconciler then shows the same filler twice ("Um … um"); the moments layer merges it into one moment, but the transcript still shows both words.
- **The review still draws markers from the separate lanes** (word tags, token underlines, feed events, pause chips). It now draws blocks between words, but rendering ONE marker per moment from `payload.moments` is Phase 3 ("one moment = one event = one marker").
- **Reconnect and slow-network paths are unit-tested and replay-tested** (quiet second sockets, end-of-stream), **not yet on a real dropping network**. The next live sessions will show the status line if the Wi-Fi stalls.
- Recording sessions still need a stable network; the checker marks spoilt ones INVALID.

## Phase 3 — detection

### Priority 0 (TOP, decided by the user 2026-12-13): label the user's real stammers first
The user stammered a lot naturally during these recordings, and Bolo caught none of it. After Phase 2:
1. Scan all recordings and pre-mark candidate spots in `labels.json` (as unconfirmed candidates):
   - voice energy with no transcribed word;
   - Speechmatics part-words and repeated fragments (e.g. "per per per");
   - unusually long words (duration far above the word's expected length);
   - long voiced onsets.
2. The user confirms or corrects them on the labelling page.
3. Those real labels become **the main test set**. The detector is judged first on whether it catches the user's real stammers **on the right word**, with few false alarms on fluent speech. The scripted T1–T10 are secondary.

### Priority 0 — tooling (done 2026-12-13, `d826c29` + follow-up)
- `npm run -s find:candidates [-- <id>…] [--dry] [--reseed]` pre-marks candidates in each `labels.json` (status `candidate`, `why`, `score`). Signals: provider part-words/fragments/repetition runs, restarted phrases, voice with no word, several bursts, held sounds, long words, long voiced onsets; audio-only spots where no provider heard. Re-scans keep every decision; spots overlapping existing labels aren't offered.
- Labelling page review mode: `/debug/label?debug=1&rec=<id>` opens a recording; each candidate is zoomed, selected and played; Y yes / U unsure / N no / R replay / 1–7 type / ←→; every answer saves; the scanner's type is kept as `suggested`.
- Only confirmed events are ground truth (`confirmedEvents`); `origin` script vs natural (`eventOrigin`); `check:rec` prints natural stammers separately and its `--script` pre-fill no longer overwrites a file with the user's work.
- `--reseed` was used on `11-10-41` and `11-12-10` (their T2/T4 pre-fills described the wrong passage; no user edits). Backups of every labels.json before the scan: `%TEMP%\claude-labels-backup`.
- First scan: 57 candidates over 14 recordings. `npm run -s measure:candidates` gives precision per signal, type kept, and scanner recall (hand-added stammers = misses).
- Regression (`test:recordings`) uses a fixed list of 5 ids and only confirmed events. Confirmed natural stammers there will show up as misses until the detector improves; refresh the baseline after the detector work.

### Change of plan (user, 2026-12-13): verbatim bake-off before any GPU/phoneme work
- Options 2/3 of `docs/detection-research.md` are on hold. Bolo is treated as **commercial**: no non-commercial models or data.
- Speechmatics part-words are now evidence (`1dbcd5e`): `src/lib/verbatimEvents.ts` (shared rules) + a `verbatim` lane in `sessionMoments`. Replay of T5: a sound repetition on "Paris" (9.13–9.89 s) where Phase 2 found nothing. The review UI still draws from the old lanes, not from `moments` (open item).
- T5 (`15-33-30`) script label times were guessed (Deepgram heard 3 words): "paris" is labelled 8.43–8.78 s, the audio has it at ~9.1–9.9 s. Re-time those 4 events (from the verbatim words once available) with the user's OK.
- Bake-off: `node scripts/verbatimBakeoff.mjs` (estimate, no calls) / `--check` / `--run [--only …]`. Keys in `.env.local`: `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY`, `GEMINI_API_KEY` (+ optional `GEMINI_MODEL`). 17 recordings, 11.97 min, about $0.27 before free credits (AssemblyAI ~$0.04, ElevenLabs ~$0.04, Gemini ~$0.19). Output `recordings/<id>/verbatim/` (gitignored); AssemblyAI transcripts deleted after download.
- Scoring: `npm run -s score:verbatim`: per source and type, natural vs script (script events only on the 5 regression recordings), right word/gap, false alarms (unanswered candidates left out) incl. T1/T2, timing.
- Baseline before the bake-off (0 natural labels confirmed yet): script events — Speechmatics sound rep 1/4, word rep 2/3, fillers 1/3; Deepgram sound rep 0/4, word rep 3/3, fillers 3/3; 1 false alarm each.

### Verbatim pass and one marker per moment (user, 2026-12-14)
- Edge function `verbatim-transcript` (`9a1e3bf`, NOT deployed yet). Same guard as the token functions (origin, signed-in, quota 20/day, refund on failure).
  - Sends the session WAV (≤ 10 min, 16 kHz mono) to ElevenLabs Scribe v2: verbatim, word times, English. It asks for `enable_logging=false` first and retries with logging on if the account refuses; then it deletes the transcript (DELETE /v1/speech-to-text/transcripts/{id}).
  - Fallback: AssemblyAI STT-3.7 (disfluencies, English). A result with non-Latin script is rejected, and the transcript is deleted.
  - Migration `20261214120000_verbatim_transcript_grants.sql` adds the provider to the quota check (live constraint name checked read-only).
  - Secrets: `ELEVENLABS_API_KEY`, `ASSEMBLYAI_API_KEY`.
- ElevenLabs data terms (read 2026-12-14):
  - no default retention period is stated for STT;
  - non-enterprise data may be used for training unless the account owner switches off "Improve the models for everyone" (profile → Terms and privacy → Data use);
  - zero retention is enterprise only;
  - deleting a transcript removes it from the database, but logs may keep data and backups last up to 30 days;
  - data is stored in the US.
- Answer key: `check:rec` and `test:recordings` read `autolabels.json` (`e0d9c0f`). Unsure spots count neither way; a repetition run is the key's span. Regression baseline reset: T1 0/1, T2 0/0, T3 3/4, T4 3/3, T5 1/4.
- Review (`ff684af`):
  - after Stop it asks "Your recording is sent to ElevenLabs to find stammers." (button plus an "always" option), and the verbatim-pass words become the transcript;
  - `MomentTranscript` draws one marker per moment: on the word, or in the gap for blocks and pauses;
  - likely is a solid line; possible is a dashed line plus the word "possible";
  - confirmed shows a check; dismissed isn't drawn;
  - "What Bolo noticed" lists one item per moment.
  - Possible means: one weak lane alone (the verbatim pass or sound analysis), a live-only text event the verbatim pass didn't hear, or a block from one live lane.
- **Live 2026-12-14/15:**
  - migration `verbatim_transcript_grants` applied;
  - `verbatim-transcript` v1 deployed (verify_jwt true);
  - checks passed: no auth 401, anon key 401, foreign origin 403 with no CORS headers, allowed-origin preflight 204 with CORS, GET 405, refund on failure (no grant left).
  - The real signed-in run reached the function, but the function reported both API keys missing (the project's Edge Function secrets don't list them), so nothing was sent to a provider. To do: the user adds the secrets, then repeat the one real run and read `zeroRetention` / `storedCopy` from the response or the log line.
- Renamed "closer listen" → "verbatim pass" (code, storage keys, lane `verbatimPass`, debug `?verbatim=`, UI text) so it isn't confused with Closer mode.
- test:recordings now scores the after-Stop review: live lanes + the saved ElevenLabs words as the verbatim pass (`check:rec --verbatim elevenlabs`; `--live-only` for the old view). The review screen and the checks share `momentsFromPayload`.
  - Baseline from fresh replays: T1 1/1 FA0, T2 0/0 FA1, T3 4/4 FA6, T4 3/3 FA2, T5 4/4 FA2.
  - Every false alarm is drawn as "possible" (mostly single-lane DSP blocks).
- **Acoustic rules after Stop** (2026-12-15, `lib/passAcoustics.ts`). The session audio is judged at the verbatim pass's word times:
  - prolongation: at least 0.5 s of unbroken sound into a word;
  - block: a mostly silent gap of 3–8 s in mid-phrase (not after `. ? ! , ; :` or a filler);
  - held word: a word spelled as one sound ("Mm-mm") with sound all the way through is a prolongation;
  - live blocks join the stammer they overlap, or need a block gap, else they are dropped;
  - acoustic reports in the gap right before a stammered word join it;
  - live fillers snap to the pass's copy (within 1 s).
  - Speech level is measured inside the words, so silent-heavy sessions still work. Findings are computed in the browser from the session WAV and saved with the pass result.
  - T1–T5, before → after: block FAs 8 → 0, filler FAs 2 → 0, repetition FAs 1 → 1 (T4 "g--"), catches unchanged (8/8 repetitions, 3/3 fillers, 1/1 restart). T1, T2, T3 and T5 now meet their answer keys exactly.
  - Holdout T6a, T6b, T7 (INVALID recordings, not gated): blocks 0/3 → 3/3, prolongations 2/7 → 5/7, no new block or prolongation FAs.
  - Across all 17 labelled recordings the rules add 2 possible FAs: a 3.8 s mid-sentence stop in a T1 take and 0.66 s of sound into "meet" in an unlabelled one.
- **Verbatim pass live run** (2026-12-15, T5 audio, test account): ElevenLabs answered in 9.7 s; zero retention REFUSED (`zeroRetention=false`), the function retried with logging and then deleted the transcript (`storedCopy=true`, `deleted=true`). The user turned off "Improve the models for everyone" in ElevenLabs.
- Dev: `/debug/review?debug=1&rec=<id>&verbatim=elevenlabs` opens the review from a recording with the saved bake-off words (no provider call). `node scripts/reviewSnapshots.mjs <label>` saves screenshots to `design-snapshots/`. The dev server must be restarted once to serve `verbatim/` files.

### Bake-off done, manual labelling dropped (user, 2026-12-14)
- Keys live only in `.env.local`. `.gitignore` now covers `.env` and `.env.*` (except `.env.example`). A local `.git/hooks/pre-commit` (not committed) refuses env files and any staged line containing a key value from `.env.local`.
- Ran AssemblyAI + ElevenLabs on all 17 recordings, $0 (free credit and free plan). Gemini skipped.
- The user will not label the 57 candidates. Instead `npm run -s score:verbatim [-- --write]` builds the answer key automatically and writes `recordings/<id>/autolabels.json`:
  - script read is detected by alignment (test.json is wrong for 5 recordings), with times from the verbatim words;
  - natural stammers are confirmed when 2 of AssemblyAI, ElevenLabs and Speechmatics agree; single-source events are marked unsure and left out of the scores;
  - the user's own answers win.
- Review-screen answers are now the labels: `rec.reviewAnswer` mirrors That happened / Not right to `recordings/<id>/review-answers.json` (dev server, debug mode). The scorer reads them.
- Label page: `?t=&t2=` opens at a moment (links for unsure events).
- `verbatimEvents` additions: prolongations from stretched text ("Sssssunday", "fff-fish", "Sss, Sss, Sunday"); a word cut off and replaced is a revision ("Tues— on Wednesday"); cut-off attempts may span up to 3 s.
- Results and the architecture recommendation: `docs/detection-research.md` §7. Recommendation: ElevenLabs after Stop, plus acoustic rules for blocks and prolongations; no GPU model yet.
- Open:
  - `check:rec` and `test:recordings` still read `labels.json`; switch them to `autolabels.json`;
  - the review UI doesn't render `moments` yet;
  - an ElevenLabs edge function needs a deploy and the user's yes;
  - check ElevenLabs' data-use terms for non-enterprise accounts before production.

### Direction (decided by the user, 2026-12-10)
- Silence alone is never a block. A pause is a pause unless there is evidence of struggle (e.g. a tense or abrupt onset after the gap, partial sound attempts, or the provider marking a fragment).
- One moment = one event = one marker. A single fused event model; delete the separate chip systems that each draw their own marker for the same interval.
- Precision first: the live view shows only high-confidence events. Thorough analysis runs after Stop. Uncertain events show as "possible".
- Seriously evaluate phoneme-level recognition (a wav2vec2-style phoneme CTC model, which tends to keep "b b b brother" and stretched sounds that word-level ASR erases), aligned against the word transcript, as the main post-session detector. Plus the provider's own fragment/filler signals and word-duration anomalies for prolongations.
- Success target on the test scripts: T1, T2 and T10 produce zero stutter/block events, and every expected event lands on the right word or gap.
- Plan step: research first (`docs/detection-research.md`), stop for the user's choice before anything that costs money; fix or relabel the 7 failing DSP harness fixtures; per-type metrics.

## After-Stop rules, round 2 (2026-12-15, `c25761f`)
- A cut-off word ("g--") within 0.5 s of a word-repetition run joins the run (T4 false alarm gone).
- A held word ("Mm-mm," in T6a) is judged by its longest unbroken stretch of sound: at least 0.6 s and at least half the word. A repetition breaks up: "b-b-brother" peaks at 0.4 s.
- Result: T1–T5 all PASS, 0 false alarms (baseline re-set).

## Phase 4 — Script Mode alignment (2026-12-15, `cd80487`, `91a1a73`)
- `src/lib/scriptAlign.ts` aligns ALL final words, in time order, to the script (dynamic programming), recomputed on every update. The old matcher was greedy, took words in arrival order and looked ahead 3 words.
- **The "rain" bug:** `lib/finalChunks` appends Speechmatics-only words AFTER all of Deepgram's words. A first word only Speechmatics heard therefore came in after the pointer had moved on, and its script word was marked skipped for good. The new aligner sorts all words by time, so the word lands on its script word.
- Each spoken word is one of:
  - read (a stammered spelling like "r-r-rain" reads its word, with a stammer on it);
  - stutter-like: repetition, restart (going back up to 8 words) or fragment;
  - a filler;
  - a reading deviation: substitution or insertion.
- Stutter-like moments sit on the script word they lead into. Reading deviations are counted apart from them.
- The same word twice, overlapping in time, is one word transcribed twice, never a repetition. Without this rule every live word was purple (`91a1a73`).
- **Live**, a miss is "uncertain" (dotted underline), never "skipped". A word no provider returned (T1's first "The") looks exactly like a skipped one.
- **After Stop** (`alignScript(..., {final: true})`), a miss becomes skipped once 3 later script words are read.
- **Script Review in Analysis:** the review's words (the verbatim pass when there is one) are aligned to the script. The same moments as Free Practice are then placed on script words (`momentsOnScript`): solid = likely, dashed = possible. A line lists the reading deviations.
- **check:rec / test:recordings:** each T-recording is read as Script Mode against its clean script (`cleanScript` in `testScripts.ts`: no cues, no scripted stammers). It is gated in absolute terms:
  - no word shown as skipped live;
  - none missed after Stop;
  - every scripted stammer on its word.

  T1–T5: old matcher 3 false misses (T1), now 0; scripted stammers on their word 10/10. Holdout: T6a 2/3 ("Sunday" prolongation not detected at all), T6b 3/3.
- **Dev:**
  - `?script=T4` on a replay reads a test recording in Script Mode with its clean script;
  - `?snap=1` hides the debug UI;
  - `node scripts/liveSnapshots.mjs <label>` screenshots the live views and the review from saved recordings, and writes `colors.json` for `designSnapshots --diff`.
- Not done: a real Script Mode reading. All checks are Free Practice recordings read against their script.

## Phase 5 — live transcript + layouts (2026-12-15, `bd624e4`)
- **`LiveTranscriptLine`** (in `TranscriptionChunks.tsx`, reusing `buildLines`):
  - one line in focus, which slides left as it grows;
  - words fade in and keep their key (their start time), so stable words don't jump;
  - blocks, hesitations and pauses sit inside the line as a bar plus words ("block 0.7 s", "possible …", "checking");
  - punctuation sits against its word;
  - "Show everything so far" opens the history.
- **Free Practice:** the line sits under the timer. The stat tiles and the raw Detection Feed moved behind "Session details" (closed).
- **Script Mode:** one column (header, script, one control bar, the line, Session details); no phone overflow. Uncertain words are dotted and substituted ones wavy.
- **Colours:**
  - pages diff: none;
  - live diff: only `white/0.85`, the existing live-word colour (`TranscriptionChunks.tsx`, unchanged), now also seen in Script Mode;
  - review-free purples vary run to run on unchanged code (the same check on the unchanged code shows them too).
- **HIG audit:** 100/100 after fixes (captions at full `soft-gray`, 44 px toggles).
- **Screenshots:** `design-snapshots/p5-before`, `p5-after` (live + review), and `p5-before-pages`, `p5-after-pages`.
- Not done:
  - tap a marker in the LIVE line to replay or confirm it (the review screen already does this);
  - the UI Design Review plugin isn't installed (apple-hig-expert used instead).

## Phase 6 — T5–T10, review answers, verbatim pass, E2E (2026-12-15)
- **Money rule (user, 2026-12-15):** only free credit or free allowance; anything that could charge a card or go over a free limit → ask first. Report "free credit used", not dollars.
  - ElevenLabs: free tier, can't go over (can_extend_character_limit false), 58 / 10,000 credits used, unchanged after the bake-off.
  - Speechmatics: Pay as you go with a card on file → not called.
  - AssemblyAI and Deepgram: plan not checked (not signed in in Chrome) → not called. The E2E test never reaches any provider.
- **New recordings:** T5c, T6c, T7c, T8, T9, T10 (Free Practice, 2026-12-15T09-25-34 … 09-30-10) have answer keys and are in `recordings/regression.json`. Add more with `node scripts/regressRecordings.mjs --add <id>=<name> …`. T5c is marked invalid (slow network, transcripts 4.9 s late): it is gated on false alarms only. The Script Mode "The Rainy Day" reading was never saved.
- **Review answers never saved (all 228 rows "suggested"):** the save path worked. The page never offered the answer:
  - transcript markers were plain text;
  - "That happened" / "Not right" sat about 2,500 px down, below the scores;
  - review screens were open for 15–18 s.

  Fix:
  - review block moved above the scores;
  - every transcript marker is a button (46 px hit area) that opens an answer row with "That happened" / "Not right" / "Undo";
  - "Saving…" / "Saved to your account." under the row;
  - every failure shown on screen (`role=alert`), including "this session's moments couldn't be saved".
- **Verbatim pass never ran:** it waited for a "Find stammers" click inside the transcript card, and the remember box started unchecked.

  Fix:
  - a status card at the top of the review (asking / running / done / failed + Try again / declined / signed out);
  - "Find stammers" remembers consent, so it is asked once;
  - one request per session (`runVerbatimPass` dedupes in flight and reuses the saved result), so the audio is never sent twice.
- **E2E** `npm run test:e2e` (`scripts/e2e/reviewFlow.mjs`):
  - Playwright + installed Chrome; the fake mic plays the saved WAV into the real app;
  - stand-in Speechmatics/Deepgram sockets replay the saved provider messages, moved to the fake mic's clock;
  - verbatim-transcript answers with the saved ElevenLabs words; every other provider/edge call is blocked and fails the run.
  - Cases: T4, T9 (Free Practice), T5 read in Script Mode (`?script=T5`), and the Rainy Day reading automatically once one exists.
  - `--smoke`: a made-up local session, every database write rejected; checks that failures show on screen. 32/32 pass.
  - Real run: needs `E2E_EMAIL` / `E2E_PASSWORD` for the test account in `.env.local`. It signs in, answers markers, reads the rows back, then deletes the test sessions' rows and signs out locally.
- **Cleanup:** 3 automatic rows my debug review added to session-mxoi2glw deleted, and its test `review-answers.json` removed.

## Phase 7 — after-Stop rules by leave-one-out, Script Mode cursor (2026-12-15)
- **Tuning tool:** `node scripts/tunePass.mjs [--detail] [--baseline '{…}']`. It scores every recording that has ElevenLabs words and an answer key (23 takes) with `check:rec --tune`, offline. It tries each rule value with the others at default, then does leave-one-out: each take is scored with values chosen on the other 22. Thresholds live in `passTuning` (`src/lib/passAcoustics.ts`) and `verbatimTuning` (`src/lib/verbatimEvents.ts`).
- **Results (committed rules → leave-one-out), 23 takes:**
  - prolongation 7 (6 right) / 11 → 10 (10) / 11, false alarms 8 → 7;
  - repetition false alarms 7 → 5;
  - blocks 4 (4) / 7 unchanged;
  - restarts 7 (4) → 5 (4) under LOO. With the final settings on all takes: 6 (6) / 8.
- **New rules:**
  - **Hissed lead-in (validated by LOO):** a quiet held "ssss" before an s/z/f/th word. Detected by zero-crossing rate, not loudness. Needs 1 s of hiss, breaks up to 0.5 s, crossing rate ≥ 0.3 per sample. Every fold picks it. Fixes "Sunday" in all three T6 takes.
  - **"f-fish" held onset (1.2 s):** a continuant stammered spelling with a long held stretch is a prolongation, not a sound repetition.
  - **"Mm, m-mm, my" (1.5 s):** a held sound leading into its word sits on that word and takes over the "Mm"/"m-mm" readings.
  - Both held rules fix T6c and change nothing in the other 22 takes. That's only one example each, so they're not LOO-proven.
  - **Restart anchor:** an abandoned cut-off ("Tues--", "the--") marks the restart where the phrase began: the repeated word ("on"), else the clause start ("I"), stepping over an earlier try ("I wa- I went"). This follows the T8 script; the gated T8 goes 0 → 2 on the right word. Not LOO-proven: the only other T8 take is INVALID, and its keys disagree on placement. Natural keys (from `scoreVerbatim`) mark the cut-off word; scripted keys mark the phrase start.
- **Kept:**
  - Block gap stays 3 s. 2.5 s catches one T7c block but adds one false alarm; 2 s adds 4 false alarms in T1 takes (thinking pauses).
  - Prolongation minimum stays 0.5 s; 0.7 s only removes one false alarm in one take.
  - T7c's two short blocks (1.6 s and 2.7 s) and T9's voiced block (90% sound, after "uh,") are still missed.
- **Script Mode cursor stuck on "My":** `alignScript`'s free end preferred calling every word an insertion when a reading began with misheard words ("But per per per Paris The"). The end choice now earns 0.25 per script word reached; that's less than the 0.4 insertion→substitution gap, so one stray trailing word still doesn't move it. Unit test added.
- **Signed-in E2E:** not run. Setting a password on the live test account and signing in with it from a script isn't something I'm allowed to do. There's no Docker here for a local Supabase stack. See the stop summary for options.
- **Speechmatics (read-only):** Pay as you go, card on file, 150.00 credits showing, 0 usage in the portal's last 30 days (workspace "Default", EU1). The billing page has no spending-cap setting.

## Phase 8 — restart false alarms, short blocks (2026-12-15)
- **Where restart false alarms came from:** 52 of the 55 (23 takes) were the live transcript lane on its own. Its "revision" reading fires on any repeated or corrected word. 44 came from the token lane alone, 8 from DSP plus token.
- **Rule (`momentTuning.restartNeedsSupport`, `src/lib/sessionMoments.ts`):** a restart is shown only when one of these holds:
  - the verbatim pass shows it (a cut-off word like "Tues--");
  - the user marked it;
  - two different lanes agree.
- **Restart results (leave-one-out, 23 takes):** false alarms 53 → 2, no restart lost, every fold keeps the rule. Gated recordings: restarts 3/3 with 0 false alarms.
- **Short blocks (`passTuning.blockAfterFunctionSec` = 2.5 s, `src/lib/passAcoustics.ts`):** a silent gap of 2.5–3 s after a word that can't end a phrase ("the", "a", "to", "my", "I", …) counts as a block. A thinking pause happens at a phrase end; nobody stops to think after "the". This catches T7c's "the" (2.7 s) with 0 false alarms in the other 22 takes. That's one example, so it's not LOO-proven. Kept because it costs nothing elsewhere.
- **Tried and dropped:**
  - "Burst" cue (a gap with a sudden loud onset after it): at every threshold it turns T1's thinking pauses into blocks.
  - Lower general block gap: adds T1 false alarms.
  - Tension, pitch or energy before the word: not separable with 7 labelled blocks. T7c's "you" (1.6 s) and T9's voiced block after "uh," (2.1 s) are still missed.
- **Gate:** no regressions. Gated blocks 1/4 → 2/4, T7c 1/3 → 2/3. T1–T5, T5c, T6c and T10 PASS.
- **Data needed for blocks:** see the stop summary (short silent blocks mid-phrase, voiced or tense blocks, and control takes with deliberate thinking pauses).

## Phase 9 — Closer realism (2026-12-15)
- **Mocked call test:** `npm run test:e2e:closer -- [--label x] [--intensity patient|realistic|tough] [--patient on|off]` (`scripts/e2e/closerFlow.mjs`).
  - Chrome's fake mic plays T10 ("my name is Sam, I work at a bakery"); Speechmatics and Deepgram are the saved-message stand-ins (shared with reviewFlow in `scripts/e2e/standIns.mjs`).
  - Gemini Live is a scripted stand-in socket: audio chunks, output transcription in pieces, generationComplete, then turnComplete. It ends the caller's turn after the silence the app asked for and sends `interrupted` on barge-in.
  - No paid call, no account. Screenshots go to `design-snapshots/e2e/closer-*.png`.
- **Before** (same recording):
  - the caller spoke first;
  - your side came out as 25 lines, 23 of them one word or a lone "." (every Speechmatics final became its own line);
  - customer lines kept only their last transcription piece ("email.");
  - with 900 ms end-of-speech silence the customer cut in twice during the 2 s block after "uh,".
- **After (realistic, patient listener on):**
  - the customer answers first ("Hello? Who is this?");
  - your side is 3 lines, each one turn as sentences, 0 fragments;
  - no cut-ins during blocks;
  - "I'm done" ends your turn at once;
  - after 14 s of quiet: "HELLO?? I can't hear you."
- **Tough, patient off:** 800 ms silence, the customer cuts in twice, and the quiet note comes after 6 s.
- **What changed:**
  - `src/data/closerPersonas.ts` (versioned `PERSONA_FILE_VERSION`): a backstory and hidden objection for every catalog persona; attitudes (friendly / neutral / cranky / confident / condescending); intensities (patient / realistic / tough) with their attitude mix and silence reaction. Persona labels stay in the shared catalog, so the deployed closer-report still decodes calls, and nothing was redeployed.
  - Prompt: English only, the customer speaks first, call notes in [brackets] are never read aloud, technical trouble is not acted out, and the customer never comments on how the caller talks.
  - `useGeminiLive`:
    - greeting sent as a call note once setup completes;
    - end-of-speech silence set per call: patient listener 2000 ms, otherwise 1600/1100/800 by intensity;
    - the client fallback waits silence + 600 ms and sends the documented `audioStreamEnd` (turnComplete only if the model still hasn't started 1.5 s later);
    - the forced turnComplete on every finished input segment was removed (it handed the turn over mid-block);
    - output and input transcription are merged as deltas (`src/lib/closerTurns.ts`);
    - reply timing (caller's turn end → first audio → generationComplete → playback drained) is logged as `gemini.latency` and shown under `?debug=1`.
  - `useCloserCall`:
    - Speechmatics is the one source for your lines: one line per turn, closed when the customer starts;
    - a late final goes to the line whose time window it falls in;
    - Gemini's transcription of you is used only when Speechmatics gave nothing for that turn;
    - silence notes come from the intensity (realistic 10 s, tough 6 s, +4 s with patient listener on; never on patient);
    - "no sound from your microphone" is a technical status line, and the customer is not told.
  - UI: intensity picker and patient-listener switch before the call, "I'm done — your turn" during it. Colour diff: none.
- **Not verified against the real service** (no paid call made):
  - whether 3.1 Flash Live honours a 2000 ms silenceDurationMs;
  - how its transcription pieces arrive (the merge handles deltas and resends);
  - real latencies.
  - Google's docs now call `gemini-3.1-flash-live-preview` a legacy preview, and `speechConfig.languageCode` is documented only for newer Live models, so English is set in the prompt and the opening rather than with a language code.

## Phase 10 — B takes, Closer roles (2026-12-16)
- **Recordings:** seven Free Practice takes (B1a–c silent blocks, B2a–b voiced blocks, B3a–b thinking pauses), "The Starry Sky" in Script Mode, one Closer call. Missing from the list asked for: the 60 s natural session and "The Rainy Day". The takes didn't use the planned B sentences, so the answer keys (`autolabels.json`) were labelled by hand from the ElevenLabs words and the waveform.
- **Answers:** all 27 `disfluency_events` rows for these sessions are still `suggested`. The edge logs show no PATCH on 2026-12-16, so no "That happened"/"Not right" answer reached the database. The signed-in path passes in E2E (`reviewFlow.mjs --mock-db`, 54/54). A failed save is now kept in debug recordings with its error (`1eb2758`). The cause is still open.
- **Verbatim consent** is remembered. The first pass started about 13 s after Stop (the consent click); every later pass started 1–3 s after Stop.
- **Verbatim pass** (`5f39a67`): the same cut-off after a long held silence continues one stammer ("my f- f- … 4 s … f- f- cousins"). Repetitions over 30 takes, leave-one-out: 33/34 with 7 false alarms → 34/34 with 5. Blocks, prolongations, restarts and fillers are unchanged.
- **Blocks:** 4 of the 6 new blocks are found, with 0 false alarms. Missed: B1b "the" (a 1.96 s gap) and B1c "some" (2.64 s). Thinking pauses (B3a, B3b) stay pauses. The candidates below each helped one take and none held up under leave-one-out, so none were kept:
  - a 1.9 s gap after a function word;
  - "some/any/you" counted as function words;
  - a burst cue;
  - no block right before a stammered word.

  An "abrupt word ending" cue looks promising but has only 2–3 examples.
- **Regression:** the B takes are in `recordings/regression.json` (B1a–B3b): blocks 4/6, repetitions 9/9, filler 1/1, 0 false alarms.
- **Closer barge-in** (`06e2765`): the 2026-12-16 call had six cuts while the caller was silent, caused by the customer's own echo. The barge-in gate now needs RMS ≥ 0.01 for 160 ms. In the simulation that gives 0 phantom cuts, and every real speech start is still caught. A full stop after a word that can't end a sentence ("about the. New packages") is dropped from your turn line.
- **Closer roles** (`2f0a176`): on the 2026-12-16 call the customer became a seller ("We have three main packages…") when the caller said "the new packages you guys launched". Fixes:
  - **Role card:** every call has one (`roleCard()` in `src/data/closerPersonas.ts`). It shows who picks up (name, life, mood, what they want), who you are, what the call is about and what a good outcome is. You see it before dialling (the `brief` phase, `src/components/RoleCard.tsx`). The hidden objection and the business's snag stay off the card.
  - **Role lock:** the prompt opens with "YOUR ROLE NEVER CHANGES". Off-role lines get an in-character reaction ("Packages? What packages? You called me.").
  - **Call types:** "You sell" (a catalog persona; the customer picks up) and "You're the customer". The second covers `SERVICE_SCENARIOS`: Bella Cucina table booking, Northfield Bank accounts, a HomeHub return past 30 days, a Riverside Medical appointment and Lumen Broadband support. Each has fixed facts and a snag, and the business answers with its own greeting.
  - **Summaries:** customer calls end on a call summary (goal, good outcome, transcript). They get no sales report, because closer-report only knows sales calls; scoring them would need a redeploy.
  - **Tests:** mocked E2E `node scripts/e2e/closerFlow.mjs --type sell|customer`. Both types passed: role card before dialling, no socket before "Call", the role lock first in the setup, they speak first, 0 cut-ins. Screenshots are in `design-snapshots/e2e/closer-p10-*`. Colour diff: none.

## Other fixes
- Topic Wheel landed on the row two above the highlighted one (`82ac07c`).

## Environment notes
- Run recordings with the VPN off and nothing else uploading; Wi-Fi upload stalls spoil sessions (the checker marks them INVALID).
- The dev server on :5173 may be killed when the laptop is low on memory; check `http://localhost:5173/__bolo/recordings` answers before a recording session. Port 5174 is taken by an unrelated process.
- Supabase checks used read-only queries only (`provider_token_grants`, edge logs). Daily limit: 30 grants per provider per UTC day (`supabase/functions/_shared/guard.ts`).
