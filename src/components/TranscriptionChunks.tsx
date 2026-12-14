import { useRef, useEffect, useLayoutEffect, useState, useId } from "react";
import { motion, AnimatePresence } from "framer-motion";
import type { TranscriptChunk } from "../hooks/useSpeechmaticsWS";
import type { DisfluencyTag } from "../hooks/useSessionAnalysis";
import type { PauseEvent } from "../lib/pauseDetector";
import type { FeedEvent } from "../lib/feedEvents";
import type { RecoveredAnnotation } from "../lib/recoveryTypes";
import type { PendingSpeechEvent } from "../hooks/useEventEngine";
import { assignEventsToSpans } from "../lib/feedEvents";
import { buildRecoveredItems } from "../lib/recoveryRender";
import {
  suppressedByLock,
  suppressedUnderlineTokenIds,
  type TranscriptToken,
} from "../lib/transcriptTokens";
import FeedChip from "./FeedChip";
import StutterSpan from "./StutterSpan";
import PulseDots from "./PulseDots";
import MarkerChip from "./MarkerChip";
import { sortMarkers, type SessionMarker } from "../lib/manualAnnotations";

interface TranscriptionChunksProps {
  transcripts: TranscriptChunk[];
  /** Fusion tag lookup, keyed by `${round(startMs)}-${round(endMs)}` */
  wordTags?: Map<string, DisfluencyTag>;
  /** Pause events to render as inline badges (sorted by startTime) */
  pauseEvents?: PauseEvent[];
  /**
   * Existing detector events (the SAME list the Detection Feed renders).
   * Mapped onto finalized words by timestamp overlap — the renderer only
   * visualizes these; it never creates new events.
   */
  events?: FeedEvent[];
  /**
   * Recovery annotations (Stage 3). Recovered ones insert the lexical word
   * + badge inline; unresolved ones are suppressed (never a placeholder).
   */
  recovered?: RecoveredAnnotation[];
  /**
   * Speechmatics word keys to HIDE — words the engine recovered locally
   * first (timestamp-locked) OR words a locked Deepgram disfluency token
   * replaced. Prevents duplicate tokens.
   */
  duplicateKeys?: Set<string>;
  /**
   * OPEN/WAITING events — render a pulsing "analyzing" indicator at the
   * transcript cursor while BOLO resolves the struggle.
   */
  pending?: PendingSpeechEvent[];
  /**
   * Reconciled Deepgram disfluency tokens (fast-tracked, locked). Rendered
   * as the NORMALIZED lexical word with the BOLO disfluency marker at its
   * chronological position; also suppresses conflicting Speechmatics
   * partials so the UI never flickers between "slap" and "rap".
   */
  deepgramTokens?: TranscriptToken[];
  /**
   * Manual markers (SPACE / MARKER button during the session) — rendered as
   * animated MARKER chips at their chronological positions. A marker is a
   * timestamped placeholder, NOT a disfluency.
   */
  markers?: SessionMarker[];
  /** Safety-net max words per line */
  maxWordsPerLine?: number;
}

/**
 * Live transcription rendered as "utterance lines".
 *
 * Words are colored by the fusion layer: fillers come from Speechmatics
 * tags; blocks / repetitions / prolongations / stutters / stammers come
 * from the acoustic layer. Pauses render as inline badges with their
 * own color family (natural → thinking → awkward → severe).
 */
export default function TranscriptionChunks({
  transcripts,
  wordTags,
  pauseEvents = [],
  events = [],
  recovered = [],
  duplicateKeys,
  pending = [],
  deepgramTokens = [],
  markers = [],
  maxWordsPerLine = 16,
}: TranscriptionChunksProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const prevLengthRef = useRef(0);

  const lines = buildLines(
    transcripts,
    wordTags,
    pauseEvents,
    events,
    recovered,
    duplicateKeys,
    pending,
    deepgramTokens,
    markers,
    maxWordsPerLine
  );

  // Auto-scroll to latest
  useEffect(() => {
    if (transcripts.length > prevLengthRef.current) {
      containerRef.current?.scrollTo({
        top: containerRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
    prevLengthRef.current = transcripts.length;
  }, [transcripts.length]);

  if (lines.length === 0) {
    return (
      <div className="w-full h-full flex items-center justify-center">
        <p className="text-xs text-soft-gray/30 text-center">
          {transcripts.length > 0 ? "Processing..." : "Waiting for speech..."}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="w-full max-h-[200px] overflow-y-auto scrollbar-thin space-y-2.5 pr-2"
      aria-live="polite"
      aria-atomic="false"
    >
      <AnimatePresence mode="popLayout">
        {lines.map((line) => (
          <motion.div
            key={line.id}
            initial={{ opacity: 0, y: 12, filter: "blur(4px)" }}
            animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="flex flex-wrap gap-x-1.5 gap-y-1 text-sm leading-relaxed px-3 py-2 rounded-xl glass-subtle"
          >
            {line.items.map((item, wi) =>
              item.kind === "pause" ? (
                <PauseBadge key={wi} event={item.event} />
              ) : item.kind === "recovered" ? (
                <StutterSpan key={`r-${item.rec.id}`} annotation={item.rec} />
              ) : item.kind === "pending" ? (
                <PulseDots key={item.evt.id} title={`Analyzing ${item.evt.type}…`} />
              ) : item.kind === "event" ? (
                <InlineEventChip key={item.evt.id} evt={item.evt} />
              ) : item.kind === "marker" ? (
                <MarkerChip key={`m-${item.marker.id}`} marker={item.marker} />
              ) : (
                <WordSpan key={wi} word={item.word} />
              )
            )}
            {/* Pulsing "analyzing" indicator at the transcript cursor */}
            {line.id === lines[lines.length - 1].id &&
              pending.length > 0 && (
                <PulseDots
                  title={`BOLO is analyzing ${pending.length} ${
                    pending.length === 1 ? "struggle" : "struggles"
                  }…`}
                />
              )}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

// ─── Word rendering with fusion coloring ───────────────────────────────

interface LineWord {
  text: string;
  isFinal: boolean;
  tag: DisfluencyTag | null;
  startTime: number; // seconds — for pause badge placement
  /** Existing detector events mapped onto this word (feed-style chips) */
  events?: FeedEvent[];
  /** Recovery annotation attached to this word (Stage 3) */
  recovered?: RecoveredAnnotation | null;
  /** Reconciled Deepgram disfluency token (normalized word + marker) */
  deepgram?: TranscriptToken | null;
  /**
   * LIVE UNDERLINE SAFETY RULE: true when this word's purple underline was
   * suppressed because 3+ consecutive disfluency-classified tokens did NOT
   * share the same first letter. Computed from the reconciled token array
   * BEFORE rendering (never after), so the first 3 underlines never flash.
   */
  underlineSuppressed?: boolean;
}

const TAG_STYLES: Record<DisfluencyTag, string> = {
  filler: "text-amber-300/90 bg-amber-300/10",
  block: "text-orange-300/90 bg-orange-400/10",
  repetition: "text-red-300/90 bg-red-400/10",
  prolongation: "text-pink-300/90 bg-pink-400/10",
  stutter: "text-red-300/90 bg-red-500/10",
  stammer: "text-[#BD8CFF]/90 bg-[#BD8CFF]/10",
  fragment: "text-[#A3A3B5]/90 bg-[#A3A3B5]/10",
};

const PAUSE_LABELS: Record<PauseEvent["type"], string> = {
  natural: "·",
  thinking: "…",
  awkward: "|",
  severe: "||",
  hesitation_sequence: "||",
};

/** Pure sentence markers — rendered as faint separators, NEVER error boxes */
const SENTENCE_MARKERS = new Set([".", "!", "?", "…"]);

/**
 * Inline marker for a detector event that has no transcript word yet
 * (e.g. a block before the following word finalizes). Renders the type +
 * duration exactly like the Detection Feed chip, so the transcript NEVER
 * loses a detected disfluency — it stays visible until its word lands.
 *
 * Structured token rendering (feed/transcript split):
 *   • confirmed events  → solid dot + label + duration (feed-visible NOW,
 *     transcript badge may attach later when the word lands)
 *   • resolving events  → subtle pulsing indicator while the word is
 *     still being recovered
 *   • candidates        → dashed border, never promoted into a confirmed
 *     transcript tag
 */
function InlineEventChip({ evt }: { evt: FeedEvent }) {
  const confirmed = evt.confirmed !== false;
  const resolving = evt.resolving === true;
  const borderStyle = confirmed ? undefined : ("dashed" as const);
  return (
    <span
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-mono select-none border transition-colors duration-200"
      style={{
        color: evt.color,
        backgroundColor: `${evt.color}14`,
        borderColor: `${evt.color}30`,
        borderStyle: borderStyle,
      }}
      title={`${evt.label} · ${(evt.durationMs / 1000).toFixed(1)}s${
        evt.confidence != null
          ? ` · ${Math.round(evt.confidence * 100)}%${
              evt.source ? ` · ${evt.source}` : ""
            }`
          : ""
      }${resolving ? " · resolving word…" : ""}${
        evt.baseWord ? ` · ${evt.baseWord}` : ""
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
          resolving ? "animate-pulse" : ""
        }`}
        style={{ backgroundColor: evt.color }}
      />
      {evt.label}
      <span className="opacity-80">
        {(evt.durationMs / 1000).toFixed(1)}s
      </span>
      {resolving && (
        <span className="opacity-60 text-[9px] uppercase tracking-wide">
          resolving
        </span>
      )}
    </span>
  );
}

function PauseBadge({ event }: { event: PauseEvent }) {
  if (!event.shouldColor) return null;
  // Hesitation sequences: grouped, coherent badge with fragment info
  if (event.type === "hesitation_sequence") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono transition-colors duration-200 select-none"
        style={{
          color: event.colorToken,
          backgroundColor: `${event.colorToken}18`,
          border: `1px solid ${event.colorToken}30`,
        }}
        title={event.reason.join(" ")}
      >
        <span>{PAUSE_LABELS[event.type]}</span>
        <span>{(event.durationMs / 1000).toFixed(1)}s</span>
        <span className="opacity-70">hesitation</span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono transition-colors duration-200 select-none"
      style={{
        color: event.colorToken,
        backgroundColor: `${event.colorToken}18`,
        border: `1px solid ${event.colorToken}30`,
      }}
      title={event.reason.join(" ")}
    >
      <span>{PAUSE_LABELS[event.type]}</span>
      <span>{(event.durationMs / 1000).toFixed(1)}s</span>
    </span>
  );
}

function WordSpan({ word }: { word: LineWord }) {
  const style = word.tag ? TAG_STYLES[word.tag] : null;
  const base = style ?? (word.isFinal ? "text-white/80" : "text-soft-gray/50");
  const feedEvents = word.events ?? [];

  // Sentence markers (period, comma, ?!…) — render subtly, never as boxes
  if (SENTENCE_MARKERS.has(word.text.trim())) {
    return (
      <span className="text-white/25 font-normal select-none" aria-hidden="true">
        {word.text}
      </span>
    );
  }

  // Reconciled Deepgram tokens — PRIMARY source (fluent + disfluent). The
  // disfluent one renders as the NORMALIZED lexical word with a visible
  // PURPLE UNDERLINE (the underline IS the disfluency marker). The raw
  // phonetic spelling ("sssslap", "b-b-ball") is NEVER shown.
  if (word.deepgram) {
    // The structured `disfluency` tag drives the underline (spec: the tag
    // reaches the SAME token the LIVE TRANSCRIPT renders). The legacy
    // isDisfluency/locked flags remain as backstops for tokens produced
    // before the structured field existed.
    const dgTag = word.deepgram.disfluency;
    const isDgDisfluency =
      dgTag != null || word.deepgram.isDisfluency || word.deepgram.locked;
    // LIVE UNDERLINE SAFETY RULE: the detection/classification is intact,
    // only the VISUAL purple underline is suppressed for this token.
    const showUnderline = isDgDisfluency && !word.underlineSuppressed;
    return (
      <span className="inline-flex items-center gap-1 align-middle">
        <span
          className={
            showUnderline
              ? "inline-block rounded px-1 underline decoration-2 decoration-purple-400 underline-offset-4 bg-[#BD8CFF]/10 text-[#BD8CFF]/90 transition-colors duration-200"
              : "inline-block rounded px-1 text-white/85 transition-colors duration-200"
          }
          title={
            showUnderline
              ? `Deepgram disfluency · ${dgTag?.type ?? word.deepgram.disfluencyType ?? "disfluency"} (${Math.round((dgTag?.confidence ?? 0.9) * 100)}%)${word.deepgram.rawWord && word.deepgram.rawWord !== word.deepgram.word ? ` · raw: ${word.deepgram.rawWord}` : ""}`
              : undefined
          }
        >
          {word.deepgram.word}
        </span>
        {feedEvents.length > 0 && (
          <span className="inline-flex items-center gap-0.5">
            {feedEvents.map((evt) => (
              <FeedChip key={evt.id} event={evt} />
            ))}
          </span>
        )}
      </span>
    );
  }

  // Recovery annotation (Stage 3): wrap the stuttered prefix + base word.
  // The base word keeps its Speechmatics text — alignment is preserved.
  if (word.recovered) {
    return (
      <span className="inline-flex items-center gap-1 align-middle">
        <StutterSpan annotation={word.recovered} />
        <span
          className={`inline-block rounded px-1 transition-colors duration-200 ${base} ${
            word.tag ? "underline decoration-dotted underline-offset-2" : ""
          }`}
          title={word.tag ? undefined : undefined}
        >
          {word.text}
        </span>
        {feedEvents.length > 0 && (
          <span className="inline-flex items-center gap-0.5">
            {feedEvents.map((evt) => (
              <FeedChip key={evt.id} event={evt} />
            ))}
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <span
        className={`inline-block rounded px-1 transition-colors duration-200 ${base} ${
          word.tag ? "underline decoration-dotted underline-offset-2" : ""
        }`}
      >
        {word.text}
      </span>
      {feedEvents.length > 0 && (
        <span className="inline-flex items-center gap-0.5">
          {feedEvents.map((evt) => (
            <FeedChip key={evt.id} event={evt} />
          ))}
        </span>
      )}
    </span>
  );
}

// ─── Line builder ──────────────────────────────────────────────────────

type LineItem =
  | { kind: "word"; word: LineWord }
  | { kind: "pause"; event: PauseEvent }
  | { kind: "recovered"; rec: RecoveredAnnotation }
  | { kind: "pending"; evt: PendingSpeechEvent }
  | { kind: "event"; evt: FeedEvent }
  | { kind: "marker"; marker: SessionMarker };

function buildLines(
  transcripts: TranscriptChunk[],
  wordTags: Map<string, DisfluencyTag> | undefined,
  pauseEvents: PauseEvent[],
  events: FeedEvent[],
  recovered: RecoveredAnnotation[],
  duplicateKeys: Set<string> | undefined,
  pending: PendingSpeechEvent[],
  deepgramTokens: TranscriptToken[],
  markers: SessionMarker[],
  maxWordsPerLine: number
): { id: string; items: LineItem[] }[] {
  const lines: { id: string; items: LineItem[] }[] = [];
  let lineId = 0;

  // LIVE UNDERLINE SAFETY RULE — evaluate BEFORE building any rendered
  // items. Token IDs in this set must NOT render a purple underline. This
  // is a purely visual gate: detection events are never deleted or altered.
  const suppressedUnderlineIds = suppressedUnderlineTokenIds(deepgramTokens);

  // Reconciled Deepgram tokens — PRIMARY source (fluent + disfluent). A
  // Speechmatics partial/final word that competes for the same spoken slot
  // is suppressed (Deepgram wins; never flickers between "slap" and "rap").
  const dgTokens = deepgramTokens.filter((t) => t.source === "deepgram");
  const dgByStartMs = [...dgTokens].sort((a, b) => a.startTimeMs - b.startTimeMs);

  // Finals grouped by utterance index
  const finals = transcripts.filter((t) => t.isFinal);
  const grouped = new Map<number, LineItem[]>();

  // Collect finalized word spans (for event mapping) in stream order
  const wordSpans: { text: string; startTime: number; endTime: number }[] = [];

  for (const chunk of finals) {
    const utterance = chunk.utterance ?? 0;
    for (const w of chunk.words) {
      const text = (w as any).text || w.word || "";
      if (!text) continue;
      const key = `${Math.round(w.startTime * 1000)}-${Math.round(w.endTime * 1000)}`;
      // Timestamp-anchored dedup: a word the engine recovered locally first
      // is hidden here so it never renders twice.
      if (duplicateKeys?.has(key)) continue;
      // Locked Deepgram protection: a Speechmatics word competing for the
      // same spoken slot is suppressed — Deepgram (which carries the
      // disfluency evidence) must win.
      if (
        dgTokens.some((dg) =>
          suppressedByLock(
            {
              startTimeMs: Math.round(w.startTime * 1000),
              endTimeMs: Math.round((w.endTime || w.startTime) * 1000),
            },
            dg
          )
        )
      ) {
        continue;
      }
      const tag = wordTags?.get(key) ?? null;
      const arr = grouped.get(utterance) ?? [];
      wordSpans.push({ text, startTime: w.startTime, endTime: w.endTime });
      arr.push({
        kind: "word" as const,
        word: { text, isFinal: true, tag, startTime: w.startTime },
      });
      grouped.set(utterance, arr);
    }
  }

  // Map existing detector events onto finalized word spans by timestamp.
  // Renderer-only: no new events, no re-classification.
  const eventAssignments = assignEventsToSpans(events, wordSpans);
  // Events that matched NO word (orphans — e.g. a block before the next
  // word has finalized) are injected inline as `[Type] d.ds` markers so the
  // transcript NEVER loses a detected disfluency. When the word lands, the
  // event attaches to it and the inline marker disappears.
  const attachedIds = new Set(eventAssignments.flat().map((e) => e.id));
  // Events attached to ANY rendered word (final OR live partial) must never
  // be re-injected as an inline chip. The two orphan passes below share one
  // mutually-exclusive pool, so a single event can never render twice —
  // this kills the "duplicate key evt-*" React warning.
  const injectedInlineIds = new Set<string>();
  // Set inside the partial pass below; hoisted so the finals orphan pass
  // can exclude events already attached to interim words.
  let partialAttachedIds: Set<string> | null = null;

  // Map recovery annotations onto the same word spans (Stage 3).
  const recoveredAssignment = buildRecoveredItems(recovered, wordSpans);

  // Attach mapped events + recovery annotations to each word item (parallel to wordSpans)
  let spanIdx = 0;
  for (const [, items] of grouped) {
    for (const item of items) {
      if (item.kind === "word") {
        item.word.events = eventAssignments[spanIdx] ?? [];
        item.word.recovered = recoveredAssignment.attachedByIndex[spanIdx] ?? null;
        spanIdx++;
      }
    }
  }

  // ── Interim hypotheses → stable word (mission rule) ──────────────────
  // Partials ARE the live transcript: a disfluency detected on an interim
  // word is shown immediately (tag + feed chip), so the user sees the
  // struggle while speaking, not after the final lands. When the final
  // supersedes the partial, the same tag/event re-attaches to the final
  // token — annotations MIGRATE, never disappear.
  const partials = transcripts.filter((t) => !t.isFinal);
  if (partials.length > 0) {
    const latest = partials[partials.length - 1];
    const partialSpans: { text: string; startTime: number; endTime: number }[] = [];
    for (const w of latest.words) {
      const text = (w as any).text || w.word || "";
      if (!text) continue;
      partialSpans.push({
        text,
        startTime: w.startTime ?? 0,
        endTime: w.endTime ?? (w.startTime ?? 0) + 0.3,
      });
    }
    const partialAssignments = assignEventsToSpans(events, partialSpans);
    const partialRecovered = buildRecoveredItems(recovered, partialSpans);
    // Events attached to interim words (or already rendered anywhere) never
    // inject — an event attached to a FINAL word is already on screen as a
    // chip, so it must not be spliced into the live line a second time.
    partialAttachedIds = new Set(partialAssignments.flat().map((e) => e.id));
    const partialOrphans = events
      .filter(
        (e) =>
          !partialAttachedIds!.has(e.id) &&
          !attachedIds.has(e.id) &&
          !injectedInlineIds.has(e.id)
      )
      .sort((a, b) => a.startTime - b.startTime);

    const liveItems: LineItem[] = latest.words.flatMap((w, wi) => {
      const text = (w as any).text || w.word || "";
      if (!text) return [];
      // Partial collision rule: a Speechmatics PARTIAL word overlapping a
      // Deepgram token (fluent or locked disfluent) is suppressed —
      // partials are lower priority than a confirmed Deepgram word.
      const wStartMs = Math.round((w.startTime ?? 0) * 1000);
      const wEndMs = Math.round(
        (w.endTime ?? (w.startTime ?? 0) + 0.3) * 1000
      );
      if (
        dgTokens.some((dg) =>
          suppressedByLock({ startTimeMs: wStartMs, endTimeMs: wEndMs }, dg)
        )
      ) {
        return [];
      }
      const key = `${wStartMs}-${wEndMs}`;
      const tag = wordTags?.get(key) ?? null;
      return [
        {
          kind: "word" as const,
          word: {
            text,
            isFinal: false,
            tag,
            startTime: w.startTime ?? 0,
            events: partialAssignments[wi] ?? [],
            recovered: partialRecovered.attachedByIndex[wi] ?? null,
          },
        },
      ];
    });
    // Orphan events (no partial word yet — block before the word finalizes)
    for (const evt of partialOrphans) {
      const evtTime = evt.startTime;
      let inserted = false;
      for (let idx = 0; idx < liveItems.length; idx++) {
        const it = liveItems[idx];
        if (it.kind !== "word") continue;
        if ((it.word as LineWord).startTime >= evtTime) {
          liveItems.splice(idx, 0, { kind: "event", evt });
          inserted = true;
          break;
        }
      }
      if (!inserted) liveItems.push({ kind: "event", evt });
      injectedInlineIds.add(evt.id);
    }
    if (liveItems.some((i) => i.kind === "word" && (i.word as LineWord).text)) {
      if (lines.length === 0) {
        lines.push({ id: `line-${lineId++}`, items: liveItems });
      } else {
        lines[lines.length - 1] = {
          ...lines[lines.length - 1],
          items: [...lines[lines.length - 1].items, ...liveItems],
        };
      }
    }
  }

  // Emit lines in utterance order, splitting oversized ones
  const sortedUtterances = [...grouped.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, items] of sortedUtterances) {
    for (let i = 0; i < items.length; i += maxWordsPerLine) {
      lines.push({
        id: `line-${lineId++}`,
        items: items.slice(i, i + maxWordsPerLine),
      });
    }
  }

  // ── Inject pause badges ──────────────────────────────────────
  if (pauseEvents.length > 0) {
    const colored = pauseEvents.filter((p) => p.shouldColor);
    for (const p of colored) {
      const pauseEndMs = p.endTime * 1000;
      let inserted = false;
      // Find the first word that starts after this pause ends
      for (const line of lines) {
        for (let idx = 0; idx < line.items.length; idx++) {
          const item = line.items[idx];
          if (item.kind !== "word") continue;
          const wStartMs = (item.word as LineWord).startTime * 1000;
          if (wStartMs >= pauseEndMs) {
            line.items.splice(idx, 0, { kind: "pause", event: p });
            inserted = true;
            break;
          }
        }
        if (inserted) break;
      }
      if (!inserted && lines.length > 0) {
        lines[lines.length - 1].items.push({ kind: "pause", event: p });
      }
    }
  }

  // ── Inject standalone recovery tokens (recovered / unresolved) inline ──
  for (const rec of recoveredAssignment.standalone) {
    const recTime = rec.startTime;
    let inserted = false;
    for (const line of lines) {
      for (let idx = 0; idx < line.items.length; idx++) {
        const item = line.items[idx];
        if (item.kind !== "word") continue;
        const wStart = (item.word as LineWord).startTime;
        if (wStart >= recTime) {
          line.items.splice(idx, 0, { kind: "recovered", rec });
          inserted = true;
          break;
        }
      }
      if (inserted) break;
    }
    if (!inserted && lines.length > 0) {
      lines[lines.length - 1].items.push({ kind: "recovered", rec });
    }
  }

  // ── Inject orphan events inline (no word yet — block before onset, etc.) ──
  // Pool = events attached to NEITHER a final word NOR a live partial, and
  // not already injected by the partial pass — mutual exclusion guarantees a
  // given event id appears at most once in the whole transcript.
  const unionAttached = new Set<string>([
    ...attachedIds,
    ...(partialAttachedIds ?? []),
    ...injectedInlineIds,
  ]);
  const orphanEvents = events
    .filter((e) => !unionAttached.has(e.id))
    .sort((a, b) => a.startTime - b.startTime);
  for (const evt of orphanEvents) {
    const evtTime = evt.startTime;
    let inserted = false;
    for (const line of lines) {
      for (let idx = 0; idx < line.items.length; idx++) {
        const item = line.items[idx];
        if (item.kind !== "word") continue;
        const wStart = (item.word as LineWord).startTime;
        if (wStart >= evtTime) {
          line.items.splice(idx, 0, { kind: "event", evt });
          inserted = true;
          break;
        }
      }
      if (inserted) break;
    }
    if (!inserted) {
      // No word after it yet — append to the last line so the block stays
      // visible at the transcript cursor while the word finalizes.
      if (lines.length > 0) {
        lines[lines.length - 1].items.push({ kind: "event", evt });
      }
    }
    injectedInlineIds.add(evt.id);
  }

  // ── Inject pending markers inline (events still OPEN/WAITING) ──────
  for (const evt of pending) {
    const evtTime = evt.startTime;
    let inserted = false;
    for (const line of lines) {
      for (let idx = 0; idx < line.items.length; idx++) {
        const item = line.items[idx];
        if (item.kind !== "word") continue;
        const wStart = (item.word as LineWord).startTime;
        if (wStart >= evtTime) {
          line.items.splice(idx, 0, { kind: "pending", evt });
          inserted = true;
          break;
        }
      }
      if (inserted) break;
    }
    if (!inserted) {
      // No word yet — leave it to the trailing cursor indicator (rendered
      // by the component after the last line).
      continue;
    }
  }

  // ── Inject reconciled Deepgram tokens chronologically ────────────
  // Fast-track rendering (PRIMARY source): the moment a Deepgram final
  // word exists it is inserted at its chronological position (normalized
  // word; disfluent ones carry the purple underline). Speechmatics
  // backfills only gaps afterward; the token array is the source of truth.
  if (dgByStartMs.length > 0) {
    const dgWordSpans: { text: string; startTime: number; endTime: number }[] =
      dgByStartMs.map((d) => ({
        text: d.word,
        startTime: d.startTimeMs / 1000,
        endTime: d.endTimeMs / 1000,
      }));
    const dgAssignments = assignEventsToSpans(events, dgWordSpans);
    const dgItems: LineItem[] = dgByStartMs.map((d, i) => ({
      kind: "word" as const,
      word: {
        text: d.word,
        isFinal: true,
        tag: null,
        startTime: d.startTimeMs / 1000,
        deepgram: d,
        events: dgAssignments[i] ?? [],
        // LIVE UNDERLINE SAFETY RULE — no purple underline for this token.
        underlineSuppressed: suppressedUnderlineIds.has(d.id),
      },
    }));

    // All lines + every word item, flattened for insertion.
    const allItems = lines.flatMap((l) => l.items);

    for (const dgItem of dgItems) {
      if (dgItem.kind !== "word" || !dgItem.word.deepgram) continue;
      const dgTok = dgItem.word.deepgram;
      // Already injected? (e.g. merged with an existing word item)
      const alreadyShown = allItems.some(
        (i) => i.kind === "word" && i.word.deepgram?.id === dgTok.id
      );
      if (alreadyShown) continue;
      const dgStartSec = dgTok.startTimeMs / 1000;

      let inserted = false;
      for (const line of lines) {
        for (let idx = 0; idx < line.items.length; idx++) {
          const item = line.items[idx];
          if (item.kind !== "word") continue;
          const wStart = (item.word as LineWord).startTime;
          if (wStart >= dgStartSec) {
            line.items.splice(idx, 0, dgItem);
            inserted = true;
            break;
          }
        }
        if (inserted) break;
      }
      if (!inserted) {
        if (lines.length > 0) {
          lines[lines.length - 1].items.push(dgItem);
        } else {
          lines.push({ id: `line-${lineId++}`, items: [dgItem] });
        }
      }
    }
  }

  // ── Inject manual markers chronologically ───────────────────────
  // SPACE / MARKER button placeholders — rendered at their session-relative
  // timestamp position. A marker is a reminder, NOT a disfluency.
  for (const m of sortMarkers(markers)) {
    const mTimeSec = m.timeMs / 1000;
    let inserted = false;
    for (const line of lines) {
      for (let idx = 0; idx < line.items.length; idx++) {
        const item = line.items[idx];
        if (item.kind !== "word") continue;
        const wStart = (item.word as LineWord).startTime;
        if (wStart >= mTimeSec) {
          line.items.splice(idx, 0, { kind: "marker", marker: m });
          inserted = true;
          break;
        }
      }
      if (inserted) break;
    }
    if (!inserted) {
      // No word after the marker yet — append to the last line so the
      // marker stays visible at the transcript cursor.
      if (lines.length > 0) {
        lines[lines.length - 1].items.push({ kind: "marker", marker: m });
      }
    }
  }

  return lines;
}



// ─── Compact live line (Phase 5) ───────────────────────────────────────

/**
 * The live transcript as ONE line in focus that advances as you speak.
 * Same items as the chunk view (buildLines: words, blocks, pauses,
 * hesitations and markers at their real time positions), drawn compactly:
 *
 *   • words fade in; a word keeps its key (its start time) while its
 *     partial text settles, so stable words never jump;
 *   • blocks and hesitations sit INSIDE the line where they happened: a
 *     thin bar plus words ("block 0.7 s"), never colour alone; an event
 *     the detector isn't sure of says "possible" and is drawn dashed;
 *   • the line slides left as it grows (motion follows the user's
 *     reduced-motion setting through <MotionConfig>);
 *   • everything said so far is under "Show everything so far".
 */
export function LiveTranscriptLine(
  props: TranscriptionChunksProps & { emptyText?: string; label?: string }
) {
  const {
    transcripts,
    wordTags,
    pauseEvents = [],
    events = [],
    recovered = [],
    duplicateKeys,
    pending = [],
    deepgramTokens = [],
    markers = [],
    emptyText = "Start speaking. Your words appear here.",
    label = "Live transcript",
  } = props;
  const items = buildLines(
    transcripts,
    wordTags,
    pauseEvents,
    events,
    recovered,
    duplicateKeys,
    pending,
    deepgramTokens,
    markers,
    10_000
  ).flatMap((l) => l.items);
  const [open, setOpen] = useState(false);
  const historyId = useId();
  const viewRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  // Only the most recent items are laid out in the line.
  const focus = items.slice(-28);

  useLayoutEffect(() => {
    const v = viewRef.current;
    const r = rowRef.current;
    if (!v || !r) return;
    setShift(Math.max(0, r.scrollWidth - v.clientWidth));
  });

  const wordCount = items.filter((i) => i.kind === "word").length;

  return (
    <div className="w-full">
      <div className="flex items-center justify-between gap-3 pb-2">
        <span className="text-caption text-soft-gray">{label}</span>
        {wordCount > 0 && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls={historyId}
            className="text-caption text-soft-gray hover:text-white rounded-control px-2 py-1 min-h-11 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40"
          >
            {open ? "Hide everything so far" : `Show everything so far (${wordCount} words)`}
          </button>
        )}
      </div>

      {/* The line in focus */}
      <div className="rounded-tile bg-white/5 px-4 py-3" role="log" aria-live="polite" aria-label={label}>
        <div ref={viewRef} className="relative overflow-hidden">
        {focus.length === 0 ? (
          <p className="text-base text-soft-gray leading-8">
            {pending.length > 0 ? "Listening…" : emptyText}
          </p>
        ) : (
          <motion.div
            ref={rowRef}
            className="flex flex-nowrap items-center gap-x-1.5 whitespace-nowrap w-max text-lg sm:text-xl leading-8"
            animate={{ x: -shift }}
            transition={{ type: "spring", stiffness: 220, damping: 32 }}
          >
            {focus.map((item) => (
              <motion.span
                key={lineItemKey(item)}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className={`inline-flex items-center ${isPunctuation(item) ? "-ml-1.5" : ""}`}
              >
                <LineItemView item={item} />
              </motion.span>
            ))}
            {pending.length > 0 && (
              <PulseDots title={`Checking ${pending.length === 1 ? "a moment" : `${pending.length} moments`}…`} />
            )}
          </motion.div>
        )}
        </div>
      </div>

      {/* Everything so far: quiet, readable, wraps */}
      {open && (
        <div
          id={historyId}
          className="mt-2 max-h-56 overflow-y-auto rounded-tile bg-white/5 px-4 py-3 text-sm leading-7 flex flex-wrap gap-x-1 gap-y-1"
        >
          {items.map((item) => (
            <span key={`h-${lineItemKey(item)}`} className={`inline-flex items-center ${isPunctuation(item) ? "-ml-1" : ""}`}>
              <LineItemView item={item} />
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** "." "," "?" on their own: they sit against the word before. */
function isPunctuation(item: LineItem): boolean {
  return item.kind === "word" && /^[.,!?…;:]+$/.test(item.word.text.trim());
}

function lineItemKey(item: LineItem): string {
  switch (item.kind) {
    case "word":
      return item.word.deepgram ? `dg-${item.word.deepgram.id}` : `w-${Math.round(item.word.startTime * 1000)}`;
    case "pause":
      return `p-${Math.round(item.event.startTime * 1000)}`;
    case "recovered":
      return `r-${item.rec.id}`;
    case "pending":
      return `q-${item.evt.id}`;
    case "event":
      return `e-${item.evt.id}`;
    case "marker":
      return `m-${item.marker.id}`;
  }
}

function LineItemView({ item }: { item: LineItem }) {
  switch (item.kind) {
    case "word":
      return <WordSpan word={item.word} />;
    case "recovered":
      return <StutterSpan annotation={item.rec} />;
    case "marker":
      return <MarkerChip marker={item.marker} />;
    case "pending":
      return <PulseDots title={`Checking ${item.evt.type}…`} />;
    case "event":
      return (
        <InlineMoment
          color={item.evt.color}
          kind={item.evt.label.toLowerCase()}
          seconds={item.evt.durationMs / 1000}
          possible={item.evt.confirmed === false}
          checking={item.evt.resolving === true}
        />
      );
    case "pause":
      if (!item.event.shouldColor) return null;
      return (
        <InlineMoment
          color={item.event.colorToken}
          kind={item.event.type === "hesitation_sequence" ? "hesitation" : "pause"}
          seconds={item.event.durationMs / 1000}
        />
      );
  }
}

/** A block / hesitation / pause INSIDE the line: a thin bar where it
 *  happened, then what it was and how long. Shape and words, not only
 *  colour; "possible" when the detector isn't sure. */
function InlineMoment({
  color,
  kind,
  seconds,
  possible = false,
  checking = false,
}: {
  color: string;
  kind: string;
  seconds: number;
  possible?: boolean;
  checking?: boolean;
}) {
  const text = `${possible ? "possible " : ""}${kind} ${seconds.toFixed(1)} s${checking ? ", checking" : ""}`;
  return (
    <span className="inline-flex items-center gap-1 px-1 select-none" style={{ color }} title={text}>
      <span
        aria-hidden="true"
        className={`inline-block h-5 border-l-2 ${possible ? "border-dashed" : ""} ${checking ? "animate-pulse" : ""}`}
        style={{ borderColor: color }}
      />
      <span className="text-caption leading-none">{text}</span>
    </span>
  );
}
