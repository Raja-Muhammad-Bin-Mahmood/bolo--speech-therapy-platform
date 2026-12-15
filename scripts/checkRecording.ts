/**
 * BOLO — check a debug recording (and its replays) against ground truth.
 *
 *   npm run check:rec -- [<id>|latest] [--script T1..T10] [--run <replayRun>] [--verbatim elevenlabs]
 *
 * Prints the timing facts (what each provider heard, clock offsets), then:
 *   --script  records which test script was read (test.json). The answer
 *             key no longer comes from here: see below.
 *   labels    scores the app's moments against the automatic answer key,
 *             recordings/<id>/autolabels.json (`npm run score:verbatim --
 *             --write`: script events timed from verbatim words, natural
 *             stammers where 2+ sources agree, the user's own answers win;
 *             unsure spots count neither way). Falls back to labels.json
 *             when a recording has no autolabels.json.
 * --run evaluates the app output of a replay run instead of the live one.
 * --verbatim scores the full after-Stop review: live lanes + the verbatim
 * pass (the saved bake-off words stand in for the edge function).
 * Offline: reads files only.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appTokens, eventOrigin, labelsFromAuto, parseLines, providerWords, recTiming, type AutoLabels, type Labels, type RecMeta } from "../src/lib/debug/recordingModel";
import { afterStopMoments, appMoments, countBy, evaluateLabels, liveMomentIds, normWord } from "../src/lib/debug/evaluate";
import { cleanScript, testScript } from "../src/lib/debug/testScripts";
import { passTuning, wavSamples } from "../src/lib/passAcoustics";
import { verbatimTuning } from "../src/lib/verbatimEvents";
import { momentTuning } from "../src/lib/sessionMoments";
import { alignScript, momentsOnScript, type SpokenWord } from "../src/lib/scriptAlign";
import { scriptWordMatches } from "../src/lib/scriptWordMatch";

const root = process.cwd();
const recRoot = join(root, "recordings");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

// --tune '{"blockMinSec":2}': try rule thresholds (scripts/tunePass.mjs)
const tune = flag("--tune");
if (tune)
  for (const [k, v] of Object.entries(JSON.parse(tune) as Record<string, number | boolean | null>)) {
    const value = v === null ? Infinity : v; // JSON has no Infinity: null = off
    if (k in passTuning) (passTuning as Record<string, unknown>)[k] = value;
    else if (k in verbatimTuning) (verbatimTuning as Record<string, unknown>)[k] = value;
    else if (k in momentTuning) (momentTuning as Record<string, unknown>)[k] = value;
    else throw new Error(`--tune: unknown setting ${k}`);
  }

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
const liveMoments = appMoments(appLines, appTiming);
// --verbatim <elevenlabs|assemblyai>: score the full after-Stop review (live
// lanes + the verbatim pass), using the saved bake-off words as the pass.
const passProvider = flag("--verbatim");
const passFile = passProvider ? join(dir, "verbatim", `${passProvider}.words.json`) : null;
if (passFile && !existsSync(passFile)) throw new Error(`no ${passProvider} verbatim words for ${id} (npm run bakeoff first)`);
// The acoustic rules need the audio: the recording's own WAV (a replay
// plays the same file). --no-pass-acoustics scores without them.
const passAudio = passFile && !args.includes("--no-pass-acoustics") ? wavSamples(new Uint8Array(readFileSync(join(dir, "audio.wav")))) ?? undefined : undefined;
const moments = passFile ? afterStopMoments(appLines, appTiming, JSON.parse(readFileSync(passFile, "utf8")), passAudio) : liveMoments;

const f = (x: number | null | undefined, d = 2) => (x == null ? "—" : x.toFixed(d));
console.log(`Recording ${id} (${meta.mode}, ${f(meta.durationSec, 1)} s)${run ? ` · app output from replay ${run}` : ""} · scoring ${passProvider ? `after Stop (live + ${passProvider} verbatim pass)` : "live only"}`);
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
const autoPath = join(dir, "autolabels.json");
if (scriptId) {
  const script = testScript(scriptId);
  if (!script) throw new Error(`unknown script ${scriptId}`);
  writeFileSync(join(dir, "test.json"), JSON.stringify({ script: script.id }, null, 2));
  console.log(`  test.json: ${script.id}. Answer key: npm run -s score:verbatim -- --write (needs the verbatim words)`);
}
const auto = existsSync(autoPath) ? (JSON.parse(readFileSync(autoPath, "utf8")) as AutoLabels) : null;
const truth: Labels | null = auto ? labelsFromAuto(auto) : existsSync(labelsPath) ? (JSON.parse(readFileSync(labelsPath, "utf8")) as Labels) : null;
console.log(`  answer key: ${auto ? `autolabels.json (${auto.script ? `script ${auto.script}` : "free speech"})` : truth ? "labels.json (no autolabels.json yet)" : "none"}`);

// Stable ids (Phase 2): how many moments the live view showed at Stop kept
// their id in the review.
const liveIds = liveMomentIds(appLines);
const reviewIds = new Set(liveMoments.map((m) => m.id).filter((x): x is string => !!x));
const idsKept = liveIds && reviewIds.size > 0 ? { live: liveIds.size, kept: [...liveIds].filter((x) => reviewIds.has(x)).length } : null;
if (idsKept) {
  const lost = [...liveIds!].filter((x) => !reviewIds.has(x));
  console.log(`  moment ids: ${idsKept.kept}/${idsKept.live} live moments kept their id in the review${lost.length ? ` (changed: ${lost.join(", ")})` : ""}`);
}

// ── Script Mode alignment (Phase 4) ──────────────────────────────────────
// For a scripted reading, lay the words onto the passage as Script Mode
// would: live (Deepgram finals + Speechmatics-only words, merged the way
// lib/finalChunks does) and after Stop (the verbatim pass's words). The
// reader read the whole script, so any script word marked skipped or
// uncertain is a false miss; each scripted stammer must sit on its word.
// "before" replays the old greedy matcher (arrival order, lookahead 3).
let scriptCheck: Record<string, unknown> | null = null;
const scriptDef = auto?.script ? testScript(auto.script) : null;
if (scriptDef) {
  // the clean script a reader sees (no cues, no scripted stammers); the
  // answer key's word indices move onto it
  const clean = cleanScript(scriptDef);
  const tokens = clean.words;
  const dgW = runWords.deepgram.map((w) => ({ text: w.text, start: w.start, end: w.end }));
  const smOnly = runWords.speechmatics
    .filter((w) => !runWords.deepgram.some((d) => Math.min(w.end, d.end) - Math.max(w.start, d.start) > 0.05))
    .map((w) => ({ text: w.text, start: w.start, end: w.end }));
  const merged: SpokenWord[] = [...dgW, ...smOnly]; // arrival order of the old merge
  const greedyMisses = (() => {
    const FILL = new Set(["um", "uh", "ah", "er", "hmm", "mm", "hm"]);
    const n = (x: string) => x.toLowerCase().replace(/[^a-z0-9']/g, "");
    const state: string[] = tokens.map(() => "unread");
    let at = 0;
    let prev: string | null = null;
    for (const w of merged) {
      const sp = n(w.text);
      if (!sp || FILL.has(sp) || w.text.includes("-") || (prev && n(prev) === sp)) continue;
      prev = w.text;
      if (at < tokens.length && scriptWordMatches(w.text, tokens[at])) {
        state[at++] = "read";
        continue;
      }
      for (let k = 1; k <= 3 && at + k < tokens.length; k++)
        if (scriptWordMatches(w.text, tokens[at + k])) {
          for (let s2 = 0; s2 < k; s2++) state[at + s2] = "skipped";
          state[at + k] = "read";
          at += k + 1;
          break;
        }
    }
    return state.slice(0, Math.max(0, state.lastIndexOf("read") + 1)).filter((x) => x === "skipped").length;
  })();
  const live = alignScript(tokens, merged);
  const keyAll = (auto?.events ?? [])
    .filter((e) => (e as { origin?: string }).origin === "script" && (e as { word?: number }).word != null)
    .map((e) => ({ ...e, word: clean.wordMap[(e as { word: number }).word] ?? null }));
  // a scripted "um" has no script word: it must be heard as a filler
  const keyFillers = keyAll.filter((e) => e.type === "interjection").length;
  const keyEvents = keyAll.filter((e) => e.type !== "interjection" && e.word != null) as unknown as { type: string; word: number }[];
  let after: ReturnType<typeof alignScript> | null = null;
  if (passFile) {
    const off = appTiming.sessionToAudio ?? 0;
    after = alignScript(tokens, (JSON.parse(readFileSync(passFile, "utf8")) as SpokenWord[]).map((w) => ({ ...w, start: w.start - off, end: w.end - off })), { final: true });
  }
  // live: a red "skipped" is a false miss (uncertain is shown as uncertain);
  // after Stop: any word not read is
  const misses = (a: ReturnType<typeof alignScript>) => a.script.slice(0, a.frontier).filter((x) => x.state === "skipped" || (a === after && x.state === "uncertain")).length;
  // a scripted interjection ("um" written in the script) is read as its word;
  // every other scripted stammer must leave a stammer on its script word
  // the after-Stop moments (the review's markers) laid onto the script, as
  // the Script Review does (session time)
  const offT = appTiming.sessionToAudio ?? 0;
  const placed = after
    ? momentsOnScript(
        after,
        moments
          .filter((x) => x.category !== "pause" && x.category !== "interjection")
          .map((x) => ({ ...x, anchor: x.source === "token" ? ("word" as const) : ("gap" as const), start: x.start - offT, end: x.end - offT, wordStart: x.start - offT, wordEnd: x.end - offT }))
      )
    : null;
  const landed = (e: (typeof keyEvents)[number]) => (placed?.onWord[e.word]?.length ?? 0) > 0;
  const onWord = after ? keyEvents.filter((e) => landed(e)).length + Math.min(keyFillers, after.stutterLike.fillers) : null;
  const liveMissed = live.script.slice(0, live.frontier).map((x, i) => (x.state === "skipped" || x.state === "uncertain" ? `${tokens[i]}(#${i})` : "")).filter(Boolean);
  scriptCheck = {
    script: scriptDef.id,
    words: tokens.length,
    greedyFalseMisses: greedyMisses,
    liveFalseMisses: misses(live),
    liveUncertain: live.deviations.uncertain,
    liveMissed,
    liveRead: live.script.filter((x) => x.state === "read").length,
    afterFalseMisses: after ? misses(after) : null,
    afterRead: after ? after.script.filter((x) => x.state === "read").length : null,
    stammersOnWord: onWord,
    stammerWordsMarked: placed ? placed.onWord.filter((x) => x.length).length : null,
    scriptedStammers: keyEvents.length + keyFillers,
    afterDeviations: after?.deviations ?? null,
  };
  console.log("");
  console.log(
    `SCRIPT ${scriptDef.id}: ${tokens.length} words · false misses: old matcher ${greedyMisses}, live ${misses(live)} (${live.deviations.uncertain} shown uncertain)` +
      (after ? `, after Stop ${misses(after)} · scripted stammers on their script word ${onWord}/${keyEvents.length + keyFillers}` : "")
  );
  if (liveMissed.length) console.log(`  live misses: ${liveMissed.join(" ")}`);
  if (after)
    for (const e of keyEvents) {
      const k = e.word;
      console.log(`  ${e.type} on "${tokens[k]}" (#${k}): ${after.script[k]?.state}${placed?.onWord[k]?.length ? ` + ${placed.onWord[k].map((x) => x.category).join(",")}` : ""}${landed(e) ? "" : "  ← not on its word"}`);
    }
}

if (truth) {
  const labels = truth;
  const r = evaluateLabels(labels, moments, pw.deepgram.length || pw.speechmatics.length);
  const expected = r.hits.length + r.misses.length;
  const right = r.hits.filter((h) => h.placement === "right").length;
  const pass = r.misses.length === 0 && r.falseAlarms.length === 0 && right === r.hits.length;
  const name = auto?.script ?? (scriptId ? testScript(scriptId)!.id : (JSON.parse(existsSync(join(dir, "test.json")) ? readFileSync(join(dir, "test.json"), "utf8") : "{}").script ?? id));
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
  for (const m of r.falseAlarms) console.log(`  FA   ${m.source}:${m.raw} ${f(m.start)}–${f(m.end)} s${m.word ? ` on "${m.word}"` : ""}${m.certainty === "possible" ? "  (shown as possible)" : ""}`);
  const faPossible = r.falseAlarms.filter((m) => m.certainty === "possible").length;
  if (r.falseAlarms.length) console.log(`  false alarms: ${r.falseAlarms.length - faPossible} drawn as likely, ${faPossible} as possible`);
  // One machine-readable line for before → after tables (scripts/compareRuns.mjs).
  console.log(
    "JSON " +
      JSON.stringify({
        id,
        run: run ?? null,
        scored: passProvider ? `after-stop:${passProvider}` : "live",
        scriptCheck,
        test: name,
        invalid,
        expected,
        found: r.hits.length,
        right,
        falseAlarms: r.falseAlarms.length,
        falseAlarmsPossible: r.falseAlarms.filter((m) => m.certainty === "possible").length,
        byType: (() => {
          // user-facing groups: blocks, prolongations, repetitions, fillers, restarts
          const g = (c: string) => (c === "sound_repetition" || c === "word_repetition" || c === "phrase_repetition" || c === "repetition" ? "repetition" : c === "interjection" || c === "filler" ? "filler" : c === "revision" ? "restart" : c);
          const t: Record<string, { expected: number; found: number; right: number; fa: number }> = {};
          const at = (k: string) => (t[k] ??= { expected: 0, found: 0, right: 0, fa: 0 });
          for (const h of r.hits) { const x = at(g(h.expected.type)); x.expected++; x.found++; if (h.placement === "right") x.right++; }
          for (const m of r.misses) at(g(m.type)).expected++;
          for (const m of r.falseAlarms) at(g(m.category)).fa++;
          return t;
        })(),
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
