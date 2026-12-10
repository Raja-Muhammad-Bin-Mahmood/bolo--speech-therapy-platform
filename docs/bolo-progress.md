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

### Next
- Record sessions a–e with the user, label them, run replays, write the layer-by-layer diagnosis and the Phase 1 summary.

### Open questions
- None yet.

## Environment notes
- The user's dev server on :5173 predates the recorder; restart `npm run dev` so the recordings endpoint exists. Port 5174 is also taken by another process; Claude used :5188 for headless replays.
