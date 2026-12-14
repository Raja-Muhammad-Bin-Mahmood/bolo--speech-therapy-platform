/**
 * BOLO — the session's own audio, kept in memory until the review.
 *
 * The capture hook hands every PCM chunk to the providers with its sample
 * position; the session pages also hand it here. At Stop the chunks are
 * sealed into one 16 kHz mono WAV for the after-Stop closer listen
 * (lib/closerListen.ts). Nothing is stored: it lives in this tab's memory
 * and is dropped when the next session starts or the review is left.
 * Sample 0 is the session clock's t = 0 (the first captured sample), so the
 * closer listen's word times are session times.
 */
import { encodeWav } from "./debug/wav";
import { MAX_AUDIO_SECONDS } from "../../supabase/functions/_shared/verbatimTranscript";

const TARGET_RATE = 16000;

let chunks: Float32Array[] = [];
let total = 0;
let rate = TARGET_RATE;
let truncated = false;
let sealed: { sessionId: string; wav: Uint8Array; durationSec: number; truncated: boolean } | null = null;

/** Every captured chunk, in order. A chunk at sample 0 starts a new session. */
export function push(buf: Float32Array, startSample: number, sampleRate: number | null): void {
  if (startSample === 0) {
    chunks = [];
    total = 0;
    truncated = false;
    sealed = null;
  }
  rate = sampleRate ?? TARGET_RATE;
  if (total + buf.length > rate * MAX_AUDIO_SECONDS) {
    truncated = true;
    return;
  }
  chunks.push(buf);
  total += buf.length;
}

function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  const step = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * step;
    const a = Math.floor(p);
    const f = p - a;
    out[i] = (x[a] ?? 0) * (1 - f) + (x[a + 1] ?? x[a] ?? 0) * f;
  }
  return out;
}

/** Stop: seal what was captured as this session's WAV. */
export function seal(sessionId: string): void {
  if (!total) {
    sealed = null;
    return;
  }
  const all = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  const pcm = resample(all, rate, TARGET_RATE);
  sealed = { sessionId, wav: encodeWav(pcm, TARGET_RATE), durationSec: pcm.length / TARGET_RATE, truncated };
  chunks = [];
  total = 0;
}

/** The sealed WAV of this session, if this tab still has it. */
export function sealedAudio(sessionId: string): { wav: Uint8Array; durationSec: number; truncated: boolean } | null {
  return sealed && sealed.sessionId === sessionId ? sealed : null;
}

export function drop(): void {
  sealed = null;
  chunks = [];
  total = 0;
}
