/**
 * Debug record/replay harness: the pure parts (WAV codec, provider timestamp
 * rebasing, and the audio-time model the labelling page and evaluation use).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeWav, encodeWav } from "../src/lib/debug/wav";
import { shiftProviderTimes } from "../src/lib/debug/replay";
import { appTokens, providerWords, recTiming, type RecLine, type RecMeta } from "../src/lib/debug/recordingModel";

test("WAV round-trips PCM16 mono within quantisation error", () => {
  const n = 1600;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(i / 10) * 0.8;
  const { samples, sampleRate } = decodeWav(encodeWav(x, 16000));
  assert.equal(sampleRate, 16000);
  assert.equal(samples.length, n);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(samples[i] - x[i]) < 1e-4);
});

test("shiftProviderTimes moves every Deepgram and Speechmatics time field", () => {
  const dg = shiftProviderTimes(
    "deepgram",
    { type: "Results", start: 1, duration: 0.5, channel: { alternatives: [{ words: [{ word: "a", start: 1, end: 1.2 }] }] } },
    0.25
  );
  assert.equal(dg.start, 1.25);
  assert.equal(dg.duration, 0.5);
  assert.deepEqual([dg.channel.alternatives[0].words[0].start, dg.channel.alternatives[0].words[0].end], [1.25, 1.45]);
  const sm = shiftProviderTimes(
    "speechmatics",
    { message: "AddTranscript", metadata: { start_time: 2, end_time: 3 }, results: [{ start_time: 2, end_time: 2.4, alternatives: [{ content: "b" }] }] },
    -0.5
  );
  assert.deepEqual([sm.metadata.start_time, sm.results[0].start_time, sm.results[0].end_time], [1.5, 1.5, 1.9]);
});

test("recording model puts provider words and app tokens on audio time", () => {
  const meta: RecMeta = {
    id: "t",
    mode: "free",
    info: {},
    sampleRate: 16000,
    samples: 160000,
    durationSec: 10,
    firstWorkletT: 0.1,
    firstSentSample: { deepgram: 8192, speechmatics: 16384 },
  };
  const lines: RecLine[] = [
    { t: 0, a: 0, k: "begin" },
    { t: 900, a: 12288, k: "clock.pin", workletT0: 0.9, shift: 1.0 },
    {
      t: 3000,
      a: 40960,
      k: "ws.deepgram.msg",
      m: { type: "Results", is_final: true, channel: { alternatives: [{ words: [{ word: "spain", start: 1.388, end: 1.888, confidence: 0.9 }] }] } },
    },
    {
      t: 3100,
      a: 40960,
      k: "ws.speechmatics.msg",
      m: { message: "AddTranscript", results: [{ type: "word", start_time: 0.876, end_time: 1.376, alternatives: [{ content: "spain" }] }] },
    },
    { t: 9000, a: 140000, k: "review", payload: { transcriptTokens: [{ id: "x", word: "spain", startTimeMs: 1100, endTimeMs: 1600, source: "deepgram" }] } },
  ];
  const timing = recTiming(meta, lines);
  assert.equal(timing.providerT0.deepgram, 0.512);
  assert.ok(Math.abs((timing.sessionToAudio ?? 0) - 0.8) < 1e-9);
  const pw = providerWords(meta, lines, timing);
  assert.ok(Math.abs(pw.deepgram[0].start - 1.9) < 1e-9);
  assert.ok(Math.abs(pw.speechmatics[0].start - 1.9) < 1e-9);
  const toks = appTokens(lines, timing);
  assert.ok(Math.abs(toks[0].start - 1.9) < 1e-9);
});

import { alignWords, categoryOf, normWord, prefillLabels, truthWords } from "../src/lib/debug/evaluate";
import { testScript } from "../src/lib/debug/testScripts";

test("normWord collapses stutter spellings", () => {
  assert.equal(normWord("b-b-brother"), "brother");
  assert.equal(normWord("Sssssunday,"), "sunday");
  assert.equal(normWord("Coffee."), "coffee");
});

test("alignWords skips words the provider never heard and tolerates misspellings", () => {
  const map = alignWords(["i", "would", "like", "a", "coffee"], ["would", "like", "uh", "coffees"]);
  assert.deepEqual(map, [-1, 0, 1, -1, 3]);
});

test("pause types are pauses, never stutters", () => {
  for (const t of ["natural", "thinking", "awkward", "severe", "hesitation_sequence"]) assert.equal(categoryOf(t), "pause");
  assert.equal(categoryOf("stammer"), "prolongation");
});

test("prefillLabels puts T7 blocks in the gaps before the target words", () => {
  const s = testScript("T7")!;
  const prov = s.words.map((w, i) => ({ provider: "deepgram" as const, text: w, start: i, end: i + 0.5, confidence: 1, arrivedMs: 0, arrivedAudio: 0 }));
  const labels = prefillLabels("x", s, truthWords(s, prov, 20));
  const blocks = labels.events.filter((e) => e.type === "block");
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks.map((b) => [b.start, b.end, b.word]), [[3.5, 4, null], [7.5, 8, null], [13.5, 14, null]]);
});
