import { useState, useRef, useCallback, useEffect } from "react";
import type { TranscriptChunk } from "./useSpeechmaticsWS";
import type { AcousticEvent } from "./useAcousticAnalysis";
import { alignScript } from "../lib/scriptAlign";
import {
  detectPauses,
  type PauseEvent,
  type FinalWordLike,
} from "../lib/pauseDetector";

// ─── Types ──────────────────────────────────────────────────────────────

export type TokenState =
  | "unread"
  | "current"
  | "matched"
  | "disfluent"
  /** another word was read in its place (a reading deviation) */
  | "substituted"
  /** not heard (yet): may have been dropped by the live transcription,
   *  or skipped. Only the after-Stop pass decides. */
  | "uncertain"
  | "skipped";

export type DisfluencyKind =
  | "filler"
  | "repetition"
  | "stutter"
  | "stammer"
  | "block"
  | "prolongation";

export interface TokenDetail {
  state: TokenState;
  /** If matched with a disfluency, the kind (for coloring) */
  disfluency?: DisfluencyKind;
  /** Timestamps of the finalized word that matched this token (seconds).
   *  Informational only — the script engine ignores these entirely. */
  startTime?: number;
  endTime?: number;
}

export interface ScriptMetrics {
  matchedWords: number;
  totalTokens: number;
  accuracyPct: number;
  fillers: Record<string, number>;
  fillerCount: number;
  repetitions: number;
  stutters: number;
  stammers: number;
  substitutions: number;
  insertions: number;
  blocks: number;
  prolongations: number;
  pauses: { count: number; avgMs: number; longestMs: number };
  pauseEvents: PauseEvent[];
  pauseMarkers: { tokenIndex: number; event: PauseEvent }[];
  wpm: number;
  articulationWPM: number;
  speakingMs: number;
  totalMs: number;
  phonationRatio: number;
  clarityScore: number;
  activeTokenIndex: number;
  tokenStates: TokenState[];
  tokenDetails: TokenDetail[];
  lastEvent: string | null;
}

// ─── Constants ──────────────────────────────────────────────────────────



// ─── Pure helpers ───────────────────────────────────────────────────────

function normalize(w: string): string {
  return w.toLowerCase().replace(/[^a-z0-9']/g, "");
}

function tokenize(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

// Tolerant matching lives in lib/scriptWordMatch (pure, shared with
// lib/scriptAlign); re-exported for scripts/testScriptMatcher.mjs.
import { scriptWordMatches } from "../lib/scriptWordMatch";
export { scriptWordMatches };

/** Overlap check for acoustic events against a word's time window */
function overlapsAcoustic(
  startTime: number,
  endTime: number,
  events: AcousticEvent[]
): AcousticEvent | null {
  if (events.length === 0) return null;
  const sMs = startTime * 1000;
  const eMs = endTime * 1000;
  for (const ev of events) {
    if (ev.confidence < 0.75) continue;
    const evS = ev.startTime * 1000;
    const evE = ev.endTime * 1000;
    const intersect = Math.min(eMs, evE) - Math.max(sMs, evS);
    if (intersect >= 80) return ev;
  }
  return null;
}

// ─── Hook ───────────────────────────────────────────────────────────────

export function useScriptMatcher(
  passageText: string,
  transcripts: TranscriptChunk[],
  acousticEvents: AcousticEvent[] = []
) {
  const [metrics, setMetrics] = useState<ScriptMetrics>(() =>
    buildEmpty(passageText)
  );

  const scriptTokensRef = useRef<string[]>(tokenize(passageText));
  const consumedRef = useRef(0); // pointer: next expected script token
  const tokenDetailsRef = useRef<TokenDetail[]>(
    scriptTokensRef.current.map(() => ({ state: "unread" }))
  );
  const metricsRef = useRef<ScriptMetrics>(buildEmpty(passageText));
  const lastEventRef = useRef<string | null>(null);

  // Final words pipeline (deduplicated, chronological)
  const finalsRef = useRef<FinalWordLike[]>([]);
  const finalsDedupeRef = useRef<Set<string>>(new Set());
  const pauseProcessedRef = useRef(0); // number of finals processed for pauses
  const lastProcessedSpokenRef = useRef<string | null>(null);

  // Stats
  const fillerCountRef = useRef(0);
  const fillersRef = useRef<Record<string, number>>({});
  const repetitionCountRef = useRef(0);
  const stutterCountRef = useRef(0);
  const stammerCountRef = useRef(0);
  const substitutionCountRef = useRef(0);
  const insertionCountRef = useRef(0);
  const lastWordEndRef = useRef(0);
  const wordTimestampsRef = useRef<number[]>([]);
  const pauseEventsRef = useRef<PauseEvent[]>([]);

  // Acoustic events ref
  const acousticEventsRef = useRef<AcousticEvent[]>(acousticEvents);
  acousticEventsRef.current = acousticEvents;

  // ── Reset when passage changes ───────────────────────────
  useEffect(() => {
    const tokens = tokenize(passageText);
    scriptTokensRef.current = tokens;
    consumedRef.current = 0;
    tokenDetailsRef.current = tokens.map(() => ({ state: "unread" }));
    lastEventRef.current = null;
    finalsRef.current = [];
    finalsDedupeRef.current = new Set();
    pauseProcessedRef.current = 0;
    lastProcessedSpokenRef.current = null;
    fillerCountRef.current = 0;
    fillersRef.current = {};
    repetitionCountRef.current = 0;
    stutterCountRef.current = 0;
    stammerCountRef.current = 0;
    substitutionCountRef.current = 0;
    insertionCountRef.current = 0;
    lastWordEndRef.current = 0;
    wordTimestampsRef.current = [];
    pauseEventsRef.current = [];
    setMetrics(buildEmpty(passageText));
    metricsRef.current = buildEmpty(passageText);
  }, [passageText]);

  // ── Process new transcripts ────────────────────────────
  useEffect(() => {
    const finals = transcripts.filter((t) => t.isFinal);
    let changed = false;

    // Collect new finalised words (deduped by startTime-endTime-word)
    const newFinals: FinalWordLike[] = [];
    for (const chunk of finals) {
      for (const w of chunk.words) {
        const word = (w as any).text || w.word || "";
        if (!word) continue;
        const key = `${w.startTime}:${w.endTime}:${word}`;
        if (finalsDedupeRef.current.has(key)) continue;
        finalsDedupeRef.current.add(key);
        newFinals.push({
          word,
          text: word,
          startTime: w.startTime,
          endTime: w.endTime,
          utterance: chunk.utterance,
          confidence: (w as any).confidence ?? 0.9,
        });
        changed = true;
      }
    }

    if (!changed) return; // nothing new — don't recompute

    // Append new finals in chronological order
    finalsRef.current = [...finalsRef.current, ...newFinals];

    // ── Align ALL finals, in time order, to the script ────
    // Recomputed from scratch on every update (lib/scriptAlign): a word that
    // arrives late — Speechmatics-only words are merged after Deepgram's —
    // still lands on its script word (the "rain" bug), and a miss stays
    // "uncertain" until the after-Stop pass decides.
    finalsRef.current.sort((x, y) => x.startTime - y.startTime);
    for (const fw of newFinals) wordTimestampsRef.current.push(fw.endTime * 1000);
    wordTimestampsRef.current.sort((x, y) => x - y);
    const tokens = scriptTokensRef.current;
    const al = alignScript(
      tokens,
      finalsRef.current.map((w) => ({ text: w.word, start: w.startTime, end: w.endTime }))
    );
    const details: TokenDetail[] = al.script.map((r) => {
      if (r.state === "unread") return { state: "unread" };
      if (r.state === "uncertain" || r.state === "skipped") return { state: r.state };
      const d: TokenDetail = {
        state: r.state === "read" ? "matched" : "substituted",
        startTime: r.start,
        endTime: r.end,
      };
      const ae = r.start != null ? overlapsAcoustic(r.start, r.end ?? r.start, acousticEventsRef.current) : null;
      if (ae) d.disfluency = ae.type as DisfluencyKind;
      else if (r.stammers.includes("word_repetition") || r.stammers.includes("restart")) d.disfluency = "repetition";
      else if (r.stammers.includes("prolongation")) d.disfluency = "prolongation";
      else if (r.stammers.length) d.disfluency = "stutter";
      return d;
    });
    if (al.frontier < details.length && details[al.frontier].state === "unread") details[al.frontier] = { state: "current" };
    tokenDetailsRef.current = details;
    consumedRef.current = al.frontier;

    const fillers: Record<string, number> = {};
    al.spoken.forEach((k, i) => {
      if (k.kind !== "filler") return;
      const f = normalize(al.spokenSorted[i].text);
      fillers[f] = (fillers[f] || 0) + 1;
    });
    fillersRef.current = fillers;
    fillerCountRef.current = al.stutterLike.fillers;
    repetitionCountRef.current = al.stutterLike.repetitions + al.stutterLike.restarts;
    stutterCountRef.current = al.stutterLike.fragments + al.stutterLike.stammeredReads;
    stammerCountRef.current = details.filter((d) => d.disfluency === "stammer").length;
    substitutionCountRef.current = al.deviations.substituted;
    insertionCountRef.current = al.deviations.inserted;
    const last = al.spoken[al.spoken.length - 1];
    if (last) {
      const w = normalize(al.spokenSorted[al.spoken.length - 1].text);
      lastEventRef.current =
        last.kind === "read" ? "matched"
        : last.kind === "filler" ? `filler:${w}`
        : last.kind === "repetition" || last.kind === "restart" ? `repeat:${w}`
        : last.kind === "fragment" ? "stutter"
        : last.kind === "substitution" ? "substitution"
        : `insertion:${w}`;
    }

    // ── Pause detection on all finals ───────────────────────
    const pauseResult = detectPauses(finalsRef.current, pauseProcessedRef.current);
    pauseProcessedRef.current = pauseResult.nextIndex;
    const allPauses = pauseResult.pauses;

    // Build pause markers: map each pause to the script token index at that time
    const markers: { tokenIndex: number; event: PauseEvent }[] = [];
    for (const p of allPauses) {
      // Find the first unread/current token; the pause sits just before it
      const idx = consumedRef.current;
      if (idx < scriptTokensRef.current.length) {
        markers.push({ tokenIndex: idx, event: p });
      }
      // Also emit a lastEvent for the event ticker
      if (
        p.type === "thinking" ||
        p.type === "awkward" ||
        p.type === "severe"
      ) {
        lastEventRef.current = `pause:${(p.durationMs / 1000).toFixed(1)}s`;
      }
    }

    pauseEventsRef.current = allPauses;

    const m = recomputeMetrics(allPauses, markers);
    metricsRef.current = m;
    setMetrics(m);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transcripts, acousticEvents]);

  // ── Metrics computation ─────────────────────────────────
  function recomputeMetrics(
    pauseEvents: PauseEvent[],
    pauseMarkers: { tokenIndex: number; event: PauseEvent }[]
  ): ScriptMetrics {
    const tokens = scriptTokensRef.current;
    const details = tokenDetailsRef.current;
    const total = tokens.length;

    let matched = 0;
    let skipped = 0;
    for (const d of details) {
      if (d.state === "matched") matched++;
      if (d.state === "skipped") skipped++;
    }

    let activeIdx = details.findIndex((d) => d.state === "current");
    if (activeIdx === -1)
      activeIdx = details.findIndex((d) => d.state === "unread");
    if (activeIdx === -1) activeIdx = total;

    const accuracyPct = total > 0 ? Math.round((matched / total) * 100) : 0;

    // Pause stats (only count non-natural pauses for score purposes)
    const scoreablePauses = pauseEvents.filter(
      (p) => p.type !== "natural"
    );
    const pauseCount = scoreablePauses.length;
    const totalPauseMs = scoreablePauses.reduce((s, p) => s + p.durationMs, 0);
    const avgPauseMs = pauseCount > 0 ? Math.round(totalPauseMs / pauseCount) : 0;
    const longestPauseMs =
      pauseCount > 0
        ? Math.max(...scoreablePauses.map((p) => p.durationMs))
        : 0;

    // Speaking time & WPM
    const timestamps = wordTimestampsRef.current;
    const totalSpeechMs =
      timestamps.length > 1
        ? timestamps[timestamps.length - 1] - timestamps[0]
        : 0;
    const pauseTimeMs = scoreablePauses.reduce((s, p) => s + p.durationMs, 0);
    const speakingMs = Math.max(1, totalSpeechMs - pauseTimeMs);

    // Use matched count for WPM (spoken words aligned = what we detected)
    const totalMinutes = Math.max(1, totalSpeechMs) / 60000;
    const articulationMinutes = Math.max(1, speakingMs) / 60000;

    const wpm =
      totalMinutes > 0 ? Math.round(matched / totalMinutes) : 0;
    const articulationWPM =
      articulationMinutes > 0
        ? Math.round(matched / articulationMinutes)
        : 0;
    const phonationRatio =
      totalSpeechMs > 0 ? Math.max(0, speakingMs / totalSpeechMs) : 0;

    // ── Clarity score (0–100) without ASR confidence ──────
    const scatterPct =
      total > 0
        ? Math.round(
            ((matched + skipped) / total) * 100
          )
        : 0;

    // Disfluency score: penalty from count of each type
    const disfluencyPenalty = Math.min(
      60,
      stutterCountRef.current * 6 +
        stammerCountRef.current * 6 +
        repetitionCountRef.current * 3 +
        (acousticEventsRef.current.filter((e) => e.type === "block").length) * 8 +
        (acousticEventsRef.current.filter((e) => e.type === "prolongation").length) * 4 +
        fillerCountRef.current * 2 +
        insertionCountRef.current * 1
    );
    const fluencyScore = Math.max(0, 100 - disfluencyPenalty);

    const idealWPM = 120;
    const paceScore = Math.max(0, 100 - Math.abs(wpm - idealWPM) * 0.5);

    const clarityScore = Math.round(
      scatterPct * 0.5 + fluencyScore * 0.3 + paceScore * 0.2
    );

    const lastEvent = lastEventRef.current;
    lastEventRef.current = null;

    const blocks = acousticEventsRef.current.filter(
      (e) => e.type === "block"
    ).length;
    const prolongations = acousticEventsRef.current.filter(
      (e) => e.type === "prolongation"
    ).length;

    return {
      matchedWords: matched,
      totalTokens: total,
      accuracyPct,
      fillers: { ...fillersRef.current },
      fillerCount: fillerCountRef.current,
      repetitions: repetitionCountRef.current,
      stutters: stutterCountRef.current,
      stammers: stammerCountRef.current,
      substitutions: substitutionCountRef.current,
      insertions: insertionCountRef.current,
      blocks,
      prolongations,
      pauses: { count: pauseCount, avgMs: avgPauseMs, longestMs: longestPauseMs },
      pauseEvents,
      pauseMarkers,
      wpm,
      articulationWPM,
      speakingMs: Math.round(speakingMs),
      totalMs: Math.max(1, Math.round(totalSpeechMs)),
      phonationRatio: Math.round(phonationRatio * 100) / 100,
      clarityScore,
      activeTokenIndex: activeIdx,
      tokenStates: details.map((d) => d.state),
      tokenDetails: details.map((d) => ({ ...d })),
      lastEvent,
    };
  }

  const reset = useCallback(() => {
    const tokens = tokenize(passageText);
    scriptTokensRef.current = tokens;
    consumedRef.current = 0;
    tokenDetailsRef.current = tokens.map(() => ({ state: "unread" }));
    lastEventRef.current = null;
    finalsRef.current = [];
    finalsDedupeRef.current = new Set();
    pauseProcessedRef.current = 0;
    lastProcessedSpokenRef.current = null;
    fillerCountRef.current = 0;
    fillersRef.current = {};
    repetitionCountRef.current = 0;
    stutterCountRef.current = 0;
    stammerCountRef.current = 0;
    substitutionCountRef.current = 0;
    insertionCountRef.current = 0;
    lastWordEndRef.current = 0;
    wordTimestampsRef.current = [];
    pauseEventsRef.current = [];
    setMetrics(buildEmpty(passageText));
    metricsRef.current = buildEmpty(passageText);
  }, [passageText]);

  const setActiveTokenIndex = useCallback((idx: number) => {
    const details = [...tokenDetailsRef.current];
    if (idx >= 0 && idx < details.length && details[idx].state === "unread") {
      details[idx] = { state: "current" };
      tokenDetailsRef.current = details;
      const m = {
        ...metricsRef.current,
        activeTokenIndex: idx,
        tokenStates: details.map((d) => d.state),
        tokenDetails: details,
      };
      metricsRef.current = m;
      setMetrics(m);
    }
  }, []);

  return { metrics, reset, setActiveTokenIndex };
}

// ─── Empty state factory ────────────────────────────────────────────

function buildEmpty(passageText: string): ScriptMetrics {
  const tokens = tokenize(passageText);
  return {
    matchedWords: 0,
    totalTokens: tokens.length,
    accuracyPct: 0,
    fillers: {},
    fillerCount: 0,
    repetitions: 0,
    stutters: 0,
    stammers: 0,
    substitutions: 0,
    insertions: 0,
    blocks: 0,
    prolongations: 0,
    pauses: { count: 0, avgMs: 0, longestMs: 0 },
    pauseEvents: [],
    pauseMarkers: [],
    wpm: 0,
    articulationWPM: 0,
    speakingMs: 0,
    totalMs: 1,
    phonationRatio: 0,
    clarityScore: 0,
    activeTokenIndex: 0,
    tokenStates: tokens.map(() => "unread" as TokenState),
    tokenDetails: tokens.map(() => ({ state: "unread" as TokenState })),
    lastEvent: null,
  };
}