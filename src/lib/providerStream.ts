/**
 * BOLO — audio transport shared by the Speechmatics and Deepgram lanes.
 *
 * Phase 2 (2026-12-13). On the user's recordings, every word spoken before a
 * provider socket was ready was lost (first audio sent at 1.5–7.4 s), and a
 * stalled upload or a provider drop (Deepgram 1011) ended transcription for
 * the rest of the session without any warning. This module fixes the
 * transport, independently of either provider's protocol:
 *
 *   • ONE audio clock. Every chunk carries its sample index since the first
 *     captured sample (session t = sample / sampleRate). A provider stream
 *     that starts at sample S reports its word times from 0, so
 *     sessionTime = S / sampleRate + providerTime. No wall clock, no pin.
 *   • A backlog. Audio is kept from the first sample: everything not yet
 *     sent is flushed as soon as the socket is ready, and the last
 *     `retainSec` seconds of sent audio stay available, so a reconnected
 *     stream can resume from the end of the last final word.
 *   • Upload health. How far the upload is behind (unsent backlog + bytes
 *     the browser still holds in `WebSocket.bufferedAmount`) drives a
 *     "connection is slow" status instead of failing silently.
 */

export interface PcmChunk {
  /** Sample index of data[0] on the session audio clock. */
  start: number;
  data: Float32Array;
}

/** Float32 [-1, 1] → little-endian PCM16 (half the bytes of float32). */
export function toPcm16(buffer: Float32Array): ArrayBuffer {
  const i16 = new Int16Array(buffer.length);
  for (let i = 0; i < buffer.length; i++) {
    const s = Math.max(-1, Math.min(1, buffer[i]));
    i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return i16.buffer;
}

export interface BacklogOptions {
  sampleRate?: number;
  /** Sent audio kept for a resend after a reconnect (seconds). */
  retainSec?: number;
  /** Unsent audio kept while no socket is ready (seconds); older is dropped. */
  maxUnsentSec?: number;
}

export class AudioBacklog {
  readonly sampleRate: number;
  private readonly retain: number;
  private readonly maxUnsent: number;
  private chunks: PcmChunk[] = [];
  /** Next sample to send on the current stream. */
  private next = 0;
  /** Running sample index for callers that don't pass one. */
  private implicitNext = 0;
  /** Sample where the current stream's first sent sample sits (null until sent). */
  private streamFirst: number | null = null;
  /** Total samples sent on the current stream. */
  private streamSent = 0;
  /** Number of binary messages sent on the current stream (Speechmatics seq_no). */
  private streamMessages = 0;
  /** Audio that had to be dropped because no socket was ready for too long. */
  droppedSamples = 0;

  constructor(opts: BacklogOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 16000;
    this.retain = Math.round((opts.retainSec ?? 20) * this.sampleRate);
    this.maxUnsent = Math.round((opts.maxUnsentSec ?? 120) * this.sampleRate);
  }

  /** New session: forget everything. */
  reset(): void {
    this.chunks = [];
    this.next = 0;
    this.implicitNext = 0;
    this.streamFirst = null;
    this.streamSent = 0;
    this.streamMessages = 0;
    this.droppedSamples = 0;
  }

  /** Add captured audio. `start` is its sample index; omitted → right after the previous chunk. */
  push(data: Float32Array, start?: number): void {
    const s = start ?? this.implicitNext;
    this.implicitNext = s + data.length;
    if (this.chunks.length === 0 && this.streamFirst == null && this.next < s) this.next = s;
    this.chunks.push({ start: s, data: new Float32Array(data) });
    this.trim();
  }

  /** Index one past the newest captured sample. */
  get captured(): number {
    const last = this.chunks[this.chunks.length - 1];
    return last ? last.start + last.data.length : this.implicitNext;
  }

  /** Oldest sample still held. */
  get oldest(): number {
    return this.chunks[0]?.start ?? this.captured;
  }

  /** Captured but not yet sent on the current stream (seconds). */
  get unsentSec(): number {
    return Math.max(0, this.captured - this.next) / this.sampleRate;
  }

  /** Sample index of the current stream's first sent sample (its t = 0), or null. */
  get streamStart(): number | null {
    return this.streamFirst;
  }

  get streamStartSec(): number | null {
    return this.streamFirst == null ? null : this.streamFirst / this.sampleRate;
  }

  get sentOnStream(): number {
    return this.streamSent;
  }

  get messagesOnStream(): number {
    return this.streamMessages;
  }

  /**
   * Begin a new provider stream. Sending resumes at `fromSample` (clamped to
   * the audio still held); omitted → from the oldest audio held, which for a
   * first connection is the first captured sample.
   */
  beginStream(fromSample?: number): void {
    const from = Math.max(this.oldest, Math.min(this.captured, fromSample ?? this.oldest));
    this.next = from;
    this.streamFirst = null;
    this.streamSent = 0;
    this.streamMessages = 0;
  }

  /**
   * Send everything not yet sent on this stream, oldest first.
   * `send(data, start)` transmits one piece; it is called once per held chunk
   * (sliced when the stream begins mid-chunk).
   */
  drain(send: (data: Float32Array, start: number) => void): number {
    let sent = 0;
    for (const c of this.chunks) {
      const end = c.start + c.data.length;
      if (end <= this.next) continue;
      const from = Math.max(c.start, this.next);
      const piece = from === c.start ? c.data : c.data.subarray(from - c.start);
      if (this.streamFirst == null) this.streamFirst = from;
      send(piece, from);
      this.next = end;
      this.streamSent += piece.length;
      this.streamMessages += 1;
      sent += piece.length;
    }
    this.trim();
    return sent;
  }

  private trim(): void {
    // Sent audio: keep `retain` samples behind the send position.
    const keepFrom = Math.min(this.next, this.captured) - this.retain;
    while (this.chunks.length > 0) {
      const c = this.chunks[0];
      if (c.start + c.data.length <= keepFrom) this.chunks.shift();
      else break;
    }
    // Unsent audio: cap it, so a socket that never comes up can't grow memory forever.
    const unsent = this.captured - this.next;
    if (unsent > this.maxUnsent) {
      const newNext = this.captured - this.maxUnsent;
      this.droppedSamples += newNext - this.next;
      this.next = newNext;
      while (this.chunks.length > 0 && this.chunks[0].start + this.chunks[0].data.length <= newNext - this.retain) this.chunks.shift();
    }
  }
}

/** Transport state shown to the user. */
export type LinkState =
  /** No session. */
  | "idle"
  /** Getting a token / opening the socket; audio is being kept. */
  | "connecting"
  /** Streaming normally. */
  | "live"
  /** Streaming, but the upload is behind (seconds in `lagSec`). */
  | "slow"
  /** The provider dropped; reconnecting while audio is kept. */
  | "reconnecting"
  /** Gave up after several attempts. */
  | "lost"
  /** Stop was pressed; waiting for the last results. */
  | "finishing";

export interface LinkHealth {
  state: LinkState;
  /** How far behind the upload is (unsent backlog + browser send buffer), seconds. */
  lagSec: number;
  /** Reconnects so far this session. */
  reconnects: number;
}

export const IDLE_HEALTH: LinkHealth = { state: "idle", lagSec: 0, reconnects: 0 };

/** Upload lag above which the user is told the connection is slow. */
export const SLOW_LAG_SEC = 2;
/** Reconnect attempts per drop before giving up. */
export const MAX_RECONNECT_ATTEMPTS = 4;

/** Seconds of audio the browser still holds for this socket. */
export function socketLagSec(bufferedAmount: number, bytesPerSample: number, sampleRate: number): number {
  return bufferedAmount / (bytesPerSample * sampleRate);
}

/** live/slow from the measured lag (other states are set explicitly). */
export function streamingState(lagSec: number): "live" | "slow" {
  return lagSec >= SLOW_LAG_SEC ? "slow" : "live";
}

/** Backoff before reconnect attempt n (1-based): 0.5 s, 1 s, 2 s, 4 s. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(4000, 500 * 2 ** Math.max(0, attempt - 1));
}

/** Health changes worth a re-render (state change, or lag moved by ≥ 0.5 s). */
export function healthChanged(a: LinkHealth, b: LinkHealth): boolean {
  return a.state !== b.state || a.reconnects !== b.reconnects || Math.abs(a.lagSec - b.lagSec) >= 0.5;
}

/**
 * A failed token call worth retrying: network trouble or a server hiccup.
 * Not when the user must sign in or the daily limit is reached
 * (ProviderAccessError.kind in lib/providerAccess) — retrying only spends
 * requests.
 */
export function isRetryableConnectError(err: unknown): boolean {
  const kind = (err as { kind?: unknown } | null)?.kind;
  return kind !== "sign-in" && kind !== "daily-limit";
}

/** Close codes that are ours (no reconnect). */
export const INTENTIONAL_CLOSE = 1000;

/**
 * Where a reconnected stream should resume: the end of the last final word
 * (so no word is lost or sent twice), never before the audio still held and
 * never after the newest audio. `lastFinalEndSec` null → resume where the
 * previous stream started (nothing was finalized yet).
 */
export function resumeSample(lastFinalEndSec: number | null, prevStreamStart: number | null, sampleRate: number): number | undefined {
  if (lastFinalEndSec != null) return Math.floor(lastFinalEndSec * sampleRate);
  return prevStreamStart ?? undefined;
}

/** Combined state of several lanes for one status line: the worst wins. */
export function combineHealth(...lanes: LinkHealth[]): LinkHealth {
  const rank: Record<LinkState, number> = { idle: 0, live: 1, finishing: 2, connecting: 3, slow: 4, reconnecting: 5, lost: 6 };
  const active = lanes.filter((l) => l.state !== "idle");
  if (active.length === 0) return IDLE_HEALTH;
  // "lost" on one lane while another is live: transcription still works.
  const working = active.filter((l) => l.state !== "lost");
  const pool = working.length > 0 ? working : active;
  const worst = pool.reduce((w, l) => (rank[l.state] > rank[w.state] ? l : w));
  return {
    state: worst.state,
    lagSec: Math.max(...pool.map((l) => l.lagSec)),
    reconnects: active.reduce((n, l) => n + l.reconnects, 0),
  };
}
