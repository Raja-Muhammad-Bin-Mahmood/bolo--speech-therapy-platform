#!/usr/bin/env node
/**
 * BOLO — regression tests from the user's own replayed recordings.
 *
 *   npm run test:recordings                 replay every recording in the baseline, check, compare
 *   npm run test:recordings -- --no-replay  only re-check the last regression run
 *   npm run test:recordings -- --update --repeat 3
 *                                           after an intended improvement: replay each recording 3 times and
 *                                           store the worst result as the baseline
 *
 * No provider calls: each recording is replayed from its saved WAV and saved
 * provider messages (scripts/replayRecording.mjs; needs `npm run dev` and the
 * installed Chrome). Expected outcomes come from each recording's automatic
 * answer key, autolabels.json (`npm run score:verbatim -- --write`), or
 * labels.json where there is none.
 *
 * What is scored is the full after-Stop review: the live lanes plus the
 * verbatim pass, with the saved ElevenLabs bake-off words standing in for the
 * verbatim-transcript edge function (check:rec --verbatim elevenlabs). Pass
 * --live-only to score the live lanes alone (the baseline records which).
 *
 * The baseline lives in recordings/regression.json, next to the recordings
 * (gitignored: the user's voice, transcripts and labels never leave this
 * laptop). A run FAILS when any recording gets worse than its baseline:
 *   - fewer expected events found, or fewer on the right word/gap;
 *   - more false alarms than the baseline allows (baseline + tolerance,
 *     because the DSP lane varies slightly between replays);
 *   - any start audio lost (> 0.1 s);
 *   - a live moment whose id changed in the review;
 *   - the replay marked INVALID.
 * It also prints each recording's label verdict (PASS means the detector
 * met the labels exactly); that is the target, not the regression bar.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const replay = !args.includes("--no-replay");
const update = args.includes("--update");
const repeatAt = args.indexOf("--repeat");
const repeat = repeatAt >= 0 ? Math.max(1, Number(args[repeatAt + 1]) || 1) : 1;
const RUN = "regression";
const BASE = "recordings/regression.json";
/** Replays of the same recording differ by up to one DSP event. */
const FA_TOLERANCE = 1;
const SCORED = args.includes("--live-only") ? "live" : "after-stop:elevenlabs";

const DEFAULT_IDS = {
  "2026-12-13T08-47-29-free": "T1",
  "2026-12-13T15-26-06-free": "T2",
  "2026-12-13T15-27-38-free": "T3",
  "2026-12-13T15-28-29-free": "T4",
  "2026-12-13T15-33-30-free": "T5",
};

const baseline = existsSync(BASE) ? JSON.parse(readFileSync(BASE, "utf8")) : { recordings: {} };
// --add <id>=<name> …: replay only these recordings and add them to the
// baseline under that name (existing entries are kept as they are).
const addAt = args.indexOf("--add");
const adding = addAt >= 0 ? Object.fromEntries(args.slice(addAt + 1).filter((a) => !a.startsWith("--") && a.includes("=")).map((a) => a.split("="))) : null;
const ids = adding ? Object.keys(adding) : Object.keys(baseline.recordings).length ? Object.keys(baseline.recordings) : Object.keys(DEFAULT_IDS);
const nameOf = (id, r) => adding?.[id] ?? baseline.recordings[id]?.name ?? r.test;

function sh(cmd, argv) {
  return execFileSync(cmd, argv, { encoding: "utf8", shell: true, stdio: ["ignore", "pipe", "pipe"] });
}

// One result per recording: with --repeat, the WORST of the replays
// (most false alarms, fewest found), so the bar holds on a bad replay too.
const results = {};
for (const id of ids) {
  for (let k = 0; k < (replay ? repeat : 1); k++) {
    if (replay) {
      process.stdout.write(`replaying ${id}${repeat > 1 ? ` (${k + 1}/${repeat})` : ""} … `);
      sh("node", ["scripts/replayRecording.mjs", id, "--run", RUN]);
      process.stdout.write("done\n");
    }
    const out = sh("npm", ["run", "-s", "check:rec", "--", id, "--run", RUN, ...(SCORED === "live" ? [] : ["--verbatim", "elevenlabs"])]);
    const line = out.split("\n").find((l) => l.startsWith("JSON "));
    if (!line) throw new Error(`no labelled result for ${id} (does it have autolabels.json or labels.json?)`);
    const r = JSON.parse(line.slice(5));
    const prev = results[id];
    results[id] = prev
      ? {
          ...prev,
          found: Math.min(prev.found, r.found),
          right: Math.min(prev.right, r.right),
          falseAlarms: Math.max(prev.falseAlarms, r.falseAlarms),
          startLostSec: Math.max(prev.startLostSec ?? 0, r.startLostSec ?? 0),
          invalid: prev.invalid || r.invalid,
          idsKept: r.idsLive != null && r.idsKept !== r.idsLive ? r.idsKept : prev.idsKept,
          idsLive: r.idsLive != null && r.idsKept !== r.idsLive ? r.idsLive : prev.idsLive,
          falseAlarmRange: [Math.min(prev.falseAlarmRange[0], r.falseAlarms), Math.max(prev.falseAlarmRange[1], r.falseAlarms)],
        }
      : { ...r, falseAlarmRange: [r.falseAlarms, r.falseAlarms] };
  }
}

/** a recording's own Script Mode numbers, for recordings that don't meet the absolute bar yet */
const scriptBase = (c) => ({ liveFalseMisses: c.liveFalseMisses, afterFalseMisses: c.afterFalseMisses ?? 0, stammersOnWord: c.stammersOnWord ?? null });

if (update || adding) {
  const next = adding ? { ...baseline, updated: new Date().toISOString(), recordings: { ...baseline.recordings } } : { updated: new Date().toISOString(), scored: SCORED, recordings: {} };
  for (const [id, r] of Object.entries(results))
    next.recordings[id] = { test: r.test, ...(adding ? { name: adding[id] } : baseline.recordings[id]?.name ? { name: baseline.recordings[id].name } : {}), found: r.found, right: r.right, falseAlarms: r.falseAlarms, falseAlarmRange: r.falseAlarmRange, expected: r.expected, replays: repeat, ...(r.invalid ? { invalid: true } : {}), ...(r.scriptCheck ? { script: scriptBase(r.scriptCheck) } : {}) };
  writeFileSync(BASE, JSON.stringify(next, null, 2) + "\n");
  console.log(adding ? `added ${Object.keys(adding).length} recording(s) to ${BASE}` : `baseline stored in ${BASE}`);
}

if (!update && (baseline.scored ?? "live") !== SCORED) {
  console.error(`baseline scored "${baseline.scored ?? "live"}" but this run scores "${SCORED}": re-set it with --update`);
  process.exit(1);
}
let failed = 0;
console.log("");
console.log(`scored: ${SCORED === "live" ? "live lanes only" : "after Stop (live + ElevenLabs verbatim pass)"}`);
console.log("| Test | Found (right) | False alarms, worst (allowed) | of which possible | Start lost (s) | Moment ids kept | Regression | Labels |");
console.log("|---|---|---|---|---|---|---|---|");
for (const [id, r] of Object.entries(results)) {
  const b = (update ? null : baseline.recordings[id]) ?? { found: r.found, right: r.right, falseAlarms: r.falseAlarms };
  const allowed = b.falseAlarms + FA_TOLERANCE;
  const problems = [];
  // a recording made in bad conditions (stored as invalid) stays scorable
  if (r.invalid && !b.invalid) problems.push("INVALID replay");
  if (r.found < b.found) problems.push(`found ${r.found} < ${b.found}`);
  if (r.right < b.right) problems.push(`right ${r.right} < ${b.right}`);
  if (r.falseAlarms > allowed) problems.push(`false alarms ${r.falseAlarms} > ${allowed}`);
  if ((r.startLostSec ?? 0) > 0.1) problems.push(`start lost ${r.startLostSec.toFixed(2)} s`);
  if (r.idsLive != null && r.idsKept !== r.idsLive) problems.push(`ids ${r.idsKept}/${r.idsLive}`);
  if (problems.length) failed++;
  const labelsPass = r.found === r.expected && r.right === r.expected && r.falseAlarms === 0;
  console.log(
    `| ${nameOf(id, r)} | ${r.found}/${r.expected} (${r.right}) | ${r.falseAlarms}${r.falseAlarmRange[0] !== r.falseAlarmRange[1] ? ` (range ${r.falseAlarmRange[0]}–${r.falseAlarmRange[1]})` : ""} (≤ ${allowed}) | ${r.falseAlarmsPossible ?? "—"} | ${(r.startLostSec ?? 0).toFixed(2)} | ${r.idsLive == null ? "—" : `${r.idsKept}/${r.idsLive}`} | ${problems.length ? `FAIL: ${problems.join("; ")}` : "ok"} | ${labelsPass ? "PASS" : "not yet"} |`
  );
}
// Script Mode (Phase 4): each recording's script laid onto what was said, as
// Script Mode would. Gated in absolute terms: no script word shown as
// skipped live (a miss is "uncertain" until after Stop), none missed after
// Stop, every scripted stammer on its script word. Recordings added later
// that don't meet that yet are gated against their own stored numbers
// (`script` in the baseline): never worse.
const scriptRow = (name, c) =>
  `| ${name} | ${c.words} | ${c.greedyFalseMisses} | ${c.liveFalseMisses} (${c.liveUncertain} uncertain) | ${c.afterFalseMisses ?? "—"} | ${c.stammersOnWord ?? "—"}/${c.scriptedStammers} |`;
console.log("");
console.log("Script Mode: the same readings laid onto their script");
console.log("| Test | Script words | False misses, old matcher | Live: shown skipped | After Stop: missed | Scripted stammers on their word |");
console.log("|---|---|---|---|---|---|");
for (const [id, r] of Object.entries(results)) {
  const c = r.scriptCheck;
  if (!c) continue;
  const sb = update || adding ? null : baseline.recordings[id]?.script;
  const bad = sb
    ? c.liveFalseMisses > sb.liveFalseMisses || (c.afterFalseMisses ?? 0) > sb.afterFalseMisses || (c.stammersOnWord != null && sb.stammersOnWord != null && c.stammersOnWord < sb.stammersOnWord)
    : c.liveFalseMisses > 0 || (c.afterFalseMisses ?? 0) > 0 || (c.stammersOnWord != null && c.stammersOnWord < c.scriptedStammers);
  if (bad) failed++;
  console.log(scriptRow(nameOf(id, r), c) + (bad ? " FAIL" : ""));
}

// Per type, summed over the gated recordings, then over the holdout ones.
const TYPES = ["block", "prolongation", "repetition", "filler", "restart"];
function typeTable(title, rs) {
  const sum = Object.fromEntries(TYPES.map((t) => [t, { expected: 0, found: 0, right: 0, fa: 0 }]));
  for (const r of rs) for (const [t, v] of Object.entries(r.byType ?? {})) {
    const x = (sum[t] ??= { expected: 0, found: 0, right: 0, fa: 0 });
    x.expected += v.expected; x.found += v.found; x.right += v.right; x.fa += v.fa;
  }
  console.log("");
  console.log(`${title}`);
  console.log("| Type | Found (right) / expected | False alarms |");
  console.log("|---|---|---|");
  for (const [t, v] of Object.entries(sum)) console.log(`| ${t} | ${v.found} (${v.right}) / ${v.expected} | ${v.fa} |`);
}
typeTable(`By type, ${ids.join(", ").length > 80 ? `${ids.length} gated recordings` : ids.map((i) => nameOf(i, results[i])).join(" ")}:`, Object.values(results));

// Holdout: recordings with scripted blocks and prolongations (T6, T7). They
// were recorded in bad conditions (check:rec marks them INVALID), so they are
// reported for the type numbers but never gate the run. Scored on their live
// run (no replay).
const HOLDOUT = { "2026-12-13T15-34-23-free": "T6a", "2026-12-13T15-34-59-free": "T6b", "2026-12-13T15-36-07-free": "T7" };
if (!args.includes("--no-holdout")) {
  const hs = [];
  const hScript = [];
  for (const [hid, name] of Object.entries(HOLDOUT)) {
    if (!existsSync(`recordings/${hid}/autolabels.json`)) continue;
    const out = sh("npm", ["run", "-s", "check:rec", "--", hid, ...(SCORED === "live" ? [] : ["--verbatim", "elevenlabs"])]);
    const line = out.split("\n").find((l) => l.startsWith("JSON "));
    if (!line) continue;
    const r = JSON.parse(line.slice(5));
    hs.push(r);
    if (r.scriptCheck) hScript.push([name, r.scriptCheck]);
    console.log(`holdout ${name}: found ${r.found}/${r.expected} (${r.right} right), ${r.falseAlarms} false alarms (${r.falseAlarmsPossible ?? 0} drawn possible)`);
  }
  typeTable("By type, holdout T6a T6b T7 (not gated):", hs);
  console.log("");
  console.log("Script Mode, holdout (not gated)");
  console.log("| Test | Script words | False misses, old matcher | Live: shown skipped | After Stop: missed | Scripted stammers on their word |");
  console.log("|---|---|---|---|---|---|");
  for (const [n, c] of hScript) console.log(scriptRow(n, c));
}

console.log("");
console.log(failed ? `── ${failed} recording(s) regressed ──` : `── no regressions (${ids.length} recordings) ──`);
process.exit(failed ? 1 : 0);
