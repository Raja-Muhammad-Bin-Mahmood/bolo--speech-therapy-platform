#!/usr/bin/env node
/**
 * BOLO — verbatim transcription bake-off (Phase 3). Sends the saved
 * recordings/<id>/audio.wav files to verbatim speech-to-text services and
 * saves their words next to the recording, for scripts/scoreVerbatim.ts.
 *
 *   node scripts/verbatimBakeoff.mjs                 # estimate only: no calls
 *   node scripts/verbatimBakeoff.mjs --check         # which keys are set; lists Gemini models (free call)
 *   node scripts/verbatimBakeoff.mjs --run [--only assemblyai,elevenlabs,gemini] [<id> ...]
 *   add --force to re-send a recording that already has a result (costs again)
 *
 * Keys come from .env.local (gitignored) and are never printed:
 *   ASSEMBLYAI_API_KEY   AssemblyAI STT-3.7, disfluencies: true, word times (ms)
 *   ELEVENLABS_API_KEY   ElevenLabs Scribe v2, verbatim (no_verbatim=false), word times (s)
 *   GEMINI_API_KEY       Gemini generateContent with a verbatim prompt
 *   GEMINI_MODEL         optional; default: the newest "flash" model the key lists
 *
 * Output: recordings/<id>/verbatim/<service>.raw.json (the response) and
 * <service>.words.json ([{ text, start, end, confidence }], seconds, audio time).
 * AssemblyAI transcripts are deleted from AssemblyAI after download.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RATES = {
  // USD per hour of audio (pre-recorded), Dec 2026 price pages
  assemblyai: 0.21,
  elevenlabs: 0.2,
  // Gemini: 32 input tokens/s at $0.75/1M; output ≈ 25 tokens per word at $3.75/1M, ~2.5 words/s
  gemini: 3600 * (32 * 0.75 + 2.5 * 25 * 3.75) / 1e6,
};
const SERVICES = Object.keys(RATES);
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const onlyArg = args.find((a, i) => args[i - 1] === "--only");
const only = onlyArg ? onlyArg.split(",") : SERVICES;
const ids0 = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--only");

function env() {
  const out = { ...process.env };
  if (existsSync(".env.local"))
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  return out;
}
const E = env();
const KEY = { assemblyai: E.ASSEMBLYAI_API_KEY, elevenlabs: E.ELEVENLABS_API_KEY, gemini: E.GEMINI_API_KEY };

const root = "recordings";
const ids = ids0.length
  ? ids0
  : readdirSync(root).filter((d) => !d.startsWith("synthetic") && existsSync(join(root, d, "audio.wav")) && existsSync(join(root, d, "meta.json")));
const dur = (id) => JSON.parse(readFileSync(join(root, id, "meta.json"), "utf8")).durationSec;
const done = (id, s) => existsSync(join(root, id, "verbatim", `${s}.words.json`));

// ── estimate ──
const totalSec = ids.reduce((a, id) => a + dur(id), 0);
console.log(`${ids.length} recordings, ${(totalSec / 60).toFixed(2)} min of audio`);
let total = 0;
for (const s of only) {
  const todo = ids.filter((id) => flag("--force") || !done(id, s));
  const sec = todo.reduce((a, id) => a + dur(id), 0);
  const usd = (sec / 3600) * RATES[s];
  total += usd;
  console.log(`  ${s.padEnd(11)} key ${KEY[s] ? "set" : "MISSING"} · ${todo.length} to send (${(sec / 60).toFixed(2)} min) · about $${usd.toFixed(3)}`);
}
console.log(`  total about $${total.toFixed(2)} (before free credits)`);

if (flag("--check") && KEY.gemini) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": KEY.gemini } });
  const j = await r.json();
  if (!r.ok) console.log(`  Gemini key check failed: HTTP ${r.status}`);
  else console.log("  Gemini models (generateContent): " + j.models.filter((m) => m.supportedGenerationMethods?.includes("generateContent")).map((m) => m.name.replace("models/", "")).join(", "));
}
if (!flag("--run")) {
  console.log("\nNothing sent. Add --run to send.");
  process.exit(0);
}

// ── services ──
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function assemblyai(wav) {
  const h = { authorization: KEY.assemblyai };
  const up = await fetch("https://api.assemblyai.com/v2/upload", { method: "POST", headers: h, body: wav });
  if (!up.ok) throw new Error(`upload HTTP ${up.status}: ${await up.text()}`);
  const { upload_url } = await up.json();
  const sub = await fetch("https://api.assemblyai.com/v2/transcript", {
    method: "POST",
    headers: { ...h, "content-type": "application/json" },
    body: JSON.stringify({ audio_url: upload_url, speech_models: ["assemblyai-stt-3-7"], disfluencies: true, language_code: "en" }),
  });
  if (!sub.ok) throw new Error(`submit HTTP ${sub.status}: ${await sub.text()}`);
  const { id } = await sub.json();
  let t;
  for (;;) {
    await sleep(3000);
    t = await (await fetch(`https://api.assemblyai.com/v2/transcript/${id}`, { headers: h })).json();
    if (t.status === "completed" || t.status === "error") break;
  }
  const del = await fetch(`https://api.assemblyai.com/v2/transcript/${id}`, { method: "DELETE", headers: h });
  console.log(`    AssemblyAI transcript ${del.ok ? "deleted" : `NOT deleted (HTTP ${del.status})`}`);
  if (t.status === "error") throw new Error(t.error);
  return { raw: t, words: (t.words ?? []).map((w) => ({ text: w.text, start: w.start / 1000, end: w.end / 1000, confidence: w.confidence ?? null })) };
}

async function elevenlabs(wav) {
  const fd = new FormData();
  fd.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
  fd.append("model_id", "scribe_v2");
  fd.append("timestamps_granularity", "word");
  fd.append("no_verbatim", "false");
  fd.append("language_code", "en");
  fd.append("tag_audio_events", "true");
  const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": KEY.elevenlabs }, body: fd });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  const j = await r.json();
  return {
    raw: j,
    words: (j.words ?? []).filter((w) => w.type === "word").map((w) => ({ text: w.text, start: w.start, end: w.end, confidence: w.logprob != null ? Math.exp(w.logprob) : null })),
  };
}

let geminiModel = E.GEMINI_MODEL;
async function pickGemini() {
  if (geminiModel) return geminiModel;
  const j = await (await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": KEY.gemini } })).json();
  const flash = (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => m.name.replace("models/", ""))
    .filter((n) => /flash/.test(n) && !/(live|tts|image|lite|audio-dialog|preview-tts)/.test(n))
    .sort()
    .reverse();
  if (!flash.length) throw new Error("no Gemini flash model listed for this key; set GEMINI_MODEL");
  geminiModel = flash[0];
  console.log(`    Gemini model: ${geminiModel}`);
  return geminiModel;
}

const GEMINI_PROMPT = `Transcribe this English recording VERBATIM, word by word, exactly as spoken. The speaker stammers.
Keep everything: repeated words ("we we we"), part-words and sound repetitions written as heard with hyphens ("p- p- passengers", "b-b-brother"),
stretched sounds as the word ("sssun" stays "sun"), fillers (um, uh), false starts and restarts. Do not correct, clean or summarise.
For every word give its start and end time in seconds from the start of the audio, as precisely as you can.`;

async function gemini(wav) {
  const model = await pickGemini();
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": KEY.gemini, "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: GEMINI_PROMPT }, { inline_data: { mime_type: "audio/wav", data: Buffer.from(wav).toString("base64") } }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: { words: { type: "ARRAY", items: { type: "OBJECT", properties: { text: { type: "STRING" }, start: { type: "NUMBER" }, end: { type: "NUMBER" } }, required: ["text", "start", "end"] } } },
          required: ["words"],
        },
      },
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  const j = await r.json();
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  const words = JSON.parse(text).words.map((w) => ({ text: w.text, start: w.start, end: w.end, confidence: null }));
  return { raw: { model, usageMetadata: j.usageMetadata, response: j }, words };
}

const RUN = { assemblyai, elevenlabs, gemini };
let failures = 0;
for (const s of only) {
  if (!KEY[s]) {
    console.log(`\n${s}: key missing in .env.local — skipped`);
    continue;
  }
  console.log(`\n${s}:`);
  for (const id of ids) {
    if (!flag("--force") && done(id, s)) {
      console.log(`  ${id}: already done — skipped`);
      continue;
    }
    const wav = readFileSync(join(root, id, "audio.wav"));
    try {
      const t0 = Date.now();
      const { raw, words } = await RUN[s](wav);
      const dir = join(root, id, "verbatim");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${s}.raw.json`), JSON.stringify(raw, null, 2));
      writeFileSync(join(dir, `${s}.words.json`), JSON.stringify(words, null, 2));
      console.log(`  ${id}: ${words.length} words in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) {
      failures++;
      console.log(`  ${id}: FAILED ${String(e.message ?? e).slice(0, 300)}`);
    }
  }
}
process.exit(failures ? 1 : 0);
