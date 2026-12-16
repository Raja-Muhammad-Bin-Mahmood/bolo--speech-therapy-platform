/**
 * BOLO — session recorder (debug builds only).
 *
 * Active only on the Vite dev server with debug mode on (?debug=1). It never
 * runs in a production build: `import.meta.env.DEV` is false there and the
 * upload endpoint (vite/recordingsPlugin.ts) only exists in `vite dev`.
 *
 * What one session writes to recordings/<id>/ (gitignored, this laptop only):
 *   audio.wav      raw mic PCM from the moment the worklet delivers its first
 *                  chunk (16 kHz mono PCM16), before any provider gating
 *   events.jsonl   one JSON object per line, in arrival order:
 *                    { t: ms since begin (performance clock),
 *                      a: mic samples captured so far,
 *                      k: kind, ...data }
 *                  kinds: mic.*, ws.<provider>.{create,open,msg,close,error,
 *                  disconnect,send-config}, sent (per-provider sample ranges
 *                  actually transmitted), clock.pin, tap.<name> (diffs of
 *                  live lists: DSP events, live tokens), review, dom
 *   meta.json      mode, topic/passage, sample rate, durations, per-provider
 *                  first-sent sample (the provider's t=0 in audio samples)
 *
 * Replays (lib/debug/replay.ts) write the same files (minus audio.wav) to
 * recordings/<id>/replays/<runId>/ so before/after runs sit side by side.
 */
import { isDebugMode } from "../debugFlags";
import { encodeWav } from "./wav";

export type RecProvider = "speechmatics" | "deepgram" | "gemini";

interface ChunkRange {
  start: number;
  end: number;
}

interface ActiveSession {
  id: string;
  runId: string | null;
  mode: string;
  info: Record<string, unknown>;
  t0: number;
  wallStart: string;
  sampleRate: number;
  chunks: Float32Array[];
  samples: number;
  firstWorkletT: number | null;
  lastChunk: ChunkRange | null;
  lines: string[];
  sent: Record<string, ChunkRange[]>;
  tapState: Map<string, Map<string, string>>;
  ended: boolean;
}

const MAX_SAMPLES = 16000 * 60 * 15; // 15 minutes

let enabledCache: boolean | null = null;
let session: ActiveSession | null = null;
/** Set by the replay installer: uploads go under replays/<runId>/. */
let replayTarget: { id: string; runId: string } | null = null;

export function recorderEnabled(): boolean {
  if (enabledCache == null) {
    enabledCache = Boolean(import.meta.env?.DEV) && typeof window !== "undefined" && isDebugMode();
  }
  return enabledCache;
}

export function setReplayTarget(target: { id: string; runId: string } | null): void {
  replayTarget = target;
}

function now(): number {
  return performance.now();
}

function line(k: string, data?: Record<string, unknown>): void {
  const s = session;
  if (!s || s.ended) return;
  const entry = { t: +(now() - s.t0).toFixed(1), a: s.samples, k, ...(data ?? {}) };
  try {
    s.lines.push(JSON.stringify(entry));
  } catch {
    s.lines.push(JSON.stringify({ t: entry.t, a: entry.a, k, unserializable: true }));
  }
}

/** Start recording a session. Call before the mic starts. */
export function begin(mode: string, sessionId: string, info: Record<string, unknown> = {}): void {
  if (!recorderEnabled()) return;
  const id = replayTarget?.id ?? `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${mode}`;
  session = {
    id,
    runId: replayTarget?.runId ?? null,
    mode,
    info: { ...info, sessionId },
    t0: now(),
    wallStart: new Date().toISOString(),
    sampleRate: 16000,
    chunks: [],
    samples: 0,
    firstWorkletT: null,
    lastChunk: null,
    lines: [],
    sent: {},
    tapState: new Map(),
    ended: false,
  };
  for (const k of Object.keys(lastSent)) delete lastSent[k as RecProvider];
  if (!replayTarget) rememberRecording(sessionId, id);
  line("begin", { mode, sessionId, info, replay: replayTarget ?? null, ua: navigator.userAgent });
}

/** ms since begin() on the performance clock, or null when idle. */
export function sinceBegin(): number | null {
  return session && !session.ended ? now() - session.t0 : null;
}

/** First sample of the chunk most recently captured (null when idle). */
export function currentChunkStart(): number | null {
  return session?.lastChunk?.start ?? null;
}

export function currentSampleRate(): number {
  return session?.sampleRate ?? 16000;
}

export function isRecording(): boolean {
  return session != null && !session.ended;
}

/** Generic timeline entry. */
export function log(kind: string, data?: Record<string, unknown>): void {
  if (!session) return;
  line(kind, data);
}

/** One PCM chunk from the worklet (called before it is forwarded anywhere). */
export function pcm(workletT: number, buffer: Float32Array, sampleRate: number | null): void {
  const s = session;
  if (!s || s.ended) return;
  if (s.samples >= MAX_SAMPLES) return;
  if (sampleRate) s.sampleRate = sampleRate;
  if (s.firstWorkletT == null) {
    s.firstWorkletT = workletT;
    line("mic.first-pcm", { workletT, sampleRate: s.sampleRate, chunk: buffer.length });
  }
  s.chunks.push(new Float32Array(buffer));
  s.lastChunk = { start: s.samples, end: s.samples + buffer.length };
  s.samples += buffer.length;
}

/** Start sample of the most recent audio sent to each provider (replay rebasing). */
const lastSent: Partial<Record<RecProvider, number>> = {};

/**
 * Audio was transmitted to `provider`. With `start`/`length` (sample index on
 * the session audio clock) the exact range is recorded — the transport sends
 * buffered audio later than it was captured. Without them, the chunk just
 * captured is assumed (Gemini).
 */
export function sent(provider: RecProvider, start?: number, length?: number): void {
  const s = session;
  if (!s || s.ended) return;
  const c: ChunkRange | null =
    start != null && length != null ? { start, end: start + length } : s.lastChunk ? { ...s.lastChunk } : null;
  if (!c) return;
  lastSent[provider] = c.start;
  const list = (s.sent[provider] ??= []);
  const last = list[list.length - 1];
  if (last && last.end === c.start) {
    last.end = c.end;
  } else if (!last || last.end !== c.end) {
    if (!last) line("sent.first", { provider, sample: c.start });
    else line("sent.resume", { provider, sample: c.start, gapFrom: last.end });
    list.push({ ...c });
  }
}

/** Start sample of the latest audio recorded as sent to `provider`. */
export function lastSentStart(provider: RecProvider): number | null {
  return lastSent[provider] ?? null;
}

/** A raw provider message (text frames verbatim; Gemini audio is stripped). */
export function providerMessage(provider: RecProvider, data: unknown): void {
  if (!session) return;
  let payload: unknown = data;
  if (typeof data === "string") {
    try {
      payload = JSON.parse(data);
    } catch {
      payload = { text: data };
    }
  }
  line(`ws.${provider}.msg`, { m: provider === "gemini" ? stripAudio(payload) : payload });
}

function stripAudio(msg: unknown): unknown {
  try {
    const clone = JSON.parse(JSON.stringify(msg)) as any;
    const parts = clone?.serverContent?.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (p?.inlineData?.data && typeof p.inlineData.data === "string") {
          p.inlineData = { mimeType: p.inlineData.mimeType, base64Length: p.inlineData.data.length };
        }
      }
    }
    if (typeof clone?.data === "string") clone.data = { base64Length: clone.data.length };
    return clone;
  } catch {
    return { unserializable: true };
  }
}

/**
 * Diff a live list (DSP events, transcript tokens) against the last time it
 * was seen and log only what was added, changed or removed.
 */
export function tapList<T>(name: string, list: readonly T[], key: (item: T, i: number) => string): void {
  const s = session;
  if (!s || s.ended) return;
  let prev = s.tapState.get(name);
  if (!prev) {
    prev = new Map();
    s.tapState.set(name, prev);
  }
  const next = new Map<string, string>();
  const changed: unknown[] = [];
  list.forEach((item, i) => {
    const k = key(item, i);
    const json = JSON.stringify(item);
    next.set(k, json);
    if (prev!.get(k) !== json) changed.push({ key: k, v: item });
  });
  const removed = [...prev.keys()].filter((k) => !next.has(k));
  s.tapState.set(name, next);
  if (changed.length || removed.length) line(`tap.${name}`, { changed, removed });
}

// ─── Review answers become labels ───────────────────────────────────────
// The review screen's "That happened" / "Not right" answers are the labels
// for a recorded session: each answer is written to
// recordings/<id>/review-answers.json (dev server, debug mode only).

const SESSION_MAP_KEY = "bolo.debug.recordingBySession";

function sessionMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(SESSION_MAP_KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function rememberRecording(sessionId: string, recordingId: string): void {
  try {
    const m = sessionMap();
    m[sessionId] = recordingId;
    const keys = Object.keys(m);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete m[k];
    localStorage.setItem(SESSION_MAP_KEY, JSON.stringify(m));
  } catch {
    // storage full or blocked: answers just aren't mirrored
  }
}

export interface ReviewAnswer {
  eventId: string;
  tokenId: string;
  type: string;
  word: string;
  /** session clock ms (audio time = timeMs/1000 + timing.sessionToAudio) */
  timeMs: number;
  source: string;
  status: string;
  at: string;
  /** set when the answer did NOT save: what the screen said */
  error?: string;
}

const answersByRec = new Map<string, Map<string, ReviewAnswer>>();

/** Mirror one review answer into the session's recording, if it has one. */
export async function reviewAnswer(sessionId: string, a: Omit<ReviewAnswer, "at">): Promise<void> {
  if (!recorderEnabled()) return;
  const id = sessionMap()[sessionId];
  if (!id) return;
  try {
    let m = answersByRec.get(id);
    if (!m) {
      m = new Map();
      const r = await fetch(`/__bolo/recordings/${encodeURIComponent(id)}/review-answers.json`);
      if (r.ok) for (const x of ((await r.json()).answers ?? []) as ReviewAnswer[]) m.set(`${x.tokenId}|${x.source}`, x);
      answersByRec.set(id, m);
    }
    // a failed attempt is kept next to the saved answer, never over it
    m.set(`${a.tokenId}|${a.source}${a.error ? "|failed" : ""}`, { ...a, at: new Date().toISOString() });
    await fetch(`/__bolo/recordings/${encodeURIComponent(id)}/review-answers.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, recordingId: id, sessionId, answers: [...m.values()] }, null, 2),
    });
  } catch {
    // never break the review screen
  }
}

/** The payload handed to the review screen. */
export function review(payload: unknown): void {
  if (!session) return;
  line("review", { payload: safeClone(payload) });
}

function safeClone(v: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(v, (_k, val) => (val instanceof Set ? [...val] : val instanceof Map ? Object.fromEntries(val) : val))
    );
  } catch {
    return { unserializable: true };
  }
}

/** Compact snapshot of what the live transcript rendered (text + colours). */
function domSnapshot(): unknown[] {
  const out: unknown[] = [];
  const roots = document.querySelectorAll<HTMLElement>("[data-rec-transcript]");
  roots.forEach((root) => {
    const items: unknown[] = [];
    root.querySelectorAll<HTMLElement>("*").forEach((el) => {
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? "")
        .join("")
        .trim();
      if (!own) return;
      const cs = getComputedStyle(el);
      items.push({
        text: own,
        color: cs.color,
        bg: cs.backgroundColor,
        deco: cs.textDecorationLine !== "none" ? `${cs.textDecorationLine} ${cs.textDecorationColor}` : undefined,
        border: cs.borderBottomStyle !== "none" ? cs.borderBottomColor : undefined,
        title: el.getAttribute("title") ?? el.getAttribute("aria-label") ?? undefined,
      });
    });
    out.push({ root: root.dataset.recTranscript, items });
  });
  return out;
}

/** Capture the rendered transcript now (call just before stopping). */
export function snapshotDom(label: string): void {
  if (!session) return;
  try {
    line("dom", { label, roots: domSnapshot() });
  } catch {
    // never break the page
  }
}

/**
 * End the session. Keeps listening for `graceMs` so provider messages that
 * arrive after Stop are still captured, then uploads everything.
 */
export function end(reason: string, graceMs = 4000): Promise<string | null> {
  const s = session;
  if (!s || s.ended) return Promise.resolve(null);
  line("end", { reason, samples: s.samples });
  return new Promise((resolve) => {
    window.setTimeout(() => {
      line("upload", {});
      s.ended = true;
      if (session === s) session = null;
      void upload(s).then(resolve, () => resolve(null));
    }, graceMs);
  });
}

async function put(s: ActiveSession, file: string, body: BodyInit, type: string): Promise<void> {
  const q = s.runId ? `?run=${encodeURIComponent(s.runId)}` : "";
  const res = await fetch(`/__bolo/recordings/${encodeURIComponent(s.id)}/${file}${q}`, {
    method: "PUT",
    headers: { "Content-Type": type },
    body,
  });
  if (!res.ok) throw new Error(`upload ${file}: ${res.status}`);
}

async function upload(s: ActiveSession): Promise<string> {
  const firstSent: Record<string, number | null> = {};
  for (const [p, ranges] of Object.entries(s.sent)) firstSent[p] = ranges[0]?.start ?? null;
  const meta = {
    id: s.id,
    runId: s.runId,
    mode: s.mode,
    info: s.info,
    wallStart: s.wallStart,
    sampleRate: s.sampleRate,
    samples: s.samples,
    durationSec: +(s.samples / s.sampleRate).toFixed(3),
    firstWorkletT: s.firstWorkletT,
    sentRanges: s.sent,
    firstSentSample: firstSent,
    version: 1,
  };
  if (!s.runId) {
    const all = new Float32Array(s.samples);
    let off = 0;
    for (const c of s.chunks) {
      all.set(c, off);
      off += c.length;
    }
    const wav = encodeWav(all, s.sampleRate);
    await put(s, "audio.wav", new Blob([wav.buffer as ArrayBuffer]), "audio/wav");
  }
  await put(s, "events.jsonl", s.lines.join("\n") + "\n", "application/x-ndjson");
  await put(s, "meta.json", JSON.stringify(meta, null, 2), "application/json");
  console.info(`[BOLO·rec] saved recordings/${s.id}${s.runId ? `/replays/${s.runId}` : ""}`);
  return s.id;
}
