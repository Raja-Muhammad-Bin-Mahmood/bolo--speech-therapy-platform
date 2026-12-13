/**
 * BOLO — how good were the stammer candidates, judged by the user's answers
 * on the labelling page (Phase 3). Reads recordings/<id>/labels.json only.
 *
 *   npm run -s measure:candidates
 *
 *   precision  confirmed / answered, per signal (a candidate can carry several)
 *   recall     confirmed candidates / all confirmed natural stammers (stammers
 *              the user added by hand were missed by the scanner)
 *   type kept  the user kept the suggested type
 * Deliberate (script) events are left out: this measures natural stammers.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { eventOrigin, type LabelEvent, type Labels } from "../src/lib/debug/recordingModel";

const SIGNALS: [string, RegExp][] = [
  ["provider part-word / repetition", /heard “|heard the fragment/],
  ["provider restart (phrase twice)", /heard the phrase/],
  ["voice with no word", /no word transcribed/],
  ["several bursts", /separate bursts|short, similar bursts/],
  ["held sound", /held for/],
  ["long word", / lasts /],
  ["long voiced onset", /voice starts/],
  ["no transcript (audio only)", /no provider transcribed/],
];

interface Row { tp: number; fp: number; unsure: number }
const bySignal = new Map<string, Row>();
const byType = new Map<string, Row & { kept: number }>();
let open = 0;
let manual = 0;
let confirmedCands = 0;
const perRec: string[] = [];
const root = "recordings";
for (const id of readdirSync(root)) {
  const p = join(root, id, "labels.json");
  if (!existsSync(p)) continue;
  const l = JSON.parse(readFileSync(p, "utf8")) as Labels;
  const nat = l.events.filter((e) => eventOrigin(e) === "natural" && e.type !== "pause");
  const cands = nat.filter((e) => e.why);
  const o = cands.filter((e) => e.status === "candidate").length;
  open += o;
  const yes = (e: LabelEvent) => e.status == null;
  const m = nat.filter((e) => !e.why && yes(e)).length;
  manual += m;
  confirmedCands += cands.filter(yes).length;
  if (cands.length || m) perRec.push(`${id}: ${cands.filter(yes).length} yes, ${cands.filter((e) => e.status === "rejected").length} no, ${o} unanswered, ${m} added by hand`);
  for (const e of cands) {
    if (e.status === "candidate") continue;
    const ok = yes(e);
    for (const [name, re] of SIGNALS) {
      if (!e.why!.some((w) => re.test(w))) continue;
      const r = bySignal.get(name) ?? { tp: 0, fp: 0, unsure: 0 };
      if (ok) r.tp++;
      else r.fp++;
      if (ok && !e.certain) r.unsure++;
      bySignal.set(name, r);
    }
    const suggested = e.suggested ?? e.type;
    const r = byType.get(suggested) ?? { tp: 0, fp: 0, unsure: 0, kept: 0 };
    if (ok) r.tp++;
    else r.fp++;
    if (ok && e.type === suggested) r.kept++;
    byType.set(suggested, r);
  }
}

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)} %` : "—");
console.log("Per recording:\n  " + (perRec.join("\n  ") || "no answers yet"));
console.log(`\nUnanswered candidates: ${open}`);
console.log("\n| Signal | Answered | Yes | No | Precision | of which unsure |");
console.log("|---|---|---|---|---|---|");
for (const [name] of SIGNALS) {
  const r = bySignal.get(name);
  if (r) console.log(`| ${name} | ${r.tp + r.fp} | ${r.tp} | ${r.fp} | ${pct(r.tp, r.tp + r.fp)} | ${r.unsure} |`);
}
console.log("\n| Suggested type | Answered | Yes | Precision | Type kept (of yes) |");
console.log("|---|---|---|---|---|");
for (const [t, r] of byType) console.log(`| ${t} | ${r.tp + r.fp} | ${r.tp} | ${pct(r.tp, r.tp + r.fp)} | ${pct(r.kept, r.tp)} |`);
const total = confirmedCands + manual;
console.log(`\nRecall of the scanner on natural stammers: ${confirmedCands}/${total} (${pct(confirmedCands, total)}); ${manual} were added by hand (missed).`);
