/**
 * BOLO — score verbatim word lists against the user's confirmed labels
 * (Phase 3 bake-off). Offline; no provider calls.
 *
 *   npm run -s score:verbatim
 *
 * Sources: Speechmatics and Deepgram (the final words of the live session),
 * and every recordings/<id>/verbatim/<service>.words.json from
 * scripts/verbatimBakeoff.mjs. Each source's words go through the SAME rules
 * (src/lib/verbatimEvents.ts), so the comparison is about what each service
 * keeps, not about different detectors.
 *
 * Per event type: caught (any stammer type at the place), type right, right
 * word/gap, separately for the user's natural stammers and the deliberate
 * script events. False alarms: stammer events where the labels have none
 * (spots still unanswered are left out), per minute and on the fluent-script
 * recordings T1 and T2. Fillers are scored only where fillers were labelled
 * (T3). Timing: event start error on hits, and word start error against the
 * label words (those come from a provider, so this favours that provider).
 * Prolongations and blocks have no text form: they are listed so the gap is
 * visible (acoustic analysis covers them).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { confirmedEvents, eventOrigin, parseLines, providerWords, recTiming, type Labels, type RecMeta } from "../src/lib/debug/recordingModel";
import { norm, verbatimEvents, type VerbatimEvent, type VWord } from "../src/lib/verbatimEvents";

const root = "recordings";
const TOL = 0.3;
const STUTTER = new Set(["sound_repetition", "word_repetition", "revision", "prolongation", "block"]);
const FLUENT_SCRIPT = new Set(["T1", "T2", "T10"]);
/** Deliberate script events count only where their times were checked: the
 *  regression set. Elsewhere the network spoilt the session and the script
 *  pre-fill guessed the word times (natural labels still count there). */
const TRUSTED = new Set<string>(
  existsSync(join(root, "regression.json")) ? Object.keys(JSON.parse(readFileSync(join(root, "regression.json"), "utf8")).recordings ?? {}) : []
);

interface Rec {
  id: string;
  script: string | null;
  minutes: number;
  labels: Labels;
  sources: Map<string, VWord[]>;
}

const recs: Rec[] = [];
const sourceNames = new Set<string>(["speechmatics", "deepgram"]);
for (const id of readdirSync(root)) {
  const dir = join(root, id);
  if (!existsSync(join(dir, "labels.json"))) continue;
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as RecMeta;
  const lines = parseLines(readFileSync(join(dir, "events.jsonl"), "utf8"));
  const pw = providerWords(meta, lines, recTiming(meta, lines));
  const sources = new Map<string, VWord[]>([
    ["speechmatics", pw.speechmatics],
    ["deepgram", pw.deepgram],
  ]);
  const vdir = join(dir, "verbatim");
  if (existsSync(vdir))
    for (const f of readdirSync(vdir).filter((x) => x.endsWith(".words.json"))) {
      const name = f.replace(".words.json", "");
      sourceNames.add(name);
      sources.set(name, JSON.parse(readFileSync(join(vdir, f), "utf8")));
    }
  const script = existsSync(join(dir, "test.json")) ? (JSON.parse(readFileSync(join(dir, "test.json"), "utf8")).script ?? null) : null;
  recs.push({ id, script, minutes: meta.durationSec / 60, labels: JSON.parse(readFileSync(join(dir, "labels.json"), "utf8")), sources });
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }, tol = TOL) => Math.min(a.end, b.end + tol) - Math.max(a.start, b.start - tol) > 0;

interface Tally {
  n: number;
  caught: number;
  typeRight: number;
  rightPlace: number;
}
const blank = (): Tally => ({ n: 0, caught: 0, typeRight: 0, rightPlace: 0 });
const pct = (a: number, b: number) => (b ? `${a}/${b} (${Math.round((100 * a) / b)} %)` : "—");
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const unanswered = recs.reduce((a, r) => a + r.labels.events.filter((e) => e.status === "candidate").length, 0);
const confirmedNatural = recs.reduce((a, r) => a + confirmedEvents(r.labels).filter((e) => eventOrigin(e) === "natural" && e.type !== "pause").length, 0);
console.log(`Script events count on: ${[...TRUSTED].join(", ") || "none"}`);
console.log(`Labels: ${confirmedNatural} confirmed natural stammers, ${unanswered} candidates still unanswered (left out of false alarms).`);

for (const src of sourceNames) {
  const by: Record<string, { natural: Tally; script: Tally }> = {};
  let fa = 0;
  let faFluent = 0;
  let minutes = 0;
  let fluentMinutes = 0;
  const faList: string[] = [];
  const startErr: number[] = [];
  const wordErr: number[] = [];
  let covered = 0;
  for (const r of recs) {
    const words = r.sources.get(src) ?? [];
    if (words.length) covered++;
    minutes += r.minutes;
    const fluent = !!r.script && FLUENT_SCRIPT.has(r.script);
    if (fluent) fluentMinutes += r.minutes;
    const events = verbatimEvents(words);
    const truth = confirmedEvents(r.labels).filter((e) => e.type !== "pause" && (eventOrigin(e) === "natural" || TRUSTED.has(r.id)));
    const open = r.labels.events.filter((e) => e.status === "candidate");
    const used = new Set<VerbatimEvent>();
    const fillersLabelled = truth.some((e) => e.type === "interjection");
    for (const ev of truth) {
      const t = ((by[ev.type] ??= { natural: blank(), script: blank() })[eventOrigin(ev)]);
      t.n++;
      const stutterish = (x: VerbatimEvent) => (ev.type === "interjection" ? x.type === "interjection" : x.type !== "interjection");
      const hits = events.filter((x) => stutterish(x) && overlaps(x, ev));
      if (!hits.length) continue;
      hits.forEach((h) => used.add(h));
      t.caught++;
      if (hits.some((h) => h.type === ev.type)) t.typeRight++;
      const w = ev.word != null ? r.labels.words[ev.word] : null;
      const place = w
        ? hits.some((h) => (h.target && overlaps(h.target, w, 0.15)) || (h.type === "word_repetition" && overlaps(h, w, 0.05)))
        : hits.some((h) => !h.target || h.type === "revision");
      if (place) t.rightPlace++;
      const tgt = hits.find((h) => h.target)?.target;
      startErr.push(Math.abs((w && tgt ? tgt.start - w.start : Math.min(...hits.map((h) => h.start)) - ev.start)) * 1000);
    }
    for (const x of events) {
      if (used.has(x)) continue;
      if (x.type === "interjection" && !fillersLabelled) continue;
      if (open.some((o) => overlaps(x, o))) continue; // not answered yet: unknown
      if (!STUTTER.has(x.type) && x.type !== "interjection") continue;
      fa++;
      if (fluent) faFluent++;
      faList.push(`${r.id.slice(5, 19)} ${x.type} “${x.heard}” @${x.start.toFixed(1)}s`);
    }
    // word timing against the label words (same text, nearest within 1 s)
    for (const lw of r.labels.words) {
      const n = norm(lw.text);
      let best: number | null = null;
      for (const w of words) if (norm(w.text) === n && Math.abs(w.start - lw.start) < 1 && (best == null || Math.abs(w.start - lw.start) < best)) best = Math.abs(w.start - lw.start);
      if (best != null) wordErr.push(best * 1000);
    }
  }
  console.log(`\n## ${src}  (words in ${covered}/${recs.length} labelled recordings)`);
  console.log("| Type | Natural: caught | type right | right word/gap | Script: caught | type right | right word/gap |");
  console.log("|---|---|---|---|---|---|---|");
  for (const type of ["sound_repetition", "word_repetition", "revision", "prolongation", "block", "interjection"]) {
    const t = by[type];
    if (!t) continue;
    console.log(
      `| ${type} | ${pct(t.natural.caught, t.natural.n)} | ${pct(t.natural.typeRight, t.natural.n)} | ${pct(t.natural.rightPlace, t.natural.n)} | ${pct(t.script.caught, t.script.n)} | ${pct(t.script.typeRight, t.script.n)} | ${pct(t.script.rightPlace, t.script.n)} |`
    );
  }
  console.log(
    `False alarms: ${fa} (${(fa / Math.max(minutes, 1e-9)).toFixed(2)}/min over ${minutes.toFixed(1)} min); on fluent scripts T1/T2/T10: ${faFluent} in ${fluentMinutes.toFixed(1)} min`
  );
  if (faList.length) console.log("  " + faList.slice(0, 12).join("\n  ") + (faList.length > 12 ? `\n  … ${faList.length - 12} more` : ""));
  const se = median(startErr);
  const we = median(wordErr);
  console.log(
    `Timing: event start error median ${se == null ? "—" : `${Math.round(se)} ms`} (n=${startErr.length}); word start vs label words median ${we == null ? "—" : `${Math.round(we)} ms`}, within 100 ms ${pct(wordErr.filter((x) => x <= 100).length, wordErr.length)}`
  );
}
console.log("\nProlongation and block have no text form: any 'caught' there is a coincidence of place. They need the acoustic analysis.");
