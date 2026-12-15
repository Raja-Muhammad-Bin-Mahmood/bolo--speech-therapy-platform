/**
 * BOLO — one moment, one event (Phase 2 foundation).
 *
 * Several lanes can report the same moment: a DSP block, a block tag on the
 * Speechmatics word, a Deepgram token tag, a pause chip. Phase 1 found up to
 * four markers on one moment, events between words drawn on a word, and
 * repetition runs ("we we we we") marked once per word. This module turns
 * everything the review can show into ONE canonical list:
 *
 * - **Anchors.** A moment sits either ON a word or in the GAP after a word.
 *   Pauses are always gaps. A block is a gap unless at least half of it lies
 *   inside one word: a block is silence or tension before a word, not the
 *   word. Word-level events (fillers, repetitions, prolongations) sit on the
 *   word they overlap; with no real overlap they fall back to the gap.
 * - **Merging.** Everything of one category on the same anchor is one moment,
 *   with every contributing lane listed in `sources`. A repetition run of
 *   the same word (adjacent words, same text) is one moment on its first word.
 * - **Stable ids.** The id is built from the category and the anchor
 *   (`<category>:w<wordStartMs>` or `<category>:g<prevWordStartMs|^>`), so
 *   the same moment gets the same id in the live view and in the review,
 *   which both use the same final words. A gap is named by the word before
 *   it, so a word arriving after the gap doesn't change the id.
 *
 * Detected moments stay suggestions until the user confirms them.
 */
import { verbatimEvents, type VWord } from "./verbatimEvents";
import { mergeAcousticEvents } from "./mergeAcousticEvents";
import type { PassFinding } from "./passAcoustics";
import type { AcousticEvent } from "../hooks/useAcousticAnalysis";

export type MomentCategory =
  | "interjection"
  | "block"
  | "sound_repetition"
  | "word_repetition"
  | "prolongation"
  | "revision"
  | "pause"
  | "fragment"
  | "other";

/** Every raw lane type → one category (shared with the debug evaluator). */
export function momentCategory(raw: string): MomentCategory {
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

/** verbatim = a provider kept a part-word ("per per per Paris"):
 *  src/lib/verbatimEvents.ts on the Speechmatics final words.
 *  verbatimPass = the after-Stop verbatim pass (ElevenLabs Scribe v2, verbatim),
 *  read with the same rules.
 *  passTiming = the session audio judged at the verbatim pass's word times
 *  (lib/passAcoustics: held sounds into a word, silent mid-phrase gaps). */
export type MomentLane = "dsp" | "tag" | "token" | "pause" | "verbatim" | "verbatimPass" | "passTiming" | "manual";

/** How sure Bolo is, shown before the user answers:
 *  likely   two lanes agree, or a provider tagged the word itself;
 *  possible one weak lane alone: the verbatim pass alone, or the acoustic
 *           lane alone (silence or a held sound with no word evidence).
 *  Either way it stays a suggestion until the user confirms it. */
export type MomentCertainty = "likely" | "possible";

/** One raw report from one lane (times in seconds, session clock). */
export interface MomentSource {
  lane: MomentLane;
  type: string;
  start: number;
  end: number;
  /** Start (ms) of the word the lane put it on, if any. */
  wordStartMs?: number;
  /** The lane's own word text (live token lane), when known. */
  text?: string;
  /** A live report folded into a stammer the verbatim pass found: shown as
   *  part of that moment, but not counted as a second lane agreeing. */
  absorbed?: boolean;
  /** Why the passTiming lane reported it (shown in the marker's title). */
  evidence?: string;
}

/** A word the transcript shows (times in seconds, session clock). */
export interface MomentWord {
  text: string;
  start: number;
  end: number;
  /** Which provider transcribed it (deepgram / speechmatics), if known. */
  provider?: string;
}

export interface SessionMoment {
  id: string;
  category: MomentCategory;
  anchor: "word" | "gap";
  /** Word index (into the words given) for a word anchor. */
  wordIndex?: number;
  word?: string;
  /** Word anchor: the word's own times (seconds). */
  wordStart?: number;
  wordEnd?: number;
  /** Gap anchor: index of the word before the gap (-1 = before the first word). */
  afterIndex?: number;
  start: number;
  end: number;
  sources: MomentSource[];
  certainty: MomentCertainty;
}

/** A cut-off word this close to a word-repetition run belongs to it. */
const CUT_IN_RUN_SEC = 0.5;
/** At least this share of a block inside one word puts it on that word. */
const BLOCK_ON_WORD_SHARE = 0.5;
/** Word-level events need this share of the event inside the word. */
const WORD_MIN_SHARE = 0.15;

function overlapShare(s: { start: number; end: number }, w: MomentWord): number {
  const dur = s.end - s.start;
  const inter = Math.min(s.end, w.end) - Math.max(s.start, w.start);
  if (inter <= 0) return 0;
  return dur > 0 ? inter / dur : 1;
}

function norm(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9']/g, "");
}

/** The words moments are anchored to, in order (empty words dropped).
 *  wordIndex / afterIndex index into THIS list. */
export function momentWords(wordsIn: readonly MomentWord[]): MomentWord[] {
  return [...wordsIn].filter((w) => norm(w.text) !== "").sort((a, b) => a.start - b.start);
}

const WEAK_ALONE = new Set<MomentLane>(["verbatimPass", "dsp", "passTiming"]);
/** Kinds a verbatim transcript can see (blocks and prolongations it can't). */
const TEXT_KINDS = new Set<MomentCategory>(["sound_repetition", "word_repetition", "revision", "interjection", "fragment"]);
const LIVE_LANES = new Set<MomentLane>(["token", "tag", "dsp"]);
export function certaintyOf(sources: readonly MomentSource[], category?: MomentCategory, afterVerbatimPass = false): MomentCertainty {
  const lanes = new Set(sources.filter((s) => !s.absorbed).map((s) => s.lane));
  if (lanes.has("manual")) return "likely";
  if (lanes.size === 1 && WEAK_ALONE.has([...lanes][0])) return "possible";
  // A block needs struggle evidence: one live lane alone is a guess.
  if (category === "block" && lanes.size === 1 && LIVE_LANES.has([...lanes][0])) return "possible";
  // After the verbatim pass, a text-kind event it didn't hear, reported
  // only by the live lanes, is a guess.
  if (afterVerbatimPass && category && TEXT_KINDS.has(category) && [...lanes].every((l) => LIVE_LANES.has(l))) return "possible";
  return "likely";
}

function wordKey(w: MomentWord): string {
  return String(Math.round(w.start * 1000));
}

/** Index of the last word that starts before `t` (-1 if none). */
function wordBefore(words: MomentWord[], t: number): number {
  let idx = -1;
  for (let i = 0; i < words.length; i++) {
    if (words[i].start < t) idx = i;
    else break;
  }
  return idx;
}

function bestWord(words: MomentWord[], s: MomentSource): { idx: number; share: number } {
  // A lane that names its word wins (token and tag lanes do).
  if (s.wordStartMs != null) {
    const idx = words.findIndex((w) => Math.round(w.start * 1000) === s.wordStartMs);
    if (idx >= 0) return { idx, share: 1 };
  }
  let idx = -1;
  let share = 0;
  for (let i = 0; i < words.length; i++) {
    const r = overlapShare(s, words[i]);
    if (r > share) {
      share = r;
      idx = i;
    }
  }
  return { idx, share };
}

export function buildMoments(wordsIn: readonly MomentWord[], sourcesIn: readonly MomentSource[], opts: { afterVerbatimPass?: boolean } = {}): SessionMoment[] {
  const words = momentWords(wordsIn);
  const byId = new Map<string, SessionMoment>();

  for (const s of sourcesIn) {
    const category = momentCategory(s.type);
    if (category === "other") continue;
    let wordIdx: number | null = null;
    if (category !== "pause") {
      const { idx, share } = bestWord(words, s);
      const need = category === "block" && s.wordStartMs == null ? BLOCK_ON_WORD_SHARE : WORD_MIN_SHARE;
      if (idx >= 0 && share >= need) wordIdx = idx;
    }
    let id: string;
    let m: Partial<SessionMoment>;
    if (wordIdx != null) {
      id = `${category}:w${wordKey(words[wordIdx])}`;
      const w = words[wordIdx];
      m = { anchor: "word", wordIndex: wordIdx, word: w.text, wordStart: w.start, wordEnd: w.end };
    } else {
      const after = wordBefore(words, (s.start + s.end) / 2);
      id = `${category}:g${after >= 0 ? wordKey(words[after]) : "^"}`;
      m = { anchor: "gap", afterIndex: after };
    }
    const prev = byId.get(id);
    if (prev) {
      prev.sources.push(s);
      prev.start = Math.min(prev.start, s.start);
      prev.end = Math.max(prev.end, s.end);
    } else {
      byId.set(id, { id, category, start: s.start, end: s.end, sources: [s], certainty: "likely", ...m } as SessionMoment);
    }
  }

  // Repetition runs: "we we we we" on adjacent words is one moment. And
  // one filler heard by BOTH providers, drawn as two neighbouring words
  // ("Um" from Speechmatics, "um" from Deepgram 0.7 s later), is one moment.
  const out = [...byId.values()].sort((a, b) => a.start - b.start);
  const merged: SessionMoment[] = [];
  // Compare with the last moment of the SAME category: a gap moment of
  // another kind (a pause, a block) between the two words doesn't split it.
  const lastOf = new Map<MomentCategory, SessionMoment>();
  for (const m of out) {
    const last = lastOf.get(m.category);
    const runEnd = last?.wordIndex != null ? lastRunIndex(last) : null;
    const sameRun =
      last != null &&
      m.anchor === "word" &&
      last.anchor === "word" &&
      m.category === last.category &&
      runEnd != null &&
      m.wordIndex === runEnd + 1 &&
      norm(words[m.wordIndex!].text) === norm(words[last.wordIndex!].text);
    const repetitionRun = sameRun && (m.category === "word_repetition" || m.category === "sound_repetition");
    // a restart spans words: restart reports on neighbouring words are one
    const restartRun =
      last != null &&
      m.category === "revision" &&
      last.category === "revision" &&
      m.anchor === "word" &&
      last.anchor === "word" &&
      runEnd != null &&
      m.wordIndex === runEnd + 1;
    // a held sound that runs into the next word ("Mm-mm" → "my") is one
    const prolongationRun =
      last != null &&
      m.category === "prolongation" &&
      last.category === "prolongation" &&
      m.anchor === "word" &&
      last.anchor === "word" &&
      runEnd != null &&
      m.wordIndex === runEnd + 1;
    const fillerEcho =
      sameRun &&
      m.category === "interjection" &&
      words[m.wordIndex!].provider != null &&
      words[last!.wordIndex!].provider != null &&
      words[m.wordIndex!].provider !== words[last!.wordIndex!].provider;
    if (last && (repetitionRun || fillerEcho || restartRun || prolongationRun)) {
      last.sources.push(...m.sources);
      last.start = Math.min(last.start, m.start);
      last.end = Math.max(last.end, m.end);
      last.wordEnd = Math.max(last.wordEnd ?? m.wordEnd!, m.wordEnd!);
      runIndex.set(last, m.wordIndex!);
      continue;
    }
    merged.push(m);
    lastOf.set(m.category, m);
  }
  // A cut-off attempt inside a word-repetition run ("to, to, g-- to go") is
  // part of that run, not a moment of its own.
  const runs = merged.filter((m) => m.category === "word_repetition");
  const kept: SessionMoment[] = [];
  for (const m of merged) {
    const cut = (m.category === "sound_repetition" || m.category === "fragment") && m.anchor === "word" && /[-–—]\W*$/.test(m.word ?? "");
    const run = cut ? runs.find((r) => m.start <= r.end + CUT_IN_RUN_SEC && m.end >= r.start - CUT_IN_RUN_SEC) : undefined;
    if (run) {
      run.sources.push(...m.sources);
      run.start = Math.min(run.start, m.start);
      run.end = Math.max(run.end, m.end);
      continue;
    }
    kept.push(m);
  }
  for (const m of kept) m.certainty = certaintyOf(m.sources, m.category, opts.afterVerbatimPass);
  return kept.filter(restartShown).sort((a, b) => a.start - b.start);
}

/** Rule switches for the tuning script (scripts/tunePass.mjs); the app never changes them. */
export const momentTuning = {
  /** a restart shows only when the verbatim pass heard it ("Tues—"), two
   *  lanes agree, or the user marked it: one live lane's guess alone was
   *  the biggest source of false alarms (52 of 55 over 23 takes) */
  restartNeedsSupport: true,
};

function restartShown(m: SessionMoment): boolean {
  if (m.category !== "revision" || !momentTuning.restartNeedsSupport) return true;
  const lanes = new Set(m.sources.filter((s) => !s.absorbed).map((s) => s.lane));
  return lanes.has("verbatimPass") || lanes.has("manual") || lanes.size >= 2;
}

// Highest word index absorbed into a run moment (kept off the public shape).
const runIndex = new WeakMap<SessionMoment, number>();
function lastRunIndex(m: SessionMoment): number | null {
  return runIndex.get(m) ?? m.wordIndex ?? null;
}

// ─── Adapter: what the live view / review actually show ───────────────────

interface TokenLike {
  word: string;
  startTimeMs: number;
  endTimeMs: number;
  source?: string;
  isDisfluency?: boolean;
  disfluency?: { type: string } | null;
  disfluencyType?: string;
}
interface TimedEvent {
  type: string;
  startTime: number;
  endTime: number;
}
interface PauseLike extends TimedEvent {
  shouldColor?: boolean;
}

/**
 * Moments from the session's shown transcript: the token array, the
 * Speechmatics word tags (only those on a shown Speechmatics word), the
 * merged DSP events and the coloured pause chips — plus the Speechmatics
 * part-words (every Speechmatics word, shown or hidden behind a Deepgram
 * duplicate): "per per per Paris" is a sound repetition on "Paris".
 */
export function momentsFromSession(p: {
  tokens: readonly TokenLike[];
  hiddenKeys?: readonly string[] | ReadonlySet<string>;
  wordTags?: Iterable<[string, string]>;
  dspEvents?: readonly TimedEvent[];
  pauseEvents?: readonly PauseLike[];
  /** After Stop: the verbatim pass's verbatim words (session clock). When
   *  given, they are the words the review shows; the live lanes attach to
   *  them by time. */
  verbatimPassWords?: readonly VWord[];
  /** more reports to merge in (the user's own annotations: lane "manual") */
  extraSources?: readonly MomentSource[];
  /** After Stop: the acoustic rules at the verbatim pass's word times
   *  (lib/passAcoustics), same clock as verbatimPassWords. */
  passFindings?: readonly PassFinding[];
}): SessionMoment[] {
  const hidden = p.hiddenKeys instanceof Set ? p.hiddenKeys : new Set(p.hiddenKeys ?? []);
  const shown = p.tokens.filter(
    (t) => !(t.source === "speechmatics" && hidden.has(`${t.startTimeMs}-${t.endTimeMs}`))
  );
  const passWords = p.verbatimPassWords && p.verbatimPassWords.length ? p.verbatimPassWords : null;
  const words = reviewWords(p);
  // On the verbatim-pass words a live lane's own word key no longer names a shown
  // word: those sources attach by time instead.
  const onLive = (ms: number) => (passWords ? undefined : ms);
  const sources: MomentSource[] = [];
  const smShown = new Set(shown.filter((t) => t.source === "speechmatics").map((t) => `${t.startTimeMs}-${t.endTimeMs}`));
  for (const t of shown) {
    const type = t.disfluency?.type ?? (t.isDisfluency ? t.disfluencyType : undefined);
    if (type) sources.push({ lane: "token", type, start: t.startTimeMs / 1000, end: t.endTimeMs / 1000, wordStartMs: onLive(Math.round(t.startTimeMs)), text: t.word });
  }
  for (const [key, tag] of p.wordTags ?? []) {
    if (!smShown.has(key)) continue; // a tag on a word the transcript doesn't show isn't on screen
    const [s, e] = key.split("-").map(Number);
    if (!Number.isFinite(s)) continue;
    // Blocks are never word tags: they become gap moments via the DSP lane.
    if (momentCategory(tag) === "block") continue;
    sources.push({ lane: "tag", type: tag, start: s / 1000, end: (Number.isFinite(e) ? e : s) / 1000, wordStartMs: onLive(Math.round(s)) });
  }
  for (const e of p.dspEvents ?? []) sources.push({ lane: "dsp", type: e.type, start: e.startTime, end: e.endTime });
  sources.push(...partWordSources(p.tokens, words));
  if (passWords) {
    const pass = verbatimPassSources(passWords, p.passFindings ?? []);
    const timing = passTimingSources(passWords, p.passFindings ?? []);
    const judged = judgeLiveAfterPass(sources, [...pass, ...timing], words);
    sources.length = 0;
    sources.push(...judged, ...pass, ...timing);
  }
  sources.push(...(p.extraSources ?? []));
  for (const pe of p.pauseEvents ?? []) {
    if (pe.shouldColor === false) continue;
    sources.push({ lane: "pause", type: pe.type, start: pe.startTime, end: pe.endTime });
  }
  return buildMoments(words, sources, { afterVerbatimPass: !!passWords });
}

/** The words the review shows (before momentWords' filter): the verbatim-pass
 *  words when there are any, else the shown live tokens. */
export function reviewWords(p: {
  tokens: readonly TokenLike[];
  hiddenKeys?: readonly string[] | ReadonlySet<string>;
  verbatimPassWords?: readonly VWord[];
}): MomentWord[] {
  if (p.verbatimPassWords && p.verbatimPassWords.length) return p.verbatimPassWords.map((w) => ({ text: w.text, start: w.start, end: w.end, provider: "verbatimPass" }));
  const hidden = p.hiddenKeys instanceof Set ? p.hiddenKeys : new Set(p.hiddenKeys ?? []);
  return p.tokens
    .filter((t) => !(t.source === "speechmatics" && hidden.has(`${t.startTimeMs}-${t.endTimeMs}`)))
    .map((t) => ({ text: t.word, start: t.startTimeMs / 1000, end: t.endTimeMs / 1000, provider: t.source }));
}

/** Speechmatics part-words and fragments as evidence (Phase 3). Only real
 *  fragments count here ("per per per", "p-p-paris", "b-"): whole-word
 *  repetitions and fillers already come from the token lane. The moment
 *  sits on the attempted word when the transcript shows it. */
function partWordSources(tokens: readonly TokenLike[], shown: readonly MomentWord[]): MomentSource[] {
  const sm = tokens
    .filter((t) => t.source === "speechmatics")
    .map((t) => ({ text: t.word, start: t.startTimeMs / 1000, end: t.endTimeMs / 1000 }));
  const out: MomentSource[] = [];
  for (const e of verbatimEvents(sm)) {
    if (e.type !== "sound_repetition") continue;
    const t = e.target;
    // the shown word at the target's place (it may be the Deepgram copy)
    const onWord = t ? shown.find((w) => Math.min(w.end, t.end) - Math.max(w.start, t.start) > 0.5 * Math.min(w.end - w.start, t.end - t.start)) : undefined;
    out.push(
      onWord
        ? { lane: "verbatim", type: "sound_repetition", start: onWord.start, end: onWord.end, wordStartMs: Math.round(onWord.start * 1000) }
        : { lane: "verbatim", type: "sound_repetition", start: e.start, end: e.end }
    );
  }
  return out;
}

/** The verbatim pass read with the shared rules. The words are the shown
 *  words here, so an event with a target sits on that word. A word the
 *  acoustic rules call one held sound ("Mm-mm") is a prolongation there,
 *  not a sound repetition. */
function verbatimPassSources(words: readonly VWord[], findings: readonly PassFinding[]): MomentSource[] {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  // the words a held sound takes over ("Mm," and "m-mm," in "Mm, m-mm, my")
  const held = new Set(
    findings
      .filter((f) => f.replacesRepetition && f.wordIndex != null)
      .flatMap((f) => f.absorbs ?? [f.wordIndex!])
      .filter((k) => sorted[k])
      .map((k) => Math.round(sorted[k].start * 1000))
  );
  return verbatimEvents(words)
    .filter((e) => !((e.type === "sound_repetition" || e.type === "interjection") && e.target && held.has(Math.round(e.target.start * 1000))))
    .map((e) =>
    // a restart sits on the word the abandoned phrase began with
    e.target && (e.type !== "revision" || e.kind === "restart")
      ? { lane: "verbatimPass" as const, type: e.type, start: e.start, end: e.end, wordStartMs: Math.round(e.target.start * 1000) }
      : { lane: "verbatimPass" as const, type: e.type, start: e.start, end: e.end }
    );
}

/** The acoustic rules' findings as moment sources: a prolongation on its
 *  word, a block in its gap. */
function passTimingSources(words: readonly VWord[], findings: readonly PassFinding[]): MomentSource[] {
  const sorted = [...words].sort((a, b) => a.start - b.start);
  return findings.map((f) =>
    f.type === "prolongation" && f.wordIndex != null && sorted[f.wordIndex]
      ? { lane: "passTiming" as const, type: "prolongation", start: f.start, end: f.end, wordStartMs: Math.round(sorted[f.wordIndex].start * 1000), evidence: f.evidence }
      : { lane: "passTiming" as const, type: f.type, start: f.start, end: f.end, evidence: f.evidence }
  );
}

/** Stammer kinds a live report can be part of. */
const STRUGGLE = new Set<MomentCategory>(["sound_repetition", "word_repetition", "revision", "prolongation", "fragment", "block"]);
/** How far outside a stammer a live report still counts as part of it. */
const ABSORB_PAD_SEC = 0.3;
/** How far a live filler may sit from the pass's copy of the same word. */
const FILLER_SNAP_SEC = 1.0;

/**
 * After Stop, judge the live lanes against the verbatim pass's words:
 *  - an acoustic (dsp) report, or a live block, that overlaps a stammer the
 *    pass or the acoustic rules found is part of that moment (absorbed);
 *  - a live block anywhere else must sit in a gap the acoustic rules call a
 *    block, or it is dropped: a block marker in a short pause, at a comma
 *    or inside a fluent word isn't a block;
 *  - a live filler drawn just off the pass's copy of the same word snaps to
 *    that word.
 * Everything else passes through unchanged.
 */
function judgeLiveAfterPass(live: readonly MomentSource[], after: readonly MomentSource[], words: readonly MomentWord[]): MomentSource[] {
  // (a live block in a block gap isn't absorbed: it is a second lane agreeing)
  const spans = after.filter((a) => STRUGGLE.has(momentCategory(a.type)) && momentCategory(a.type) !== "block");
  const blockGaps = after.filter((a) => a.lane === "passTiming" && momentCategory(a.type) === "block");
  const out: MomentSource[] = [];
  for (const s of live) {
    const cat = momentCategory(s.type);
    const liveLane = s.lane === "dsp" || s.lane === "token" || s.lane === "tag";
    const judged = s.lane === "dsp" || (liveLane && cat === "block");
    if (judged) {
      let span = spans.find((a) => Math.min(a.end + ABSORB_PAD_SEC, s.end) - Math.max(a.start - ABSORB_PAD_SEC, s.start) > 0);
      // the acoustic lane also hears a struggle start in the gap before the
      // word ("had … fff-fish"): a report there, with no word between it
      // and a stammered word, is part of that word's moment
      if (!span && s.lane === "dsp" && cat !== "block") {
        const next = words.find((w) => w.start >= s.end - 0.02);
        const between = next && words.some((w) => w.start >= s.end - 0.02 && w.start < next.start);
        if (next && !between) span = spans.find((a) => a.wordStartMs === Math.round(next.start * 1000));
      }
      if (span) {
        out.push({ lane: s.lane, type: span.type, start: span.start, end: span.end, wordStartMs: span.wordStartMs, absorbed: true });
        continue;
      }
      if (cat === "block") {
        const gap = blockGaps.find((g) => Math.min(g.end, s.end) - Math.max(g.start, s.start) > 0);
        if (gap) out.push({ ...s, start: gap.start, end: gap.end });
        continue;
      }
    }
    if (liveLane && cat === "interjection" && s.text && !words.some((w) => Math.min(w.end, s.end) - Math.max(w.start, s.start) > 0)) {
      const t = norm(s.text);
      let w: MomentWord | undefined;
      for (const x of words)
        if (norm(x.text) === t && Math.abs(x.start - s.start) <= FILLER_SNAP_SEC && (!w || Math.abs(x.start - s.start) < Math.abs(w.start - s.start))) w = x;
      if (w) {
        out.push({ ...s, wordStartMs: Math.round(w.start * 1000) });
        continue;
      }
    }
    out.push(s);
  }
  return out;
}

/**
 * The review's moments from a saved analysis payload: the one recipe shared
 * by the review screen (pages/Analysis) and the recording checks
 * (lib/debug/evaluate), so the checks score what the screen shows.
 * `verbatimPassWords` are on the session clock.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function momentsFromPayload(data: any, opts: { verbatimPassWords?: readonly VWord[]; extraSources?: readonly MomentSource[]; passFindings?: readonly PassFinding[] } = {}): SessionMoment[] {
  const arr = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  return momentsFromSession({
    tokens: arr<TokenLike>(data?.transcriptTokens),
    hiddenKeys: arr<string>(data?.transcriptHiddenKeys),
    wordTags: arr<[string, string]>(data?.wordTags),
    dspEvents: mergeAcousticEvents(arr<AcousticEvent>(data?.acousticEvents), arr<AcousticEvent>(data?.sensorEvents)),
    pauseEvents: arr<PauseLike>(data?.pauseEvents),
    verbatimPassWords: opts.verbatimPassWords,
    extraSources: opts.extraSources,
    passFindings: opts.passFindings,
  });
}
