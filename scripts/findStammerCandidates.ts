/**
 * BOLO — pre-mark candidate stammer spots in recordings/<id>/labels.json
 * (Phase 3, priority 0). Offline: reads audio.wav + the saved provider
 * messages; no provider calls.
 *
 *   npm run -s find:candidates                # every recording
 *   npm run -s find:candidates -- <id> [...]  # some
 *   npm run -s find:candidates -- --dry       # print, write nothing
 *
 * Candidates are written with status "candidate" and never count as labels
 * until the user confirms them on /debug/label?debug=1&rec=<id>. A re-scan
 * replaces old unchecked candidates and keeps every decision: confirmed and
 * rejected spots are not offered again, nor anything overlapping an
 * existing confirmed label (e.g. the deliberate stutters of a test script).
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeWav } from "../src/lib/debug/wav";
import { eventOrigin, parseLines, providerWords, recTiming, type LabelEvent, type Labels, type RecMeta } from "../src/lib/debug/recordingModel";
import { findCandidates, type CandWord } from "../src/lib/debug/stammerCandidates";

const root = "recordings";
const args = process.argv.slice(2);
const dry = args.includes("--dry");
const ids = args.filter((a) => !a.startsWith("--"));
const all = readdirSync(root).filter((d) => existsSync(join(root, d, "meta.json")) && existsSync(join(root, d, "audio.wav")) && !d.startsWith("synthetic"));
const f2 = (x: number) => x.toFixed(2);

const summary: string[] = [];
for (const id of ids.length ? ids : all) {
  const dir = join(root, id);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as RecMeta;
  const lines = parseLines(readFileSync(join(dir, "events.jsonl"), "utf8"));
  const timing = recTiming(meta, lines);
  const pw = providerWords(meta, lines, timing);
  const { samples, sampleRate } = decodeWav(new Uint8Array(readFileSync(join(dir, "audio.wav"))));
  const words: CandWord[] = [...pw.deepgram, ...pw.speechmatics].map((w) => ({ text: w.text, start: w.start, end: w.end, provider: w.provider }));
  // A provider "heard" from its stream start until just after its last final
  // word: audio it received but never answered (stalled network) is unheard.
  const heard: [number, number][] = [];
  for (const p of ["deepgram", "speechmatics"] as const) {
    const t0 = timing.providerT0[p];
    const last = pw[p].at(-1);
    if (t0 != null && last) heard.push([t0, last.end + 1]);
  }
  const cands = findCandidates({ samples, sr: sampleRate, words, heard });

  const path = join(dir, "labels.json");
  const existing: (Labels & { prefilledFrom?: string }) | null = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  const seed = pw.deepgram.length ? pw.deepgram : pw.speechmatics;
  const labels: Labels & { prefilledFrom?: string } = existing ?? {
    version: 1,
    recordingId: id,
    words: seed.map((w) => ({ text: w.text, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })),
    events: [],
    notes: "Words seeded from the provider by findStammerCandidates; correct them where needed.",
    updatedAt: new Date().toISOString(),
  };
  // --reseed: the script pre-fill is the wrong passage (e.g. a "T4" session
  // that actually contains the end of T1). Words come from the provider;
  // the pre-filled script events go. Only on files with no work of the user.
  if (args.includes("--reseed") && existing?.prefilledFrom && !existing.events.some((e) => e.status != null || eventOrigin(e) === "natural")) {
    labels.words = seed.map((w) => ({ text: w.text, start: +w.start.toFixed(3), end: +w.end.toFixed(3) }));
    labels.events = [];
    labels.notes = `Script pre-fill (${existing.prefilledFrom}) removed: the session contains other speech. Words seeded from the provider.`;
    delete labels.prefilledFrom;
  }
  const kept = labels.events.filter((e) => e.status !== "candidate");
  const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.min(a.end, b.end) - Math.max(a.start, b.start) > -0.05;
  const wordIndex = (at: number | null) => {
    if (at == null || !labels.words.length) return null;
    let best = 0;
    for (let i = 1; i < labels.words.length; i++) if (Math.abs(labels.words[i].start - at) < Math.abs(labels.words[best].start - at)) best = i;
    return Math.abs(labels.words[best].start - at) < 0.6 ? best : null;
  };
  const fresh: LabelEvent[] = cands
    .filter((c) => !kept.some((e) => e.type !== "pause" && overlaps(c, e)))
    .map((c) => ({
      id: `cand-${Math.round(c.start * 1000)}`,
      type: c.type,
      start: +c.start.toFixed(3),
      end: +c.end.toFixed(3),
      word: wordIndex(c.wordAt),
      certain: true,
      status: "candidate" as const,
      origin: "natural" as const,
      why: c.unheard ? [...c.why, "no provider transcribed this part of the recording"] : c.why,
      score: +c.score.toFixed(2),
    }))
    .filter((c) => !kept.some((e) => e.id === c.id));
  const skipped = cands.length - fresh.length;
  labels.events = [...kept, ...fresh].sort((a, b) => a.start - b.start);
  labels.updatedAt = new Date().toISOString();
  console.log(`\n${id}  (${meta.durationSec} s, heard ${heard.map(([a, b]) => `${f2(a)}–${f2(b)}`).join(" & ") || "nothing"})`);
  for (const c of fresh)
    console.log(`  ${f2(c.start)}–${f2(c.end)}  ${c.type.padEnd(16)} ${c.score!.toFixed(2)}  ${c.word != null ? `on “${labels.words[c.word]?.text}”` : "between words"}  · ${c.why!.join(" · ")}`);
  if (skipped) console.log(`  (${skipped} overlapped a label or decision you already have — not offered)`);
  summary.push(`${id}: ${fresh.length} candidates`);
  if (!dry) writeFileSync(path, JSON.stringify(labels, null, 2));
}
console.log(`\n${summary.join("\n")}`);
if (dry) console.log("(dry run: nothing written)");
