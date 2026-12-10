#!/usr/bin/env node
/**
 * BOLO — write a synthetic debug recording (no voice, no provider) so the
 * record/replay harness can be smoke-tested end to end:
 *
 *   node scripts/makeSyntheticRecording.mjs [id]      → recordings/<id>/
 *
 * Audio: voiced tone bursts ("words") at known times. Provider messages:
 * Deepgram and Speechmatics finals for those words, timed relative to each
 * provider's first-sent sample exactly as the live hooks would see them, and
 * delivered on a plausible timeline. Sockets open late on purpose (Deepgram
 * 700 ms, Speechmatics 1300 ms) so the first word is spoken before either
 * provider receives audio — the "lost first words" case.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const id = process.argv[2] ?? "synthetic-smoke";
const dir = join(root, "recordings", id);
mkdirSync(dir, { recursive: true });

const SR = 16000;
const CHUNK = 4096;
const DUR = 10;
const words = [
  ["rain", 0.3, 0.7],
  ["in", 1.6, 1.8],
  ["spain", 1.9, 2.4],
  ["falls", 2.6, 3.1],
  ["mainly", 3.3, 3.8],
  ["on", 4.0, 4.2],
  ["the", 4.3, 4.45],
  ["plain", 4.5, 5.0],
];

// ── audio ──
const samples = new Float32Array(SR * DUR);
for (const [, s, e] of words) {
  for (let i = Math.floor(s * SR); i < Math.floor(e * SR); i++) {
    const t = i / SR;
    const env = Math.min(1, (t - s) / 0.02, (e - t) / 0.02);
    samples[i] = env * 0.3 * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 700 * t) + 0.3 * Math.sin(2 * Math.PI * 1200 * t)) / 1.8;
  }
}
const wav = Buffer.alloc(44 + samples.length * 2);
wav.write("RIFF", 0);
wav.writeUInt32LE(36 + samples.length * 2, 4);
wav.write("WAVE", 8);
wav.write("fmt ", 12);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(SR, 24);
wav.writeUInt32LE(SR * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(samples.length * 2, 40);
for (let i = 0; i < samples.length; i++) wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 0x7fff), 44 + i * 2);
writeFileSync(join(dir, "audio.wav"), wav);

// ── timeline ──
const firstChunkAfter = (ms) => Math.ceil(((ms / 1000) * SR) / CHUNK) * CHUNK;
const dgOpen = 700;
const smOpen = 1100;
const smReady = 1300;
const S0 = { deepgram: firstChunkAfter(dgOpen), speechmatics: firstChunkAfter(smReady) };
const lines = [];
const L = (t, k, data = {}) => lines.push({ t, a: Math.floor((t / 1000) * SR), k, ...data });
L(0, "begin", { mode: "free", sessionId: "session-synth", info: { topic: "Synthetic" } });
L(5, "ws.speechmatics.connect");
L(5, "ws.deepgram.connect");
L(40, "mic.first-pcm", { workletT: 0.1, sampleRate: SR, chunk: CHUNK });
L(300, "ws.deepgram.create");
L(600, "ws.speechmatics.create");
L(dgOpen, "ws.deepgram.open");
L(smOpen, "ws.speechmatics.open");
L(smReady, "ws.speechmatics.msg", { m: { message: "RecognitionStarted", id: "synthetic" } });
for (const p of ["deepgram", "speechmatics"]) L(Math.round((S0[p] / SR) * 1000), "sent.first", { provider: p, sample: S0[p] });
for (const [w, s, e] of words) {
  const arrive = Math.round((e + 0.45) * 1000);
  const dgS0 = S0.deepgram / SR;
  if (s >= dgS0) {
    L(arrive, "ws.deepgram.msg", {
      m: {
        type: "Results",
        is_final: true,
        start: +(s - dgS0).toFixed(3),
        duration: +(e - s).toFixed(3),
        channel: { alternatives: [{ transcript: w, words: [{ word: w, punctuated_word: w, start: +(s - dgS0).toFixed(3), end: +(e - dgS0).toFixed(3), confidence: 0.95 }] }] },
      },
    });
  }
  const smS0 = S0.speechmatics / SR;
  if (s >= smS0) {
    L(arrive + 120, "ws.speechmatics.msg", {
      m: {
        message: "AddTranscript",
        metadata: { start_time: +(s - smS0).toFixed(3), end_time: +(e - smS0).toFixed(3), transcript: w },
        results: [{ type: "word", start_time: +(s - smS0).toFixed(3), end_time: +(e - smS0).toFixed(3), alternatives: [{ content: w, confidence: 0.95 }] }],
      },
    });
  }
}
const stop = 8000;
L(stop, "end", { reason: "stop" });
lines.sort((a, b) => a.t - b.t);
writeFileSync(join(dir, "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
writeFileSync(
  join(dir, "meta.json"),
  JSON.stringify(
    {
      id,
      runId: null,
      mode: "free",
      info: { topic: "Synthetic", sessionId: "session-synth" },
      sampleRate: SR,
      samples: samples.length,
      durationSec: DUR,
      firstSentSample: S0,
      synthetic: true,
      truth: words.map(([w, s, e]) => ({ word: w, start: s, end: e })),
      version: 1,
    },
    null,
    2
  )
);
console.log(`Wrote recordings/${id}/ (first word "rain" at 0.3 s; Deepgram first-sent ${S0.deepgram / SR}s, Speechmatics ${S0.speechmatics / SR}s)`);
