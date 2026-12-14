/**
 * BOLO — evaluate one debug recording against ground truth (pure).
 *
 * "App moments" are everything the user could see as a marker, gathered
 * from the review payload and mapped to audio time:
 *   dsp      merged acoustic + sensor events (the Detection Feed chips)
 *   pause    pause events the app coloured (pause / hesitation chips)
 *   tag      word tags from session analysis (transcript highlights)
 *   token    Deepgram-lane token disfluency tags (purple underlines)
 * Each is mapped to one ground-truth category so the same moment can be
 * compared across sources.
 */
import { mergeAcousticEvents } from "../mergeAcousticEvents";
import type { AcousticEvent } from "../../hooks/useAcousticAnalysis";
import { confirmedEvents, reviewPayload, type LabelEvent, type LabelType, type LabelWord, type Labels, type ProvWord, type RecLine, type RecTiming } from "./recordingModel";
import type { TestScript } from "./testScripts";
import { momentsFromPayload, type SessionMoment } from "../sessionMoments";
import { energyTrack, passFindings } from "../passAcoustics";

export type Category = LabelType | "fragment" | "other";

export function categoryOf(raw: string): Category {
  switch (raw) {
    case "filler":
    case "interjection":
      return "interjection";
    case "block":
    case "silent_block":
    case "tonic_block":
      return "block";
    case "repetition":
    case "stutter":
    case "sound_repetition":
      return "sound_repetition";
    case "word_repetition":
    case "phrase_repetition":
      return "word_repetition";
    case "prolongation":
    case "stammer":
      return "prolongation";
    case "revision":
      return "revision";
    case "pause":
    case "hesitation":
    case "hesitation_sequence":
    case "natural":
    case "thinking":
    case "awkward":
    case "severe":
      return "pause";
    case "fragment":
      return "fragment";
    default:
      return "other";
  }
}

export interface AppMoment {
  source: "dsp" | "pause" | "tag" | "token";
  raw: string;
  category: Category;
  start: number;
  end: number;
  word?: string;
  /** Stable moment id (Phase 2 payloads). */
  id?: string;
  /** how the review draws it (solid "likely" / dashed "possible") */
  certainty?: "likely" | "possible";
}

/**
 * Ids of the moments the live view showed once the last finals were in
 * (the `finals.waited` line, just before the review is built; the page
 * resets its lists after that).
 */
export function liveMomentIds(lines: RecLine[]): Set<string> | null {
  let state: Set<string> | null = null;
  for (const l of lines) {
    if (l.k === "finals.waited" || l.k === "review") break;
    if (l.k !== "tap.moments") continue;
    state ??= new Set();
    for (const c of l.changed ?? []) state.add(String(c.key));
    for (const r of l.removed ?? []) state.delete(String(r));
  }
  return state;
}

function toAppMoments(moments: readonly SessionMoment[], off: number): AppMoment[] {
  const out: AppMoment[] = [];
  for (const m of moments) {
    const raw = [...new Set(m.sources.map((s) => `${s.lane}:${s.type}`))].join("+");
    if (m.anchor === "word")
      out.push({ source: "token", raw, category: m.category as Category, start: (m.wordStart ?? m.start) + off, end: (m.wordEnd ?? m.end) + off, word: m.word, id: m.id, certainty: m.certainty });
    else
      out.push({ source: m.category === "pause" ? "pause" : "dsp", raw, category: m.category as Category, start: m.start + off, end: m.end + off, id: m.id, certainty: m.certainty });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * The full after-Stop review: the saved live payload plus the verbatim
 * pass's words (`passWords`, AUDIO time, as saved by the bake-off in
 * recordings/<id>/verbatim/<provider>.words.json), merged exactly as the
 * review screen merges them (sessionMoments.momentsFromPayload).
 */
export function afterStopMoments(
  lines: RecLine[],
  timing: RecTiming,
  passWords: readonly { text: string; start: number; end: number }[],
  /** the recording's audio (audio clock): enables the acoustic rules */
  audio?: { samples: Int16Array; sampleRate: number }
): AppMoment[] {
  const p0 = reviewPayload(lines);
  const p = p0?.speech ?? p0;
  if (!p) return [];
  const off = timing.sessionToAudio ?? 0;
  const words = passWords.map((w) => ({ text: w.text, start: w.start - off, end: w.end - off }));
  const findings = audio ? passFindings(words, energyTrack(audio.samples, audio.sampleRate), off) : undefined;
  return toAppMoments(momentsFromPayload(p, { verbatimPassWords: words, passFindings: findings }), off);
}

export function appMoments(lines: RecLine[], timing: RecTiming): AppMoment[] {
  const p0 = reviewPayload(lines);
  const p = p0?.speech ?? p0;
  if (!p) return [];
  const off = timing.sessionToAudio ?? 0;
  const out: AppMoment[] = [];
  // Since Phase 2 the review carries one merged moment per event
  // (lib/sessionMoments): count those. Older runs: every lane's marker.
  if (Array.isArray(p.moments)) return toAppMoments(p.moments as SessionMoment[], off);
  const merged = mergeAcousticEvents((p.acousticEvents ?? []) as AcousticEvent[], (p.sensorEvents ?? []) as AcousticEvent[]);
  for (const e of merged) {
    out.push({ source: "dsp", raw: e.type, category: categoryOf(e.type), start: e.startTime + off, end: e.endTime + off });
  }
  for (const pe of p.pauseEvents ?? []) {
    if (!pe.shouldColor) continue;
    out.push({ source: "pause", raw: pe.type, category: categoryOf(pe.type) === "other" ? "pause" : categoryOf(pe.type), start: pe.startTime + off, end: pe.endTime + off });
  }
  const tokens: any[] = p.transcriptTokens ?? [];
  const wordAt = (sMs: number, eMs: number) =>
    tokens.find((t) => Math.min(t.endTimeMs, eMs) - Math.max(t.startTimeMs, sMs) > 0)?.word as string | undefined;
  for (const [key, tag] of (p.wordTags ?? []) as [string, string][]) {
    const [s, e] = key.split("-").map(Number);
    if (!Number.isFinite(s)) continue;
    out.push({ source: "tag", raw: tag, category: categoryOf(tag), start: s / 1000 + off, end: (Number.isFinite(e) ? e : s) / 1000 + off, word: wordAt(s, e) });
  }
  for (const t of tokens) {
    const type = t.disfluency?.type ?? (t.isDisfluency ? t.disfluencyType : null);
    if (!type) continue;
    out.push({ source: "token", raw: type, category: categoryOf(type), start: t.startTimeMs / 1000 + off, end: t.endTimeMs / 1000 + off, word: t.word });
  }
  return out.sort((a, b) => a.start - b.start);
}

// ─── word alignment (script ↔ provider) ────────────────────────────────

/** Comparison form: lowercase, no punctuation, stutter spellings collapsed. */
export function normWord(s: string): string {
  let x = s.toLowerCase().replace(/[^a-z0-9'\- ]/g, "").trim();
  const parts = x.split("-").filter(Boolean);
  if (parts.length > 1) x = parts[parts.length - 1];
  x = x.replace(/(.)\1{2,}/g, "$1");
  return x;
}

function similar(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return true;
  const d = lev(a, b);
  return d <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 4));
}

function lev(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

/** Map each script word to a provider word index (or -1), by edit-distance DP. */
export function alignWords(script: string[], prov: string[]): number[] {
  const S = script.map(normWord);
  const P = prov.map(normWord);
  const n = S.length;
  const m = P.length;
  const cost = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) cost[i][0] = i;
  for (let j = 0; j <= m; j++) cost[0][j] = j;
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      cost[i][j] = Math.min(cost[i - 1][j] + 1, cost[i][j - 1] + 1, cost[i - 1][j - 1] + (similar(S[i - 1], P[j - 1]) ? 0 : 1.5));
  const map = new Array<number>(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (cost[i][j] === cost[i - 1][j - 1] + (similar(S[i - 1], P[j - 1]) ? 0 : 1.5)) {
      if (similar(S[i - 1], P[j - 1])) map[i - 1] = j - 1;
      i--;
      j--;
    } else if (cost[i][j] === cost[i - 1][j] + 1) i--;
    else j--;
  }
  return map;
}

/** Script words with times taken from the aligned provider words; missing
 *  ones are interpolated between neighbours (flagged `guessed`). */
export function truthWords(script: TestScript, prov: ProvWord[], durationSec: number): (LabelWord & { guessed: boolean })[] {
  const map = alignWords(script.words, prov.map((p) => p.text));
  const out = script.words.map((text, i) => {
    const j = map[i];
    return j >= 0
      ? { text, start: +prov[j].start.toFixed(3), end: +prov[j].end.toFixed(3), guessed: false }
      : { text, start: NaN, end: NaN, guessed: true };
  });
  for (let i = 0; i < out.length; i++) {
    if (!out[i].guessed) continue;
    let a = i - 1;
    while (a >= 0 && out[a].guessed) a--;
    let b = i + 1;
    while (b < out.length && out[b].guessed) b++;
    const lo = a >= 0 ? out[a].end : 0;
    const hi = b < out.length ? out[b].start : durationSec;
    const k = b - a - 1;
    const step = (hi - lo) / (k + 1);
    const pos = i - a;
    const s = lo + step * (pos - 0.5);
    out[i].start = +s.toFixed(3);
    out[i].end = +(s + Math.min(0.35, step * 0.8)).toFixed(3);
  }
  return out;
}

export function regionOf(ev: { from: number; to?: number; where: "on" | "gapBefore" }, words: LabelWord[]): [number, number] {
  const a = words[ev.from];
  if (ev.where === "on") return [a.start, words[ev.to ?? ev.from].end];
  const prev = words[ev.from - 1];
  return [prev ? prev.end : Math.max(0, a.start - 1.2), a.start];
}

/** labels.json pre-filled from a test script (the user only fixes timing). */
export function prefillLabels(recordingId: string, script: TestScript, words: LabelWord[]): Labels & { prefilledFrom: string } {
  const events: LabelEvent[] = script.events.map((e, i) => {
    const [s, en] = regionOf(e, words);
    return { id: `${script.id}-e${i}`, type: e.type, start: +s.toFixed(3), end: +Math.max(en, s + 0.05).toFixed(3), word: e.where === "on" ? e.from : null, certain: true, origin: "script" };
  });
  script.pausesBefore.forEach((wi, i) => {
    const [s, en] = regionOf({ from: wi, where: "gapBefore" }, words);
    events.push({ id: `${script.id}-p${i}`, type: "pause", start: +s.toFixed(3), end: +Math.max(en, s + 0.05).toFixed(3), word: null, certain: true, origin: "script" });
  });
  return {
    version: 1,
    recordingId,
    words: words.map(({ text, start, end }) => ({ text, start, end })),
    events: events.sort((a, b) => a.start - b.start),
    notes: `Pre-filled from test script ${script.id} (${script.title}). Check the timing on the labelling page.`,
    updatedAt: new Date().toISOString(),
    prefilledFrom: script.id,
  };
}

// ─── scoring against labels ────────────────────────────────────────────

const STUTTER_LIKE = new Set<Category>(["sound_repetition", "word_repetition", "prolongation", "block", "revision", "fragment", "other"]);
const TOL = 0.15;

export interface EvalResult {
  hits: { expected: LabelEvent; by: AppMoment[]; placement: "right" | "wrong-word" }[];
  misses: LabelEvent[];
  falseAlarms: AppMoment[];
  pauseChips: AppMoment[];
  /** largest number of markers the app drew for one moment */
  maxMarkersPerMoment: number;
  wordsHeard: number;
}

export function evaluateLabels(labels: Labels, moments: AppMoment[], wordsHeard: number): EvalResult {
  const expected = confirmedEvents(labels).filter((e) => e.type !== "pause");
  const used = new Set<AppMoment>();
  const hits: EvalResult["hits"] = [];
  const misses: LabelEvent[] = [];
  for (const ev of expected) {
    const by = moments.filter(
      (m) => m.category === ev.type && Math.min(m.end, ev.end + TOL) - Math.max(m.start, ev.start - TOL) > 0
    );
    if (by.length === 0) {
      misses.push(ev);
      continue;
    }
    by.forEach((m) => used.add(m));
    let placement: "right" | "wrong-word" = "right";
    if (ev.word == null) {
      // A gap event drawn on the word BEFORE the gap is misplaced.
      const prevWordEnd = Math.max(-Infinity, ...labels.words.filter((w) => w.end <= ev.start + 0.05).map((w) => w.end));
      if (by.every((m) => (m.source === "tag" || m.source === "token") && m.end <= ev.start + 0.05 && m.end >= prevWordEnd - 0.05)) placement = "wrong-word";
    } else if (ev.type === "word_repetition") {
      // every word of the run is the repeated word: on any of them is right
      if (by.every((m) => (m.source === "tag" || m.source === "token") && Math.min(m.end, ev.end) - Math.max(m.start, ev.start) <= 0)) placement = "wrong-word";
    } else {
      const w = labels.words[ev.word];
      if (w && by.every((m) => (m.source === "tag" || m.source === "token") && Math.min(m.end, w.end) - Math.max(m.start, w.start) <= 0)) placement = "wrong-word";
    }
    hits.push({ expected: ev, by, placement });
  }
  // Spots nobody has decided yet (unsure, unanswered candidates) are
  // neither truth nor false alarms.
  const open = labels.events.filter((e) => e.status === "candidate");
  const falseAlarms = moments.filter(
    (m) =>
      !used.has(m) &&
      (STUTTER_LIKE.has(m.category) || m.category === "interjection") &&
      !open.some((o) => Math.min(m.end, o.end + TOL) - Math.max(m.start, o.start - TOL) > 0)
  );
  const pauseChips = moments.filter((m) => m.category === "pause");
  // markers per moment: cluster everything the user could see by overlap
  let maxMarkers = 0;
  const sorted = [...moments].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    let c = 1;
    for (let j = i + 1; j < sorted.length && sorted[j].start <= sorted[i].end + 0.05; j++) c++;
    maxMarkers = Math.max(maxMarkers, c);
  }
  return { hits, misses, falseAlarms, pauseChips, maxMarkersPerMoment: maxMarkers, wordsHeard };
}

export function countBy<T>(xs: T[], key: (x: T) => string): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m.entries()].map(([k, v]) => `${k}×${v}`).join(", ") || "none";
}
