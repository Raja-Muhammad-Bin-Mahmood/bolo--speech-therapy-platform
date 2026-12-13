#!/usr/bin/env node
/**
 * BOLO — before → after table for replay runs (no provider calls).
 *
 *   node scripts/compareRuns.mjs <before-run> <after-run> [<id>=<Tn> ...]
 *
 * Without ids it uses the valid T1–T5 recordings of 2026-12-13. Each run must
 * already exist (node scripts/replayRecording.mjs <id> --run <name>). Uses the
 * labels.json next to each recording (pre-filled from the test script).
 */
import { execFileSync } from "node:child_process";

const [before, after, ...pairs] = process.argv.slice(2);
if (!before || !after) {
  console.error("usage: node scripts/compareRuns.mjs <before-run> <after-run> [<id>=<Tn> ...]");
  process.exit(1);
}
const DEFAULT = [
  "2026-12-13T08-47-29-free=T1",
  "2026-12-13T15-26-06-free=T2",
  "2026-12-13T15-27-38-free=T3",
  "2026-12-13T15-28-29-free=T4",
  "2026-12-13T15-33-30-free=T5",
];
const rows = (pairs.length ? pairs : DEFAULT).map((p) => p.split("="));

function check(id, run) {
  const out = execFileSync("npm", ["run", "-s", "check:rec", "--", id, "--run", run], { encoding: "utf8", shell: true });
  const line = out.split("\n").find((l) => l.startsWith("JSON "));
  if (!line) throw new Error(`no result for ${id} ${run}:\n${out}`);
  return JSON.parse(line.slice(5));
}

const fa = (r) => `${r.falseAlarms}${r.falseAlarms ? ` (${Object.entries(r.falseAlarms_by ?? r.falseAlarmsByType).map(([k, v]) => `${k}×${v}`).join(", ")})` : ""}`;
const s = (x, d = 2) => (x == null ? "—" : Number(x).toFixed(d));
const arrow = (a, b) => `${a} → ${b}`;

console.log(`| Test | False alarms | Expected events found (right word/gap) | Start audio lost (s) | Speechmatics offset (ms) | Deepgram offset (ms) | Max markers on one moment |`);
console.log(`|---|---|---|---|---|---|---|`);
const tot = { b: 0, a: 0, eb: 0, ea: 0, n: 0 };
for (const [id, test] of rows) {
  const b = check(id, before);
  const a = check(id, after);
  tot.b += b.falseAlarms;
  tot.a += a.falseAlarms;
  tot.eb += b.right;
  tot.ea += a.right;
  tot.n += b.expected;
  console.log(
    `| ${test} | ${arrow(fa(b), fa(a))} | ${arrow(`${b.found}/${b.expected} (${b.right})`, `${a.found}/${a.expected} (${a.right})`)} | ${arrow(s(b.startLostSec), s(a.startLostSec))} | ${arrow(b.smOffsetMs ?? "—", a.smOffsetMs ?? "—")} | ${arrow(b.dgOffsetMs ?? "—", a.dgOffsetMs ?? "—")} | ${arrow(b.maxMarkers, a.maxMarkers)} |`
  );
}
console.log(`| **Total** | **${tot.b} → ${tot.a}** | **${tot.eb}/${tot.n} → ${tot.ea}/${tot.n} on the right word/gap** | | | | |`);
