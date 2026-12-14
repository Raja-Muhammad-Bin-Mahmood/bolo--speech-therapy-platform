/**
 * BOLO — read a debug recording (meta.json + events.jsonl) into one timeline:
 * AUDIO TIME, i.e. seconds from the first captured mic sample (sample 0 of
 * audio.wav). Pure; used by the labelling page and by the evaluation script.
 *
 * Conversions (exact, from what the recorder logged):
 *   provider word  → audio: providerTime + firstSentSample[provider] / sr
 *                    (each provider numbers its timestamps from the first
 *                    audio it received)
 *   session time   → audio: sessionTime + (workletT0 − firstWorkletT)
 *                    (the app's clock is pinned at worklet time workletT0;
 *                    audio sample 0 is at worklet time firstWorkletT)
 */

export interface RecLine {
  t: number;
  a: number;
  k: string;
  [key: string]: any;
}

export interface RecMeta {
  id: string;
  runId?: string | null;
  mode: string;
  info: Record<string, any>;
  sampleRate: number;
  samples: number;
  durationSec: number;
  firstWorkletT: number | null;
  firstSentSample: Record<string, number | null>;
  sentRanges?: Record<string, { start: number; end: number }[]>;
  truth?: { word: string; start: number; end: number }[];
}

export function parseLines(text: string): RecLine[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as RecLine);
}

export interface RecTiming {
  sr: number;
  /** audio seconds at which each provider's stream began (its t=0). */
  providerT0: Record<string, number | null>;
  /** add to a session-clock time (s) to get audio time; null if never pinned. */
  sessionToAudio: number | null;
  /** audio time of the clock pin. */
  pinAudio: number | null;
  /** ms since begin at which each socket opened / became ready. */
  socketOpenMs: Record<string, number | null>;
  /** audio seconds captured before each provider received its first sample. */
  lostBeforeProvider: Record<string, number | null>;
  /** Deepgram stream origin as the APP placed it, in audio time. */
  appDeepgramT0: number | null;
  stopMs: number | null;
}

export function recTiming(meta: RecMeta, lines: RecLine[]): RecTiming {
  const sr = meta.sampleRate || 16000;
  const providerT0: Record<string, number | null> = {};
  for (const [p, s] of Object.entries(meta.firstSentSample ?? {})) providerT0[p] = s == null ? null : s / sr;
  const pin = lines.find((l) => l.k === "clock.pin");
  const firstW = meta.firstWorkletT ?? lines.find((l) => l.k === "mic.first-pcm")?.workletT ?? null;
  const sessionToAudio = pin && firstW != null ? pin.workletT0 - firstW : null;
  const socketOpenMs: Record<string, number | null> = {};
  for (const p of ["speechmatics", "deepgram", "gemini"]) {
    const ready =
      p === "speechmatics"
        ? lines.find((l) => l.k === "ws.speechmatics.msg" && l.m?.message === "RecognitionStarted")
        : lines.find((l) => l.k === `ws.${p}.open`);
    socketOpenMs[p] = ready?.t ?? null;
  }
  const origin = lines.find((l) => l.k === "deepgram.stream-origin");
  let appDeepgramT0: number | null = null;
  if (origin && sessionToAudio != null && pin) {
    // The origin was captured on the provisional clock when logged before the
    // pin; the app rebases it by −shift at the pin.
    const ms = origin.t < pin.t ? origin.sessionMs - pin.shift * 1000 : origin.sessionMs;
    appDeepgramT0 = ms / 1000 + sessionToAudio;
  }
  const lost: Record<string, number | null> = {};
  for (const [p, t0] of Object.entries(providerT0)) lost[p] = t0;
  return {
    sr,
    providerT0,
    sessionToAudio,
    pinAudio: sessionToAudio,
    socketOpenMs,
    lostBeforeProvider: lost,
    appDeepgramT0,
    stopMs: lines.find((l) => l.k === "end")?.t ?? null,
  };
}

export interface ProvWord {
  provider: "deepgram" | "speechmatics" | "gemini";
  text: string;
  start: number;
  end: number;
  confidence: number | null;
  /** ms since begin when the message arrived. */
  arrivedMs: number;
  /** audio seconds captured when it arrived (for latency). */
  arrivedAudio: number;
}

/** Final provider words in audio time. */
export function providerWords(meta: RecMeta, lines: RecLine[], timing = recTiming(meta, lines)): Record<"deepgram" | "speechmatics", ProvWord[]> {
  const out: Record<"deepgram" | "speechmatics", ProvWord[]> = { deepgram: [], speechmatics: [] };
  // Each provider stream counts from its own first sample. Since Phase 2 the
  // transport logs every stream start (`ws.<p>.stream`, incl. reconnects);
  // older recordings have one stream starting at firstSentSample.
  let dg0 = timing.providerT0.deepgram;
  let sm0 = timing.providerT0.speechmatics;
  for (const l of lines) {
    if (l.k === "ws.deepgram.stream" && typeof l.sample === "number") dg0 = l.sample / timing.sr;
    else if (l.k === "ws.speechmatics.stream" && typeof l.sample === "number") sm0 = l.sample / timing.sr;
    else if (l.k === "ws.deepgram.msg" && dg0 != null) {
      const m = l.m;
      if (m?.type !== "Results" || !m.is_final) continue;
      for (const w of m.channel?.alternatives?.[0]?.words ?? []) {
        out.deepgram.push({
          provider: "deepgram",
          text: String(w.punctuated_word ?? w.word ?? ""),
          start: (w.start ?? 0) + dg0,
          end: (w.end ?? w.start ?? 0) + dg0,
          confidence: w.confidence ?? null,
          arrivedMs: l.t,
          arrivedAudio: l.a / timing.sr,
        });
      }
    } else if (l.k === "ws.speechmatics.msg" && sm0 != null) {
      const m = l.m;
      if (m?.message !== "AddTranscript") continue;
      for (const r of m.results ?? []) {
        if (r.type && r.type !== "word") continue;
        out.speechmatics.push({
          provider: "speechmatics",
          text: String(r.alternatives?.[0]?.content ?? ""),
          start: (r.start_time ?? 0) + sm0,
          end: (r.end_time ?? r.start_time ?? 0) + sm0,
          confidence: r.alternatives?.[0]?.confidence ?? null,
          arrivedMs: l.t,
          arrivedAudio: l.a / timing.sr,
        });
      }
    }
  }
  return out;
}

export function reviewPayload(lines: RecLine[]): any | null {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].k === "review") return lines[i].payload;
  return null;
}

export interface AppToken {
  id: string;
  text: string;
  start: number;
  end: number;
  source: string;
  disfluency: string | null;
}

/** The saved live-transcript tokens (what the review renders), in audio time. */
export function appTokens(lines: RecLine[], timing: RecTiming): AppToken[] {
  const p = reviewPayload(lines);
  const toks: any[] = p?.transcriptTokens ?? p?.speech?.transcriptTokens ?? [];
  const off = timing.sessionToAudio ?? 0;
  return toks.map((t) => ({
    id: String(t.id),
    text: String(t.word),
    start: t.startTimeMs / 1000 + off,
    end: t.endTimeMs / 1000 + off,
    source: String(t.source),
    disfluency: t.disfluency?.type ?? t.disfluencyType ?? null,
  }));
}

export interface AppEvent {
  lane: string;
  type: string;
  start: number;
  end: number;
  confidence: number | null;
  /** ms since begin when it first appeared live (null if only in the review). */
  firstSeenMs: number | null;
}

/** DSP/sensor events: the final lists from the review payload, in audio time,
 *  with the time each first appeared live (from the tap diffs). */
export function appEvents(lines: RecLine[], timing: RecTiming): AppEvent[] {
  const p = reviewPayload(lines);
  const off = timing.sessionToAudio ?? 0;
  const firstSeen = new Map<string, number>();
  for (const l of lines) {
    if (!l.k.startsWith("tap.dsp.")) continue;
    for (const c of l.changed ?? []) if (!firstSeen.has(`${l.k}:${c.key}`)) firstSeen.set(`${l.k}:${c.key}`, l.t);
  }
  const lane = (name: string, list: any[] | undefined): AppEvent[] =>
    (list ?? []).map((e) => {
      const key = `${e.type}@${Math.round(e.startTime * 1000)}${e.source ? `/${e.source}` : ""}`;
      return {
        lane: name,
        type: String(e.type),
        start: e.startTime + off,
        end: e.endTime + off,
        confidence: e.confidence ?? null,
        firstSeenMs: firstSeen.get(`tap.dsp.${name}:${key}`) ?? null,
      };
    });
  const src = p?.speech ?? p;
  return [...lane("acoustic", src?.acousticEvents), ...lane("sensor", src?.sensorEvents)];
}

// ─── Ground-truth labels (labels.json) ─────────────────────────────────

export const LABEL_TYPES = [
  "sound_repetition",
  "word_repetition",
  "prolongation",
  "block",
  "interjection",
  "revision",
  "pause",
] as const;
export type LabelType = (typeof LABEL_TYPES)[number];

export const LABEL_NAMES: Record<LabelType, string> = {
  sound_repetition: "Sound/syllable repetition",
  word_repetition: "Whole-word repetition",
  prolongation: "Prolongation",
  block: "Block (silent or tense stop)",
  interjection: "Interjection / filler",
  revision: "Revision / restart",
  pause: "Ordinary pause / hesitation",
};

export interface LabelWord {
  text: string;
  start: number;
  end: number;
}

export interface LabelEvent {
  id: string;
  type: LabelType;
  start: number;
  end: number;
  /** index into words, or null when the event sits between words. */
  word: number | null;
  certain: boolean;
  note?: string;
  /** absent = confirmed by the user. "candidate" = pre-marked by
   *  scripts/findStammerCandidates, not yet checked; "rejected" = the user
   *  said no (kept so a re-scan doesn't offer it again). Only confirmed
   *  events are ground truth. */
  status?: "candidate" | "rejected";
  /** "script" = a deliberate event from the test script; "natural" = the
   *  user's own stammer. Absent on old files: see eventOrigin. */
  origin?: "script" | "natural";
  /** candidates: why the scanner marked this spot, and its ranking score */
  why?: string[];
  score?: number;
  /** the type the scanner suggested, kept when the user answers */
  suggested?: LabelType;
}

/** Ground truth only: candidates and rejected spots are not labels. */
export function confirmedEvents(labels: Pick<Labels, "events">): LabelEvent[] {
  return labels.events.filter((e) => e.status == null);
}

export function eventOrigin(e: LabelEvent): "script" | "natural" {
  return e.origin ?? (/^T\d+-[ep]\d+$/.test(e.id) ? "script" : "natural");
}

/** recordings/<id>/autolabels.json, written by `npm run score:verbatim -- --write`:
 *  the automatic answer key (script events timed from verbatim words;
 *  natural stammers where 2+ of AssemblyAI, ElevenLabs, Speechmatics agree;
 *  the user's own answers win). */
export interface AutoLabels {
  version: 1;
  recordingId: string;
  script: string | null;
  words: (LabelWord & { guessed?: boolean })[];
  events: {
    id: string;
    type: string;
    start: number;
    end: number;
    origin: "script" | "natural";
    word?: number | null;
    status?: "unsure";
    sources?: string[];
  }[];
  pauses: { start: number; end: number }[];
}

/** The automatic answer key in the Labels shape the evaluator reads.
 *  Unsure events become candidates: neither truth nor false alarms. */
export function labelsFromAuto(a: AutoLabels): Labels {
  const known = new Set<string>(LABEL_TYPES);
  const events: LabelEvent[] = a.events
    .filter((e) => known.has(e.type))
    .map((e) => ({
      id: e.id,
      type: e.type as LabelType,
      start: e.start,
      end: e.end,
      word: e.word ?? null,
      certain: e.status !== "unsure",
      origin: e.origin,
      ...(e.status === "unsure" ? { status: "candidate" as const } : {}),
    }));
  a.pauses.forEach((p, i) => events.push({ id: `pause-${i}`, type: "pause", start: p.start, end: p.end, word: null, certain: true, origin: "script" }));
  return { version: 1, recordingId: a.recordingId, words: a.words.map(({ text, start, end }) => ({ text, start, end })), events: events.sort((x, y) => x.start - y.start), updatedAt: "" };
}

export interface Labels {
  version: 1;
  recordingId: string;
  words: LabelWord[];
  events: LabelEvent[];
  notes?: string;
  updatedAt: string;
}
