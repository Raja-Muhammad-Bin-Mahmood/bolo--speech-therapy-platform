#!/usr/bin/env node
/**
 * Leave-one-out tuning of the after-Stop rules (src/lib/passAcoustics.ts
 * passTuning, src/lib/verbatimEvents.ts verbatimTuning).
 *
 *   node scripts/tunePass.mjs            # report only
 *
 * Every recording with saved ElevenLabs words and an answer key is scored by
 * check:rec (after Stop, offline: no provider calls) once per rule value,
 * with the other rules at their defaults. Then, for each recording in turn,
 * each rule's value is chosen on the OTHER recordings only, and the left-out
 * recording is scored with that combination: the totals say how the rules
 * do on takes they were not tuned on. Finally the value each rule gets on
 * all recordings is printed (copy it into passTuning / verbatimTuning).
 *
 * Score of a setting on a set of recordings: hits on the right word/gap
 * + 0.5 × hits on the wrong word − false alarms, all types.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const BUNDLE = "node_modules/.cache/bolo-tests/check-recording.mjs";
execFileSync(process.execPath, ["node_modules/esbuild/bin/esbuild", "scripts/checkRecording.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${BUNDLE}`, "--log-level=warning"], { stdio: "inherit" });

const recs = readdirSync(join(root, "recordings")).filter(
  (d) => existsSync(join(root, "recordings", d, "verbatim", "elevenlabs.words.json")) && existsSync(join(root, "recordings", d, "autolabels.json"))
);

/** one rule at a time; the first value is today's default. A rule whose
 *  settings only matter together is one dimension of setting groups. */
const GRID1 = {
  blockMinSec: [3, 2.5, 2, 1.5, 1.25],
  prolongMinSec: [0.5, 0.7, 0.9],
  prolongLeadGapSec: [0, 0.1, 0.2],
  prolongDipSec: [0, 0.06, 0.1],
  heldOnsetSec: [1.2, null, 1.0, 0.8],
  heldLeadInSec: [1.5, 0, 3],
  restartFromPhraseStart: [true, false],
  restartNeedsSupport: [true, false],
  blockAfterFunctionSec: [2.5, null, 2, 1.9, 1.8, 1.5, 1.2],
  blockBurstGapSec: [null, 2.5, 2, 1.5, 1.2],
  blockFunctionExtra: [false, true],
  sameCutOffJoinSec: [6, 3],
};
const GRID = Object.fromEntries(Object.entries(GRID1).map(([k, vals]) => [k, vals.map((v, i) => (i === 0 ? {} : { [k]: v }))]));
GRID.hiss = [{}, { hissMinSec: null }];
for (const hissMinSec of [1.0, 0.8, 0.6, 0.4])
  for (const hissGapSec of [0.15, 0.3, 0.5])
    for (const hissZcr of [0.3, 0.35, 0.4]) if (!(hissMinSec === 1 && hissGapSec === 0.5 && hissZcr === 0.3)) GRID.hiss.push({ hissMinSec, hissGapSec, hissZcr });
const TYPES = ["block", "prolongation", "restart", "repetition", "filler"];

function runOne(id, tune) {
  return new Promise((resolve, reject) => {
    const args = [BUNDLE, id, "--verbatim", "elevenlabs"];
    if (tune && Object.keys(tune).length) args.push("--tune", JSON.stringify(tune));
    const p = spawn(process.execPath, args, { cwd: root });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("JSON "));
      if (!line) return reject(new Error(`${id} ${JSON.stringify(tune)}: no result (exit ${code})\n${out.slice(-600)}`));
      resolve(JSON.parse(line.slice(5)));
    });
  });
}

async function pool(jobs, n = 6) {
  const out = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < jobs.length) {
        const k = next++;
        out[k] = await jobs[k]();
      }
    })
  );
  return out;
}

const key = (tune) => JSON.stringify(tune);
const cache = new Map();
async function evalAll(tunes, ids) {
  const jobs = [];
  for (const t of tunes)
    for (const id of ids) {
      const k = key(t) + "|" + id;
      if (!cache.has(k)) {
        cache.set(k, null);
        jobs.push(async () => cache.set(k, await runOne(id, t)));
      }
    }
  await pool(jobs);
}
const res = (t, id) => cache.get(key(t) + "|" + id);
const score = (r) => r.right + 0.5 * (r.found - r.right) - r.falseAlarms;

// 1. every value of every rule, others at default
const singles = [{}];
for (const opts of Object.values(GRID)) for (const o of opts.slice(1)) singles.push(o);
console.log(`${recs.length} recordings × ${singles.length} settings…`);
await evalAll(singles, recs);

const choose = (ids) => {
  const pick = {};
  for (const opts of Object.values(GRID)) {
    let best = opts[0];
    let bestScore = ids.reduce((s, id) => s + score(res({}, id)), 0);
    for (const o of opts.slice(1)) {
      const s = ids.reduce((a, id) => a + score(res(o, id)), 0);
      if (s > bestScore + 1e-9) {
        best = o;
        bestScore = s;
      }
    }
    Object.assign(pick, best);
  }
  return pick;
};

// 2. leave one out
const folds = recs.map((id) => ({ id, pick: choose(recs.filter((x) => x !== id)) }));
await evalAll(folds.map((f) => f.pick), recs);
const looRes = folds.map((f) => ({ id: f.id, pick: f.pick, r: res(f.pick, f.id) }));

const totals = (rows) => {
  const t = Object.fromEntries(TYPES.map((x) => [x, { expected: 0, found: 0, right: 0, fa: 0 }]));
  for (const r of rows)
    for (const [k, v] of Object.entries(r.byType ?? {})) {
      const x = (t[k] ??= { expected: 0, found: 0, right: 0, fa: 0 });
      for (const f of ["expected", "found", "right", "fa"]) x[f] += v[f];
    }
  return t;
};
// --baseline '{...}': the "before" column (default: today's settings)
const bi = process.argv.indexOf("--baseline");
const BASE = bi > 0 ? JSON.parse(process.argv[bi + 1]) : {};
await evalAll([BASE], recs);
const before = totals(recs.map((id) => res(BASE, id)));
const loo = totals(looRes.map((x) => x.r));
console.log(`\nPer type, all recordings: ${bi > 0 ? "baseline " + JSON.stringify(BASE) : "today's rules"} → leave-one-out (each take scored with rules chosen on the others)`);
console.log("| Type | Found (right) / expected, before | after (LOO) | False alarms, before | after (LOO) |");
console.log("|---|---|---|---|---|");
for (const k of Object.keys(before))
  console.log(`| ${k} | ${before[k].found} (${before[k].right}) / ${before[k].expected} | ${loo[k].found} (${loo[k].right}) / ${loo[k].expected} | ${before[k].fa} | ${loo[k].fa} |`);
console.log("\nPer recording (LOO):");
for (const x of looRes) {
  const b = res(BASE, x.id);
  console.log(`  ${b.test.padEnd(5)} ${x.id}: found ${b.found}→${x.r.found}/${b.expected}, right ${b.right}→${x.r.right}, FA ${b.falseAlarms}→${x.r.falseAlarms}   rules: ${JSON.stringify(x.pick)}`);
}
const all = choose(recs);
console.log(`\nChosen on all recordings: ${JSON.stringify(all)}`);
const agree = Object.entries(all).map(([k, v]) => `${k}=${v} in ${folds.filter((f) => f.pick[k] === v).length}/${folds.length} folds`);
const verdicts = folds.map((f) => JSON.stringify(f.pick));
console.log(`Stable across folds: ${agree.join(", ") || "(no change)"}`);

if (process.argv.includes("--detail")) {
  console.log("\nWhat each setting changes (vs today), recordings that change only: Δright / Δfound / ΔFA, per type");
  for (const t of singles.slice(1)) {
    const rows = [];
    for (const id of recs) {
      const a = res({}, id), b = res(t, id);
      if (a.right === b.right && a.found === b.found && a.falseAlarms === b.falseAlarms) continue;
      const types = [...new Set([...Object.keys(a.byType), ...Object.keys(b.byType)])]
        .map((k) => { const x = a.byType[k] ?? { right: 0, found: 0, fa: 0 }, y = b.byType[k] ?? { right: 0, found: 0, fa: 0 }; const d = [y.right - x.right, y.found - x.found, y.fa - x.fa]; return d.some(Boolean) ? `${k} ${d.map((n) => (n > 0 ? "+" + n : n)).join("/")}` : null; })
        .filter(Boolean);
      rows.push(`${a.test}(${id.slice(5, 16)}): ${types.join(", ")}`);
    }
    const s = recs.reduce((acc, id) => acc + score(res(t, id)) - score(res({}, id)), 0);
    console.log(`  ${JSON.stringify(t)} score ${s >= 0 ? "+" : ""}${s}: ${rows.join(" | ") || "no change"}`);
  }
}
