/**
 * verbatim-transcript edge function: the pure parts
 * (supabase/functions/_shared/verbatimTranscript.ts). No network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ELEVENLABS_FIELDS,
  MAX_AUDIO_BYTES,
  assemblyRequest,
  classifyUpstream,
  hasNonLatin,
  isZeroRetentionRefusal,
  parseAssemblyAI,
  parseElevenLabs,
  readWav,
} from "../supabase/functions/_shared/verbatimTranscript";
import { dailyLimitFor } from "../supabase/functions/_shared/guard";
import { encodeWav } from "../src/lib/debug/wav";

test("readWav accepts the app's 16 kHz mono WAV and rejects the rest", () => {
  const ok = readWav(encodeWav(new Float32Array(16000 * 2), 16000));
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(Math.round(ok.info.durationSec), 2);
  assert.equal(readWav(new Uint8Array(100)).ok, false);
  const short = readWav(encodeWav(new Float32Array(1000), 16000));
  assert.equal(short.ok, false);
  assert.ok(MAX_AUDIO_BYTES > 16000 * 2 * 600);
});

test("ElevenLabs words: spacing and audio events dropped, logprob → confidence", () => {
  const r = parseElevenLabs({
    transcription_id: "abc",
    words: [
      { text: "P-P-Paris", type: "word", start: 6.3, end: 9.8, logprob: -0.1 },
      { text: " ", type: "spacing", start: 9.8, end: 9.9 },
      { text: "(laughs)", type: "audio_event", start: 10, end: 11 },
    ],
  });
  assert.equal(r.transcriptionId, "abc");
  assert.equal(r.words.length, 1);
  assert.equal(r.words[0].text, "P-P-Paris");
  assert.ok(r.words[0].confidence! > 0.9);
});

test("AssemblyAI words are converted from ms; non-Latin script is detected", () => {
  const w = parseAssemblyAI({ words: [{ text: "b-", start: 3030, end: 3200, confidence: 0.5 }] });
  assert.deepEqual(w[0], { text: "b-", start: 3.03, end: 3.2, confidence: 0.5 });
  assert.equal(hasNonLatin([{ text: "Paris.", start: 0, end: 1 }, { text: "9", start: 1, end: 2 }, { text: "café", start: 2, end: 3 }]), false);
  assert.equal(hasNonLatin([{ text: "म", start: 0, end: 1 }]), true);
  assert.equal(hasNonLatin([{ text: "мама", start: 0, end: 1 }]), true);
});

test("requests force English and keep stutters", () => {
  const a = assemblyRequest("https://x");
  assert.equal(a.language_code, "en");
  assert.equal(a.disfluencies, true);
  assert.deepEqual(a.speech_models, ["assemblyai-stt-3-7"]);
  assert.equal(ELEVENLABS_FIELDS.language_code, "en");
  assert.equal(ELEVENLABS_FIELDS.no_verbatim, "false");
  assert.equal(ELEVENLABS_FIELDS.model_id, "scribe_v2");
});

test("zero-retention refusal and upstream classes", () => {
  assert.ok(isZeroRetentionRefusal(403, '{"detail":"Zero retention mode is only available to enterprise customers"}'));
  assert.ok(!isZeroRetentionRefusal(401, '{"detail":"invalid api key"}'));
  assert.ok(!isZeroRetentionRefusal(500, "enable_logging"));
  assert.equal(classifyUpstream(null), "network");
  assert.equal(classifyUpstream(429), "provider-busy");
  assert.equal(classifyUpstream(503), "provider-down");
});

test("verbatim-transcript has its own daily limit", () => {
  assert.equal(dailyLimitFor("verbatim-transcript", () => undefined), 20);
  assert.equal(dailyLimitFor("verbatim-transcript", (n) => (n === "PROVIDER_DAILY_LIMIT_VERBATIM_TRANSCRIPT" ? "5" : undefined)), 5);
});
