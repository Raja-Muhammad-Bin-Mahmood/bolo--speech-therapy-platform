# Bolo — detection work progress

Plan: `C:\Users\ahmad\Documents\claude-code-prompt-6.md` (phases 1–7). Test scripts: `C:\Users\ahmad\Documents\bolo-test-scripts.md` (structured copy in `src/lib/debug/testScripts.ts`). Branch `improve-review`. The user pushes; never push, never add Claude attribution. This file is updated at every phase stop so a fresh session can resume after /clear.

## Status
- **Phase 1: done** (2026-12-13). The Closer recording (e) is deferred by the user.
- **Phase 2: in progress.** Scope below, including the user's additions.
- Phase 3 starts with labelling the user's real stammers (top priority, below).

## Tools (Phase 1)
- **Recorder** (`src/lib/debug/recorder.ts`): dev server + `?debug=1` only. Per session it writes `recordings/<id>/` (gitignored; loopback-only endpoint in `vite/recordingsPlugin.ts`):
  - `audio.wav`: raw mic PCM from the first worklet chunk, before any provider gating.
  - `events.jsonl`: socket lifecycle, every provider message (`m`), sample ranges each provider received, clock pin, DSP/token/tag diffs, the review payload, a DOM snapshot of the rendered transcript.
  - `meta.json`: mode, topic/passage, `firstSentSample` and `sentRanges` per provider.
  - Wired into Free Practice, Script Mode and Closer.
- **Replay** (`src/lib/debug/replay.ts`, `node scripts/replayRecording.mjs <id> [--run name]`): the WAV plays as the mic and the saved provider messages are replayed through fake sockets on the recorded timeline. No provider calls. If the app's first-sent sample changes, provider timestamps are rebased. Output goes to `recordings/<id>/replays/<run>/`. Live re-send mode (`&providers=live`) costs credit: ask the user first. Closer replay is not supported.
- **Labelling page** `/debug/label?debug=1` (dev only, localhost): waveform, region playback (Space), rows for true words / labels / Deepgram / Speechmatics / app transcript / app DSP, event marking (type, region, word or gap, sure/unsure). Saves `labels.json` next to the recording. App rows can come from a replay run.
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

## Phase 2 — pipeline foundations (in progress)

From the plan:
- Buffer mic audio from recording start and flush it when the socket opens; nothing spoken at the start may be lost.
- One clock (audio-sample time) with a measured offset per provider.
- A stable id per event, kept from the live view to the review.
- Deduplicate partial revisions.
- Events between words are gaps, not words.
- Wait for the final transcripts after Stop, with a timeout.
- Regression tests built from the replayed recordings; re-run all recordings through replay and report before → after.

User additions (2026-12-13):
- Turn off rule E (interim text changes are not revisions) and rule F (block via `isSpeaking()` at final arrival). No replacements until Phase 3.
- Send Speechmatics audio as 16-bit PCM instead of float32.
- Buffer audio from mic start and during reconnects; reconnect automatically after a provider drop (e.g. Deepgram 1011); show a clear "connection is slow / reconnecting" status instead of failing silently.
- Send end-of-stream to both providers on Stop and wait for the final transcripts, with a timeout.
- Prove every fix by replaying the existing recordings with no provider calls: T1–T5 before → after (false alarms, events found, start audio lost, Speechmatics offset).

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

### Direction (decided by the user, 2026-12-10)
- Silence alone is never a block. A pause is a pause unless there is evidence of struggle (e.g. a tense or abrupt onset after the gap, partial sound attempts, or the provider marking a fragment).
- One moment = one event = one marker. A single fused event model; delete the separate chip systems that each draw their own marker for the same interval.
- Precision first: the live view shows only high-confidence events. Thorough analysis runs after Stop. Uncertain events show as "possible".
- Seriously evaluate phoneme-level recognition (a wav2vec2-style phoneme CTC model, which tends to keep "b b b brother" and stretched sounds that word-level ASR erases), aligned against the word transcript, as the main post-session detector. Plus the provider's own fragment/filler signals and word-duration anomalies for prolongations.
- Success target on the test scripts: T1, T2 and T10 produce zero stutter/block events, and every expected event lands on the right word or gap.
- Plan step: research first (`docs/detection-research.md`), stop for the user's choice before anything that costs money; fix or relabel the 7 failing DSP harness fixtures; per-type metrics.

## Other fixes
- Topic Wheel landed on the row two above the highlighted one (`82ac07c`).

## Environment notes
- Run recordings with the VPN off and nothing else uploading; Wi-Fi upload stalls spoil sessions (the checker marks them INVALID).
- The dev server on :5173 may be killed when the laptop is low on memory; check `http://localhost:5173/__bolo/recordings` answers before a recording session. Port 5174 is taken by an unrelated process.
- Supabase checks used read-only queries only (`provider_token_grants`, edge logs). Daily limit: 30 grants per provider per UTC day (`supabase/functions/_shared/guard.ts`).
