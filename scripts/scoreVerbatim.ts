/**
 * BOLO — verbatim bake-off scoring with an AUTOMATIC answer key (Phase 3).
 * Offline; no provider calls.
 *
 *   npm run -s score:verbatim            # print scores
 *   npm run -s score:verbatim -- --write # also write recordings/<id>/autolabels.json
 *
 * Answer key, built without hand labelling:
 *   1. Script events. Each recording's verbatim words (AssemblyAI, ElevenLabs)
 *      are aligned to every test script; the best match (≥ 60 % of the script's
 *      words) says which script was read, whatever test.json claims. The
 *      script's events are then timed from the aligned words (sound
 *      repetitions and prolongations cover the lead-in before the word, where
 *      the stammer is).
 *   2. Natural stammers. Every event the shared rules
 *      (src/lib/verbatimEvents.ts) find in AssemblyAI, ElevenLabs and
 *      Speechmatics, outside the script events, is grouped across sources by
 *      type and overlapping time. Two or more sources agreeing = confirmed;
 *      one source = unsure, left out of the scores.
 *   3. The user's own answers win: labels.json decisions (confirmed/rejected)
 *      and review-answers.json (the review screen's "That happened" /
 *      "Not right", mirrored by the debug recorder).
 *
 * Scoring is fair to the voters: a voter's natural-stammer catch rate is
 * measured only on events the OTHER two voters agree on (leave-one-out).
 * Deepgram is not a voter and is scored on all confirmed events.
 * Events a source finds alone are "only this source" (not scored as false
 * alarms, listed so the noise level is visible). Blocks have no text form:
 * the only text evidence is a gap between words, and relaxed pauses (T2)
 * make the same gap; both are counted side by side.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirmedEvents, eventOrigin, parseLines, providerWords, recTiming, type Labels, type RecMeta } from "../src/lib/debug/recordingModel";
import { TEST_SCRIPTS, type TestScript } from "../src/lib/debug/testScripts";
import { verbatimEvents, type VerbatimEvent, type VWord } from "../src/lib/verbatimEvents";

const root = "recordings";
const WRITE = process.argv.includes("--write");
const TOL = 0.3;
const VOTERS = ["assemblyai", "elevenlabs", "speechmatics"] as const;
const TIMERS = ["assemblyai", "elevenlabs"] as const;
const STUTTER = new Set(["sound_repetition", "word_repetition", "revision", "prolongation", "block"]);
const LINK = (id: string, s: number, e: number) => `http://localhost:5173/debug/label?debug=1&rec=${id}&t=${s.toFixed(1)}&t2=${e.toFixed(1)}`;

type Span = { start: number; end: number };
const overlaps = (a: Span, b: Span, tol = TOL) => Math.min(a.end, b.end + tol) - Math.max(a.start, b.start - tol) > 0;
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (a: number, b: number) => (b ? `${a}/${b} (${Math.round((100 * a) / b)} %)` : "—");

// ─── lexical words (for aligning to a script) ──────────────────────────

interface Lex extends Span {
  text: string;
  /** the token's start is the stammer, not the word ("b-b-brother") */
  stutterStart: boolean;
}
const NUM: Record<string, string> = { "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten" };
const lexNorm = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z'0-9]/g, "");
function lexical(words: VWord[]): Lex[] {
  const out: Lex[] = [];
  for (const w of words) {
    const raw = w.text.trim().replace(/[.,!?;:…"]+$/, "");
    if (!raw || /[-—]$/.test(raw)) continue; // a cut-off attempt
    const parts = raw.split("-").filter(Boolean);
    let t = lexNorm(parts.at(-1) ?? "");
    const stretched = /([a-z])\1\1/.test(t);
    t = t.replace(/([a-z])\1{2,}/g, "$1");
    t = NUM[t] ?? t;
    if (!t) continue;
    out.push({ text: t, start: w.start, end: w.end, stutterStart: parts.length > 1 || stretched });
  }
  return out;
}

/** longest common subsequence: script word index → lexical index */
function align(script: string[], lex: Lex[]): Map<number, number> {
  const n = script.length;
  const m = lex.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = script[i] === lex[j].text ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const map = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (script[i] === lex[j].text) {
      map.set(i, j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return map;
}

// ─── recordings ────────────────────────────────────────────────────────

interface KeyEvent extends Span {
  id: string;
  type: string;
  origin: "script" | "natural";
  /** the word it belongs to (script: key word; natural: the attempted word) */
  word: Span | null;
  /** script events: index into the key words (null for a gap) */
  wordIndex?: number | null;
  gap: boolean;
  sources: string[];
  via?: string;
}
interface Cluster extends Span {
  type: string;
  events: { src: string; ev: VerbatimEvent }[];
  sources: Set<string>;
}
interface Rec {
  id: string;
  claimed: string | null;
  minutes: number;
  sources: Map<string, VWord[]>;
  script: TestScript | null;
  coverage: number;
  keyWords: (Span & { text: string; guessed: boolean })[];
  scriptEvents: KeyEvent[];
  pauses: Span[];
  clusters: Cluster[];
  userTruth: KeyEvent[];
}

const recs: Rec[] = [];
const sourceNames = new Set<string>(["speechmatics", "deepgram"]);
for (const id of readdirSync(root).sort()) {
  const dir = join(root, id);
  const vdir = join(dir, "verbatim");
  if (!existsSync(join(dir, "meta.json")) || !existsSync(vdir)) continue;
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as RecMeta;
  const lines = parseLines(readFileSync(join(dir, "events.jsonl"), "utf8"));
  const timing = recTiming(meta, lines);
  const pw = providerWords(meta, lines, timing);
  const sources = new Map<string, VWord[]>([
    ["speechmatics", pw.speechmatics],
    ["deepgram", pw.deepgram],
  ]);
  for (const f of readdirSync(vdir).filter((x) => x.endsWith(".words.json"))) {
    const name = f.replace(".words.json", "");
    sourceNames.add(name);
    sources.set(name, JSON.parse(readFileSync(join(vdir, f), "utf8")));
  }
  const claimed = existsSync(join(dir, "test.json")) ? (JSON.parse(readFileSync(join(dir, "test.json"), "utf8")).script ?? null) : null;

  // 1. which script was read, and its word times
  let best: { script: TestScript; coverage: number; maps: Map<string, Map<number, number>>; lex: Map<string, Lex[]> } | null = null;
  for (const sc of TEST_SCRIPTS) {
    if (!sc.words.length) continue;
    const sw = sc.words.map(lexNorm);
    const maps = new Map<string, Map<number, number>>();
    const lex = new Map<string, Lex[]>();
    let cov = 0;
    for (const t of TIMERS) {
      const l = lexical(sources.get(t) ?? []);
      lex.set(t, l);
      const m = align(sw, l);
      maps.set(t, m);
      cov = Math.max(cov, m.size / sw.length);
    }
    if (!best || cov > best.coverage) best = { script: sc, coverage: cov, maps, lex };
  }
  // ≥ 60 % of the script's words; ≥ 50 % when test.json names the same
  // script (cut-off words like "Tues--" don't count toward coverage, so a
  // restart test read as written can land just under 60 %).
  const needed = best && claimed && best.script.id.toLowerCase() === String(claimed).toLowerCase() ? 0.5 : 0.6;
  const script = best && best.coverage >= needed ? best.script : null;
  const keyWords: Rec["keyWords"] = [];
  const scriptEvents: KeyEvent[] = [];
  const pauses: Span[] = [];
  if (script && best) {
    for (let k = 0; k < script.words.length; k++) {
      const starts: number[] = [];
      const stutterStarts: number[] = [];
      const ends: number[] = [];
      let found = TIMERS.map((t) => {
        const j = best!.maps.get(t)!.get(k);
        return j == null ? null : best!.lex.get(t)![j];
      }).filter((l): l is Lex => !!l);
      // the services matched different repeats of the word: keep the first,
      // where the stammer starts
      if (found.length > 1 && Math.max(...found.map((l) => l.end)) - Math.min(...found.map((l) => l.end)) > 1) {
        const first = Math.min(...found.map((l) => l.end));
        found = found.filter((l) => l.end === first);
      }
      for (const l of found) {
        (l.stutterStart ? stutterStarts : starts).push(l.start);
        ends.push(l.end);
      }
      const end = median(ends);
      let start = median(starts);
      if (start == null && end != null) start = Math.max(median(stutterStarts) ?? 0, end - Math.max(0.25, 0.07 * script.words[k].length));
      keyWords.push({ text: script.words[k], start: start ?? NaN, end: end ?? NaN, guessed: start == null });
    }
    // unmatched words: share the time between their timed neighbours
    for (let k = 0; k < keyWords.length; k++) {
      if (!keyWords[k].guessed) continue;
      let a = k - 1;
      while (a >= 0 && keyWords[a].guessed) a--;
      let b = k + 1;
      while (b < keyWords.length && keyWords[b].guessed) b++;
      const lo = a >= 0 ? keyWords[a].end : Math.max(0, (keyWords[b]?.start ?? 1) - 1);
      const hi = b < keyWords.length ? keyWords[b].start : lo + 1;
      const step = (hi - lo) / (b - a);
      keyWords[k].start = lo + step * (k - a - 0.5);
      keyWords[k].end = keyWords[k].start + Math.min(0.35, step * 0.8);
    }
    script.events.forEach((e, i) => {
      const w = keyWords[e.from];
      const prev = keyWords[e.from - 1];
      let span: Span;
      if (e.where === "gapBefore") span = { start: prev ? prev.end : Math.max(0, w.start - 1.2), end: w.start };
      else if (e.type === "sound_repetition" || e.type === "prolongation") {
        let start = prev ? Math.min(prev.end, w.start) : Math.max(0, w.start - 1.5);
        // words said between the previous script word and this one (a
        // re-read sentence) end the lead-in; attempts at this word's sound
        // ("Mm, m-mm" before "my") are part of it
        const first = w.text[0];
        for (const t of TIMERS)
          for (const l of best!.lex.get(t) ?? [])
            if (prev && l.start >= prev.end && l.end <= w.start && l.end > start && l.text[0] !== first) start = l.end;
        span = { start: Math.min(start, w.start), end: w.end };
      }
      else span = { start: w.start, end: keyWords[e.to ?? e.from].end };
      if (e.type === "word_repetition") {
        // the whole run of that word as said ("we, we, we, we, we, we"), not
        // just as many copies as the script has
        for (const t of TIMERS) {
          const j = best!.maps.get(t)!.get(e.from);
          const l = best!.lex.get(t)!;
          if (j == null) continue;
          let a = j;
          let b = j;
          while (a > 0 && l[a - 1].text === l[j].text && l[a].start - l[a - 1].end < 2) a--;
          while (b + 1 < l.length && l[b + 1].text === l[j].text && l[b + 1].start - l[b].end < 2) b++;
          span = { start: Math.min(span.start, l[a].start), end: Math.max(span.end, l[b].end) };
        }
      }
      scriptEvents.push({ id: `key-${script.id}-e${i}`, type: e.type, ...span, origin: "script", word: e.where === "on" ? w : null, wordIndex: e.where === "on" ? e.from : null, gap: e.where === "gapBefore", sources: ["script"] });
    });
    for (const wi of script.pausesBefore) pauses.push({ start: keyWords[wi - 1]?.end ?? 0, end: keyWords[wi].start });
  }

  // 3. the user's own answers
  const userTruth: KeyEvent[] = [];
  const userRejected: (Span & { type: string })[] = [];
  if (existsSync(join(dir, "labels.json"))) {
    const labels = JSON.parse(readFileSync(join(dir, "labels.json"), "utf8")) as Labels;
    for (const e of confirmedEvents(labels))
      if (eventOrigin(e) === "natural" && e.type !== "pause")
        userTruth.push({ id: e.id, type: e.type, start: e.start, end: e.end, origin: "natural", word: e.word != null ? labels.words[e.word] ?? null : null, gap: e.word == null, sources: ["you"], via: "labelling page" });
    for (const e of labels.events) if (e.status === "rejected") userRejected.push({ type: e.suggested ?? e.type, start: e.start, end: e.end });
  }
  if (existsSync(join(dir, "review-answers.json"))) {
    const ra = JSON.parse(readFileSync(join(dir, "review-answers.json"), "utf8")) as { answers: { eventId: string; type: string; timeMs: number; status: string }[] };
    const off = timing.sessionToAudio ?? 0;
    const appType = (t: string) => (t === "filler" ? "interjection" : STUTTER.has(t) ? t : "stutter");
    for (const a of ra.answers ?? []) {
      const t = a.timeMs / 1000 + off;
      const span = { start: t - 0.5, end: t + 0.5 };
      if (a.status === "confirmed") userTruth.push({ id: `review-${a.eventId}`, type: appType(a.type), ...span, origin: "natural", word: null, gap: false, sources: ["you"], via: "review screen" });
      if (a.status === "dismissed") userRejected.push({ type: appType(a.type), ...span });
    }
  }

  // 2. natural stammers: group the voters' events
  const compatible = (a: string, b: string) => a === b || (a === "stutter" && b !== "interjection") || (b === "stutter" && a !== "interjection");
  const pool: { src: string; ev: VerbatimEvent }[] = [];
  for (const src of VOTERS)
    for (const ev of verbatimEvents(sources.get(src) ?? []))
      if (!scriptEvents.some((k) => overlaps(ev, k)) && !userTruth.some((u) => overlaps(ev, u, 0))) pool.push({ src, ev });
  pool.sort((a, b) => a.ev.start - b.ev.start);
  const clusters: Cluster[] = [];
  for (const p of pool) {
    const c = clusters.find((c) => c.type === p.ev.type && !c.sources.has(p.src) && c.events.some((x) => overlaps(x.ev, p.ev, 0.15)));
    if (c) {
      c.events.push(p);
      c.sources.add(p.src);
      c.start = Math.min(c.start, p.ev.start);
      c.end = Math.max(c.end, p.ev.end);
    } else clusters.push({ type: p.ev.type, start: p.ev.start, end: p.ev.end, events: [p], sources: new Set([p.src]) });
  }
  const kept = clusters.filter((c) => !userRejected.some((r) => compatible(r.type, c.type) && overlaps(r, c, 0)));

  recs.push({ id, claimed, minutes: meta.durationSec / 60, sources, script, coverage: best?.coverage ?? 0, keyWords, scriptEvents, pauses, clusters: kept, userTruth });
}

// ─── report: the answer key ────────────────────────────────────────────

console.log("# Answer key (automatic)\n");
console.log("| Recording | test.json says | Read (by alignment) | Script events | Natural confirmed (2+ sources) | Unsure (1 source) |");
console.log("|---|---|---|---|---|---|");
let nConf = 0;
let nUnsure = 0;
for (const r of recs) {
  const conf = r.clusters.filter((c) => c.sources.size >= 2).length + r.userTruth.length;
  const uns = r.clusters.filter((c) => c.sources.size === 1).length;
  nConf += conf;
  nUnsure += uns;
  console.log(
    `| ${r.id.slice(0, 19)} | ${r.claimed ?? "—"} | ${r.script ? `${r.script.id} (${Math.round(r.coverage * 100)} % of words)` : `free speech (best ${Math.round(r.coverage * 100)} %)`} | ${r.scriptEvents.length} | ${conf} | ${uns} |`
  );
}
const confTypes = new Map<string, number>();
const agreeBy = new Map<string, number>();
for (const r of recs)
  for (const c of r.clusters)
    if (c.sources.size >= 2) {
      confTypes.set(c.type, (confTypes.get(c.type) ?? 0) + 1);
      const k = [...c.sources].sort().join("+");
      agreeBy.set(k, (agreeBy.get(k) ?? 0) + 1);
    }
console.log(`\nNatural confirmed: ${nConf} (${[...confTypes].map(([t, n]) => `${t} ${n}`).join(", ")}); unsure: ${nUnsure}.`);
console.log(`Who agreed: ${[...agreeBy].map(([k, n]) => `${k} ${n}`).join("; ")}`);

// ─── report: per source ────────────────────────────────────────────────

const TYPES = ["sound_repetition", "word_repetition", "revision", "prolongation", "block", "interjection", "stutter"];
const summary: string[] = [];
for (const src of sourceNames) {
  // per type and origin: [n, caught, type right, right word]
  const by: Record<string, { natural: number[]; script: number[] }> = {};
  const slot = (t: string, o: "natural" | "script") => (by[t] ??= { natural: [0, 0, 0, 0], script: [0, 0, 0, 0] })[o];
  let alone = 0;
  let aloneFluent = 0;
  let fluentMin = 0;
  const aloneList: string[] = [];
  let blocksGap = 0;
  let blocksN = 0;
  let pausesGap = 0;
  let pausesN = 0;
  let covered = 0;
  const isVoter = (VOTERS as readonly string[]).includes(src);
  for (const r of recs) {
    const words = r.sources.get(src) ?? [];
    if (!words.length) continue;
    covered++;
    const events = verbatimEvents(words);
    const used = new Set<VerbatimEvent>();
    const naturalTruth: KeyEvent[] = [
      ...r.userTruth,
      ...r.clusters
        .filter((c) => (isVoter ? [...c.sources].filter((s) => s !== src).length >= 2 : c.sources.size >= 2))
        .map((c) => {
          const tg = c.events.filter((x) => x.src !== src && x.ev.target).map((x) => x.ev.target!);
          const word = tg.length ? { start: median(tg.map((t) => t.start))!, end: median(tg.map((t) => t.end))! } : null;
          return { id: "", type: c.type, start: c.start, end: c.end, origin: "natural" as const, word, gap: false, sources: [...c.sources] };
        }),
    ];
    for (const ev of [...r.scriptEvents, ...naturalTruth]) {
      const t = slot(ev.type, ev.origin);
      t[0]++;
      const ok = (x: VerbatimEvent) => (ev.type === "interjection" ? x.type === "interjection" : x.type !== "interjection");
      const hits = events.filter((x) => ok(x) && overlaps(x, ev));
      if (!hits.length) continue;
      hits.forEach((h) => used.add(h));
      t[1]++;
      if (hits.some((h) => h.type === ev.type || ev.type === "stutter")) t[2]++;
      const w = ev.word;
      const place = w ? hits.some((h) => (h.target && overlaps(h.target, w, 0.15)) || (h.type === "word_repetition" && overlaps(h, w, 0.05))) : true;
      if (place) t[3]++;
    }
    // what this source found that no other voter agrees with
    const fluent = !!r.script && (r.script.id === "T1" || r.script.id === "T2");
    if (fluent) fluentMin += r.minutes;
    for (const x of events) {
      if (used.has(x)) continue;
      if (r.scriptEvents.some((k) => overlaps(x, k))) continue;
      const agreed = r.clusters.some((c) => c.type === x.type && [...c.sources].some((s) => s !== src) && c.events.some((e) => overlaps(e.ev, x, 0.15)));
      if (agreed) continue;
      alone++;
      if (fluent) aloneFluent++;
      aloneList.push(`${r.id.slice(5, 19)} ${x.type} “${x.heard}” @${x.start.toFixed(1)}s`);
    }
    // blocks and pauses: is there a gap between words where they are?
    const ws = [...words].sort((a, b) => a.start - b.start);
    const gapAt = (s: Span) => ws.some((a, i) => i + 1 < ws.length && ws[i + 1].start - a.end >= 0.5 && a.end <= s.start + 0.4 && ws[i + 1].start >= s.end - 0.4);
    for (const k of r.scriptEvents.filter((k) => k.type === "block")) {
      blocksN++;
      if (gapAt(k)) blocksGap++;
    }
    for (const p of r.pauses) {
      pausesN++;
      if (gapAt(p)) pausesGap++;
    }
  }
  console.log(`\n## ${src}  (words in ${covered}/${recs.length} recordings)`);
  console.log("| Type | Natural: caught | type right | right word | Script: caught | type right | right word |");
  console.log("|---|---|---|---|---|---|---|");
  for (const type of TYPES) {
    const t = by[type];
    if (!t) continue;
    const [nn, nc, nt, nw] = t.natural;
    const [sn, sc, st, sw] = t.script;
    console.log(`| ${type} | ${pct(nc, nn)} | ${pct(nt, nn)} | ${pct(nw, nn)} | ${pct(sc, sn)} | ${pct(st, sn)} | ${pct(sw, sn)} |`);
  }
  console.log(`Only this source (no other voter agrees; not scored): ${alone}, of which on fluent T1/T2 readings: ${aloneFluent} in ${fluentMin.toFixed(1)} min`);
  if (aloneList.length) console.log("  " + aloneList.slice(0, 8).join("\n  ") + (aloneList.length > 8 ? `\n  … ${aloneList.length - 8} more` : ""));
  console.log(`Blocks (T7): a word gap ≥ 0.5 s at ${pct(blocksGap, blocksN)}; relaxed pauses (T2): a gap at ${pct(pausesGap, pausesN)}. Text alone cannot tell them apart.`);
  const tot = (o: "natural" | "script") => Object.entries(by).filter(([t]) => t !== "block").reduce((a, [, t]) => a.map((v, i) => v + t[o][i]), [0, 0, 0, 0]);
  const nat = tot("natural");
  const scr = tot("script");
  summary.push(`| ${src} | ${pct(nat[1], nat[0])} | ${pct(nat[2], nat[0])} | ${pct(scr[1], scr[0])} | ${pct(scr[2], scr[0])} | ${pct(scr[3], scr[0])} | ${alone} (${aloneFluent} on T1/T2) |`);
}

// ─── word timing: agreement on script words ────────────────────────────

console.log("\n## Word timing (script words: start vs the median of the other sources; no hand-timed truth exists)");
const timingRows: string[] = [];
for (const src of sourceNames) {
  const errs: number[] = [];
  for (const r of recs) {
    if (!r.script) continue;
    const sw = r.script.words.map(lexNorm);
    const maps = new Map<string, { m: Map<number, number>; l: Lex[] }>();
    for (const s of sourceNames) {
      const l = lexical(r.sources.get(s) ?? []);
      if (l.length) maps.set(s, { m: align(sw, l), l });
    }
    const mine = maps.get(src);
    if (!mine) continue;
    for (const [k, j] of mine.m) {
      const me = mine.l[j];
      if (me.stutterStart) continue;
      const others = [...maps]
        .filter(([s]) => s !== src)
        .map(([, v]) => (v.m.has(k) ? v.l[v.m.get(k)!] : null))
        .filter((x): x is Lex => !!x && !x.stutterStart);
      if (others.length < 2) continue;
      errs.push(Math.abs(me.start - median(others.map((o) => o.start))!) * 1000);
    }
  }
  const md = median(errs);
  timingRows.push(`| ${src} | ${md == null ? "—" : `${Math.round(md)} ms`} | ${pct(errs.filter((x) => x <= 100).length, errs.length)} |`);
}
console.log("| Source | median start difference | within 100 ms |\n|---|---|---|\n" + timingRows.join("\n"));

console.log("\n## Summary (stammer types and fillers, blocks excluded; natural = leave-one-out for voters)");
console.log("| Source | Natural caught | Natural type right | Script caught | Script type right | Script right word | Only this source |");
console.log("|---|---|---|---|---|---|---|");
console.log(summary.join("\n"));

// ─── unsure: at most five, most informative first ──────────────────────

const unsure = recs.flatMap((r) => r.clusters.filter((c) => c.sources.size === 1).map((c) => ({ r, c })));
const rank = (x: { c: Cluster }) => {
  const e = x.c.events[0];
  return (e.ev.kind === "part-word" || e.ev.kind === "hyphenated" || e.ev.kind === "stretched" ? 2 : 0) + (e.src !== "speechmatics" ? 1 : 0) + Math.min(1, x.c.end - x.c.start);
};
console.log(`\n## Unsure (one source only): ${unsure.length}; the five most telling`);
for (const { r, c } of [...unsure].sort((a, b) => rank(b) - rank(a)).slice(0, 5)) {
  const e = c.events[0];
  console.log(`- ${r.id.slice(0, 19)} ${c.type} “${e.ev.heard}” (${e.src}) ${c.start.toFixed(1)}–${c.end.toFixed(1)} s\n  ${LINK(r.id, c.start, c.end)}`);
}

if (WRITE) {
  for (const r of recs) {
    const out = {
      version: 1,
      recordingId: r.id,
      note: "Automatic answer key from scripts/scoreVerbatim.ts. Script events timed from AssemblyAI + ElevenLabs words; natural events: 2+ of AssemblyAI, ElevenLabs, Speechmatics agree (unsure = one source). Your own answers (labels.json, review-answers.json) win.",
      script: r.script?.id ?? null,
      coverage: +r.coverage.toFixed(2),
      words: r.keyWords.map((w) => ({ text: w.text, start: +w.start.toFixed(3), end: +w.end.toFixed(3), guessed: w.guessed || undefined })),
      events: [
        ...r.scriptEvents.map((e) => ({ id: e.id, type: e.type, start: +e.start.toFixed(3), end: +e.end.toFixed(3), origin: "script", word: e.wordIndex ?? null, gap: e.gap || undefined })),
        ...r.userTruth.map((e) => ({ id: e.id, type: e.type, start: +e.start.toFixed(3), end: +e.end.toFixed(3), origin: "natural", via: e.via })),
        ...r.clusters.map((c, i) => ({
          id: `auto-${Math.round(c.start * 1000)}-${i}`,
          type: c.type,
          start: +c.start.toFixed(3),
          end: +c.end.toFixed(3),
          origin: "natural",
          status: c.sources.size >= 2 ? undefined : "unsure",
          sources: [...c.sources],
          heard: Object.fromEntries(c.events.map((x) => [x.src, x.ev.heard])),
        })),
      ].sort((a, b) => a.start - b.start),
      pauses: r.pauses.map((p) => ({ start: +p.start.toFixed(3), end: +p.end.toFixed(3) })),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(join(root, r.id, "autolabels.json"), JSON.stringify(out, null, 2) + "\n");
  }
  console.log(`\nWrote autolabels.json in ${recs.length} recordings.`);
}
