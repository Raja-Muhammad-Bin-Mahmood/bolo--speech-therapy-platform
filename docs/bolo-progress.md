# Bolo — detection work progress

Plan: `C:\Users\ahmad\Documents\claude-code-prompt-6.md` (phases 1–7). Branch `improve-review`. This file is updated at every phase stop so a fresh session can resume after /clear.

## Phase 1 — capture real evidence, then diagnose (in progress)

### Done
- **Recorder** (`src/lib/debug/recorder.ts`), dev server + `?debug=1` only. Per session it writes `recordings/<id>/` (gitignored, loopback-only endpoint in `vite/recordingsPlugin.ts`):
  - `audio.wav`: raw mic PCM from the first worklet chunk, before any provider gating.
  - `events.jsonl`: socket lifecycle, every provider message, the sample ranges each provider actually received (`sent.first`/`sent.resume`), clock pin, DSP/token/tag diffs, the review payload, and a DOM snapshot of the rendered transcript.
  - `meta.json`: mode, topic/passage, per-provider first-sent sample.
  - Wired into Free Practice, Script Mode and Closer (mic, Speechmatics, Deepgram, Gemini Live incl. playback start/drain/flush).
- **Replay** (`src/lib/debug/replay.ts`, `scripts/replayRecording.mjs <id>`): the WAV plays as the mic; saved provider messages are replayed through fake sockets on the recorded timeline (no provider calls). If the app's first-sent sample changes, provider timestamps are rebased. Output: `recordings/<id>/replays/<run>/`. Live re-send mode: open `/<route>?debug=1&replay=<id>&providers=live` in a signed-in browser (costs credit; ask first). Closer replay is not supported (recording is).
- **Labelling page** `/debug/label` (dev only, localhost): waveform, region playback (Space), rows for true words / your labels / Deepgram / Speechmatics / app transcript / app DSP on one audio timeline, event marking (type, region, word or between words, sure/unsure), word correction. Saves `labels.json` next to the recording. App rows can come from a replay run.
- Audio-time model shared by the page and evaluation: `src/lib/debug/recordingModel.ts`.
- Synthetic smoke recording: `node scripts/makeSyntheticRecording.mjs` → `recordings/synthetic-smoke/`.

### Early evidence (synthetic recording + code reading; real recordings still needed)
- Audio before each socket is ready is dropped (both `sendAudio` return early). Synthetic: first word "rain" at 0.3 s never reached either provider.
- Speechmatics t=0 is its first received sample (after `RecognitionStarted`), but the app pins its clock at Speechmatics `onopen` → Speechmatics words land early by (ready − open + chunk wait); synthetic: −232 ms, which also made the same word appear twice (SM and DG copies no longer overlap).
- `sessionClock.now()` mixes PCM anchors (chunk start time, 256 ms chunks) with frame anchors (current time) → sawtooth; the Deepgram origin is read from it.
- Stop closes sockets immediately (no EndOfStream / CloseStream); Free Practice doesn't disconnect Deepgram on Stop at all (only on unmount), and the review is built before any late final could arrive.

### Recordings
| Recording | What | Notes |
|---|---|---|
| `2026-12-10T17-49-30-free` | early attempt (25.6 s) | not used |
| `2026-12-10T17-50-16-free` | (a) Free Practice, 60 s natural speech | user saw: Block chip before the first word, several chips per pause, purple on fluent words ("the", "this", "so", "detecting") |

**Plan change (user, 2026-12-10):** recordings b–d are replaced by the ground-truth test scripts T1–T10 in `C:\Users\ahmad\Documents\bolo-test-scripts.md` (structured copy: `src/lib/debug/testScripts.ts`). Each is recorded in Free Practice with `?debug=1`, one at a time; after each, run `npm run check:rec -- latest --script Tn` (pre-fills `labels.json` from the script and prints a one-line verdict) and report the result before the next. Then the Closer recording (e).

### Evidence from recording (a) (`npm run check:rec -- 2026-12-10T17-50-16-free`)
- Provider audio started at 1.79 s (Speechmatics) and 2.56 s (Deepgram): everything before was never sent.
- App placement error: Speechmatics words −256 ms (clock pinned at SM `onopen`, SM counts from its first received sample); Deepgram 0 ms.
- 75 of 120 tokens tagged disfluent: `revision` ×56 (rule E in `deepgramDisfluency.ts` fires whenever an interim word near the same start had different text, which is normal ASR revision), `block` ×4 (rule F checks `isSpeaking()` when the final ARRIVES, i.e. while the user is talking again, not during the gap).
- The "Block 1.0 s" before "hello" is the DSP lane firing on the silence right after the mic opened (audio 0.0–0.9 s).
- Same pause drawn several times: DSP block + token block + word-tag block + pause chip (hesitation/thinking/awkward).

### Tools added
- `npm run check:rec -- [<id>|latest] [--script Tn] [--run <replay>]`: timing facts, label pre-fill, verdict (hits on the right word/gap, misses, false alarms, markers per moment).

### Next
- T1 → T10 with the user, then Closer (e). Then the layer-by-layer diagnosis and the Phase 1 summary.

### Open questions
- None yet.

### Test-script recordings (2026-12-13)

| Recording | Meant as | Health | Result |
|---|---|---|---|
| 2026-12-13T08-47-29-free | T1 | OK (providers from 5.1/5.9 s, lag ≤1.8 s) | FAIL: 27 false `revision`, 2 false `block` |
| 2026-12-13T11-10-41-free | T2 | INVALID: transcripts up to 21.9 s late; the audio contains the T1 passage | re-record |
| 2026-12-13T11-11-41-free | T3 | INVALID: sockets never opened, 0% of audio sent | re-record |
| 2026-12-13T11-12-10-free | T4 | INVALID: providers missed the first 28 s, lag up to 13 s; the audio contains T1's last sentence ("air in the car car car") | re-record |
| 2026-12-13T11-13-10-free | T5 | INVALID: sockets never opened (DG 1011 timeout), 0% of audio sent | re-record |

Cause: network, not the app or the dev server. ProtonVPN was on, and TCP connect to Supabase, Deepgram and Speechmatics took 0.7–1.1 s. The edge-function token fetch took 3–21 s and the provider sockets 1.5 s to never. The app gives the user no warning when this happens (Phase 2: connection-health indicator, buffer pre-open audio, timeout/retry). `check:rec` now prints a health line and marks such recordings INVALID (commit 700cd27).

### Test-script recordings, second round (2026-12-13 afternoon, VPN off)

| Recording | Test | Health | Result |
|---|---|---|---|
| 2026-12-13T15-14-12-free | T1 again | INVALID: upload stall, lag up to 10.8 s | 28 false `revision`, 1 false word repetition |
| 2026-12-13T15-26-06-free | T2 | OK | FAIL: 18 false `revision`, 7 pause chips (one "severe") on planned pauses |
| 2026-12-13T15-27-38-free | T3 | OK | FAIL: 3/3 fillers found, but 5 false `revision`, 1 false block, filler drawn twice |
| 2026-12-13T15-28-29-free | T4 | OK | FAIL: 3/3 repetitions found on the right words, but 5 false `revision`, 1 false block, 2 extra repetition markers |
| 2026-12-13T15-33-30-free | T5 | OK (Deepgram heard 3 words) | FAIL: 0/4 sound repetitions; Speechmatics kept "per per per Paris", Bolo ignored it |
| 2026-12-13T15-34-23-free | T6 | INVALID: Deepgram 1011 timeout | re-record |
| 2026-12-13T15-34-59-free | T6 | INVALID: missed first 16 s, Deepgram 1011 | re-record |
| 2026-12-13T15-36-07-free | T7 | INVALID: Deepgram 1011 timeout | re-record |
| 2026-12-13T15-36-59-free | T7 | INVALID: Deepgram 1011 timeout | re-record |
| 2026-12-13T15-39-15-free | — | Token fetch failed ("Couldn't reach Bolo's servers"), nothing sent | discard |

The Deepgram error was code 1011 NET-0001 (no audio reached Deepgram for about 10 s), not a quota or credit problem. Deepgram had 15 of 30 daily grants used; every token POST returned 200 (edge logs). The app kept calling send, so the bytes were stuck in the browser's upload buffer: the Wi-Fi uplink stalled, then dropped completely (the last session couldn't reach Supabase at all). Bolo does not reconnect after 1011 and does not warn.

Still to record (stable network, after Phase 2): T6, T7, T8, T9, T10, one Script Mode reading (hypothesis 7), and the Closer call (e), deferred by the user.

### Phase 1 diagnosis (hypotheses)

1. Audio before the socket opens is lost: CONFIRMED. The first audio sent was at 1.5–7.4 s across the valid recordings. `sendAudio` drops audio until the socket is OPEN, and the token edge function alone takes 1.2–3.4 s server-side.
2. Clock offset: PARTLY CONFIRMED. Deepgram words are placed within 16–65 ms; Speechmatics words are drawn 216–472 ms early in every recording (the pin is taken at socket open, before Speechmatics' first audio).
3. Interim revisions create false events: CONFIRMED, the biggest cause. Rule E of `deepgramDisfluency.ts` tags any word whose interim text changed as a revision: 56/64 false alarms in the valid tests (88%), 27–28 per fluent T1 reading.
4. Gap events attached to words: CONFIRMED. Blocks land on the following word ("And", "Per", "was", "we") instead of the gap.
5. DSP fires on silence/pauses: PARTLY CONFIRMED. On mic-start silence and sentence pauses (recording a, T1), but only 1 DSP false alarm in the valid T2–T5. Most block false alarms come from rule F (isSpeaking checked when the final arrives) and word tags, not the DSP.
6. Provider erases stutters: CONFIRMED for sound repetitions and prolongations. Deepgram heard 3 words of T5; "brother", "cat" and "Sunday" are gone in both providers. Whole-word repetitions survive (T4 3/3). Speechmatics keeps some part-words ("per per per Paris") that Bolo does not use.
7. Script matcher skips: CONFIRMED in code (LOOKAHEAD 3 marks the words in between as skipped; scriptCorrelation transfers by best temporal overlap). No Script Mode recording yet.
8. Late finals lost at Stop: CONFIRMED. No EndOfStream/CloseStream is sent. In 3 of 6 valid recordings the last words never became final ("I said three times right now, and it didn't", "the", "mat").

Also found: up to 4 markers on one moment; fillers drawn twice (tag + token); ordinary planned pauses coloured as hesitation/awkward/severe; network fragility (no buffering of unsent audio, no reconnect after a Deepgram 1011, no connection warning; Speechmatics audio is sent as float32, twice the bandwidth needed).

## Phase 3 direction (decided by the user, 2026-12-10)
- Silence alone is never a block. A pause is a pause unless there is evidence of struggle (e.g. a tense or abrupt onset after the gap, partial sound attempts, or the provider marking a fragment).
- One moment = one event = one marker. A single fused event model; delete the separate chip systems that each draw their own marker for the same interval.
- Precision first: the live view shows only high-confidence events. Thorough analysis runs after Stop. Uncertain events show as "possible".
- Seriously evaluate phoneme-level recognition (a wav2vec2-style phoneme CTC model, which tends to keep "b b b brother" and stretched sounds that word-level ASR erases), aligned against the word transcript, as the main post-session detector. Plus the provider's own fragment/filler signals and word-duration anomalies for prolongations.
- Success target on the test scripts: T1, T2 and T10 produce zero stutter/block events, and every expected event lands on the right word or gap.

## Other fixes
- Topic Wheel landed on the row two above the highlighted one (`82ac07c`).

## Environment notes
- `npm run dev` on :5173 was restarted by Claude on 2026-12-10 so the recordings endpoint exists. Port 5174 is taken by an unrelated process.
