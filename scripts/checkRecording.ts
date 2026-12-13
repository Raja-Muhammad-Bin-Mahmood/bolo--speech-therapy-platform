/**
 * BOLO — check a debug recording (and its replays) against ground truth.
 *
 *   npm run check:rec -- [<id>|latest] [--script T1..T10] [--run <replayRun>]
 *
 * Prints the timing facts (what each provider heard, clock offsets), then:
 *   --script  pre-fills recordings/<id>/labels.json from the test script
 *             (only if there are no labels yet, or they were pre-filled
 *             before) and gives a one-line verdict against its Expect line.
 *   labels    if labels.json exists, scores the app's moments against it.
 * --run evaluates the app output of a replay run instead of the live one.
 * Offline: reads files only.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appTokens, eventOrigin, parseLines, providerWords, recTiming, type Labels, type RecMeta } from "../src/lib/debug/recordingModel";
import { appMoments, countBy, evaluateLabels, liveMomentIds, normWord, prefillLabels, truthWords } from "../src/lib/debug/evaluate";
import { testScript } from "../src/lib/debug/testScripts";

const root = process.cwd();
const recRoot = join(root, "recordings");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

let id = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "latest";
if (id === "latest") {
  const ids = readdirSync(recRoot).filter((d) => existsSync(join(recRoot, d, "audio.wav")) && !d.startsWith("synthetic"));
  id = ids.sort().at(-1)!;
}
const dir = join(recRoot, id);
const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as RecMeta;
const lines = parseLines(readFileSync(join(dir, "events.jsonl"), "utf8"));
const timing = recTiming(meta, lines);
const pw = providerWords(meta, lines, timing);

const run = flag("--run");
const appLines = run ? parseLines(readFileSync(join(dir, "replays", run, "events.jsonl"), "utf8")) : lines;
const appMeta = run ? (JSON.parse(readFileSync(join(dir, "replays", run, "meta.json"), "utf8")) as RecMeta) : meta;
const appTiming = run ? recTiming(appMeta, appLines) : timing;
const moments = appMoments(appLines, appTiming);

const f = (x: number | null | undefined, d = 2) => (x == null ? "—" : x.toFixed(d));
console.log(`Recording ${id} (${meta.mode}, ${f(meta.durationSec, 1)} s)${run ? ` · app output from replay ${run}` : ""}`);
// Timing of the app run being judged: the original session, or a replay run.
const sm0 = appTiming.providerT0.speechmatics;
const dg0 = appTiming.providerT0.deepgram;
// Placement error, measured end to end: where the app drew each provider's
// words (review tokens, audio time) vs where that provider put them (its own
// messages, audio time). Median over words matched by text within ±1 s.
const runWords = providerWords(appMeta, appLines, appTiming);
// Every token the live transcript ever held (tap diffs, last version per id)
// — Speechmatics tokens are mostly replaced by Deepgram ones before the review.
const liveToks = new Map<string, { text: string; start: number; source: string }>();
for (const l of appLines) {
  if (l.k !== "tap.tokens") continue;
  for (const c of l.changed ?? []) {
    const v = c.v;
    if (v && typeof v.startTimeMs === "number")
      liveToks.set(String(c.key), { text: String(v.word ?? ""), start: v.startTimeMs / 1000 + (appTiming.sessionToAudio ?? 0), source: String(v.source ?? "") });
  }
}
const toks = liveToks.size > 0 ? [...liveToks.values()] : appTokens(appLines, appTiming);
function measuredOffsetMs(provider: "deepgram" | "speechmatics"): number | null {
  const diffs: number[] = [];
  for (const t of toks) {
    if (t.source !== provider) continue;
    const n = normWord(t.text);
    if (!n) continue;
    let best: number | null = null;
    for (const w of runWords[provider]) {
      if (normWord(w.text) !== n) continue;
      const d = t.start - w.start;
      if (Math.abs(d) <= 1 && (best == null || Math.abs(d) < Math.abs(best))) best = d;
    }
    if (best != null) diffs.push(best);
  }
  if (diffs.length < 3) return null;
  diffs.sort((a, b) => a - b);
  return Math.round(diffs[Math.floor(diffs.length / 2)] * 1000);
}
const smOffsetMs = measuredOffsetMs("speechmatics");
const dgOffsetMs = measuredOffsetMs("deepgram");
console.log(
  `  provider audio starts: Speechmatics ${f(sm0)} s, Deepgram ${f(dg0)} s (audio before that was never sent) · app clock pin ${f(appTiming.pinAudio)} s`
);
console.log(
  `  app placement error (measured on the live tokens): Speechmatics words ${smOffsetMs != null ? `${smOffsetMs} ms` : "—"}, Deepgram words ${dgOffsetMs != null ? `${dgOffsetMs} ms` : "—"} (negative = drawn early)`
);
console.log(`  heard: Deepgram ${pw.deepgram.length} words, Speechmatics ${pw.speechmatics.length} words`);

// Session health: was this recording a fair test of the detector at all?
// token = connect → socket created (edge-function round trip); ready = socket usable;
// lag = how long after a word ended its Deepgram final arrived (audio clock).
const problems: string[] = [];
const health: string[] = [];
for (const p of ["deepgram", "speechmatics"] as const) {
  const connect = lines.find((l) => l.k === `ws.${p}.connect`)?.t;
  const create = lines.find((l) => l.k === `ws.${p}.create`)?.t;
  const ready = timing.socketOpenMs[p];
  const sent = meta.firstSentSample?.[p];
  const share = sent == null ? 0 : 1 - sent / (meta.samples || 1);
  health.push(`${p} token ${connect != null && create != null ? f((create - connect) / 1000, 1) : "—"} s, ready ${ready != null ? `${f(ready / 1000, 1)} s` : "never"}, ${Math.round(share * 100)}% of audio sent`);
  const dropped = lines.find((l) => l.k === `ws.${p}.close` && l.code === 1011);
  if (dropped) problems.push(`${p} timed out at ${f(dropped.a / timing.sr, 1)} s (no audio reached it for ~10 s: upload stall)`);
  if (sent == null) problems.push(`${p} never received audio`);
  else if (share < 0.75) problems.push(`${p} missed the first ${f(sent / timing.sr, 1)} s`);
}
const lags: number[] = [];
const dg0Orig = timing.providerT0.deepgram;
if (dg0Orig != null)
  for (const l of lines) {
    const ws = l.k === "ws.deepgram.msg" && l.m?.is_final ? l.m.channel?.alternatives?.[0]?.words : null;
    if (ws?.length) lags.push(l.a / timing.sr - (dg0Orig + ws.at(-1).end));
  }
lags.sort((a, b) => a - b);
const lagMed = lags.length ? lags[Math.floor(lags.length / 2)] : null;
const lagMax = lags.length ? lags.at(-1)! : null;
health.push(`Deepgram final lag median ${f(lagMed, 1)} s, max ${f(lagMax, 1)} s`);
if (lagMax != null && lagMax > 4) problems.push(`transcripts arrived up to ${f(lagMax, 1)} s late (slow network)`);
console.log(`  health: ${health.join(" · ")}`);
const invalid = problems.length > 0;
if (invalid) console.log(`  INVALID TEST: ${problems.join("; ")}`);
console.log(`  app markers: ${countBy(moments, (m) => `${m.source}:${m.raw}`)}`);

const scriptId = flag("--script");
const labelsPath = join(dir, "labels.json");
if (scriptId) {
  const script = testScript(scriptId);
  if (!script) throw new Error(`unknown script ${scriptId}`);
  writeFileSync(join(dir, "test.json"), JSON.stringify({ script: script.id }, null, 2));
  const prov = pw.deepgram.length ? pw.deepgram : pw.speechmatics;
  const words = truthWords(script, prov, meta.durationSec);
  const existing = existsSync(labelsPath) ? (JSON.parse(readFileSync(labelsPath, "utf8")) as Labels & { prefilledFrom?: string }) : null;
  // Never overwrite the user's own work: candidates, confirmed natural
  // stammers and rejections live in the same file (Phase 3).
  const ownWork = existing?.events.some((e) => e.status != null || eventOrigin(e) === "natural");
  if (!existing || (existing.prefilledFrom && !ownWork)) {
    writeFileSync(labelsPath, JSON.stringify(prefillLabels(id, script, words), null, 2));
    console.log(`  labels.json pre-filled from ${script.id}; words not heard by the provider (times guessed): ${words.filter((w) => w.guessed).map((w) => w.text).join(", ") || "none"}`);
  } else {
    console.log("  labels.json already edited by hand — kept as is");
  }
}

// Stable ids (Phase 2): how many moments the live view showed at Stop kept
// their id in the review.
const liveIds = liveMomentIds(appLines);
const reviewIds = new Set(moments.map((m) => m.id).filter((x): x is string => !!x));
const idsKept = liveIds && reviewIds.size > 0 ? { live: liveIds.size, kept: [...liveIds].filter((x) => reviewIds.has(x)).length } : null;
if (idsKept) {
  const lost = [...liveIds!].filter((x) => !reviewIds.has(x));
  console.log(`  moment ids: ${idsKept.kept}/${idsKept.live} live moments kept their id in the review${lost.length ? ` (changed: ${lost.join(", ")})` : ""}`);
}

if (existsSync(labelsPath)) {
  const labels = JSON.parse(readFileSync(labelsPath, "utf8")) as Labels;
  const r = evaluateLabels(labels, moments, pw.deepgram.length || pw.speechmatics.length);
  const expected = r.hits.length + r.misses.length;
  const right = r.hits.filter((h) => h.placement === "right").length;
  const pass = r.misses.length === 0 && r.falseAlarms.length === 0 && right === r.hits.length;
  const name = scriptId ? testScript(scriptId)!.id : (JSON.parse(existsSync(join(dir, "test.json")) ? readFileSync(join(dir, "test.json"), "utf8") : "{}").script ?? id);
  console.log("");
  console.log(
    `RESULT ${name}: ${invalid ? "INVALID (re-record)" : pass ? "PASS" : "FAIL"} — found ${r.hits.length}/${expected} expected (${right} on the right word/gap), ` +
      `${r.falseAlarms.length} false alarms (${countBy(r.falseAlarms, (m) => m.category)}), ${r.pauseChips.length} pause chips, ` +
      `up to ${r.maxMarkersPerMoment} markers on one moment`
  );
  for (const h of r.hits)
    console.log(`  hit  ${h.expected.type} ${f(h.expected.start)}–${f(h.expected.end)} s by ${h.by.map((m) => `${m.source}:${m.raw}${m.word ? `("${m.word}")` : ""}`).join(" + ")}${h.placement === "wrong-word" ? "  ← wrong word" : ""}`);
  const nat = { hit: r.hits.filter((h) => eventOrigin(h.expected) === "natural"), miss: r.misses.filter((m) => eventOrigin(m) === "natural") };
  if (nat.hit.length + nat.miss.length)
    console.log(`  natural stammers (your own, confirmed): found ${nat.hit.length}/${nat.hit.length + nat.miss.length} (${nat.hit.filter((h) => h.placement === "right").length} on the right word/gap)`);
  for (const m of r.misses) console.log(`  miss ${m.type} ${f(m.start)}–${f(m.end)} s${m.word != null ? ` on "${labels.words[m.word]?.text}"` : " (gap)"}`);
  for (const m of r.falseAlarms) console.log(`  FA   ${m.source}:${m.raw} ${f(m.start)}–${f(m.end)} s${m.word ? ` on "${m.word}"` : ""}`);
  // One machine-readable line for before → after tables (scripts/compareRuns.mjs).
  console.log(
    "JSON " +
      JSON.stringify({
        id,
        run: run ?? null,
        test: name,
        invalid,
        expected,
        found: r.hits.length,
        right,
        falseAlarms: r.falseAlarms.length,
        falseAlarmsByType: r.falseAlarms.reduce<Record<string, number>>((a, m) => ((a[m.category] = (a[m.category] ?? 0) + 1), a), {}),
        idsKept: idsKept?.kept ?? null,
        idsLive: idsKept?.live ?? null,
        pauseChips: r.pauseChips.length,
        maxMarkers: r.maxMarkersPerMoment,
        startLostSec: Math.max(sm0 ?? 0, dg0 ?? 0),
        smStartSec: sm0,
        dgStartSec: dg0,
        smOffsetMs,
        dgOffsetMs,
      })
  );
}
