/**
 * BOLO — verbatim transcript after Stop: the pure parts (no Deno globals,
 * no URL imports), unit-tested offline in tests/verbatimTranscript.test.ts.
 *
 * The session audio (16-bit PCM WAV, mono) goes to ElevenLabs Scribe v2 in
 * verbatim mode with word timestamps; AssemblyAI STT-3.7 with disfluencies
 * is the fallback. Both are forced to English, and an AssemblyAI result with
 * non-Latin script is rejected (it drifted into Devanagari on 2 of 17 of the
 * user's English recordings and lost a real stammer). Times come back in
 * seconds from the first sample of the WAV, which is the session clock's
 * t = 0.
 */

export const MAX_AUDIO_SECONDS = 10 * 60;
/** 10 minutes of 16 kHz mono 16-bit PCM plus a header. */
export const MAX_AUDIO_BYTES = 16000 * 2 * MAX_AUDIO_SECONDS + 4096;

export interface VerbatimWord {
  text: string;
  /** seconds from the first sample */
  start: number;
  end: number;
  confidence?: number;
}

export interface VerbatimResult {
  provider: "elevenlabs" | "assemblyai";
  words: VerbatimWord[];
  durationSec: number;
  /** why the fallback ran, when it did (a class, never upstream text) */
  fallbackReason?: string;
  /** ElevenLabs accepted enable_logging=false (zero retention) */
  zeroRetention?: boolean;
  /** ElevenLabs: did a stored transcript exist to delete (true), or none (false)? */
  storedCopy?: boolean;
  /** the provider's stored transcript was deleted after we read it */
  deleted?: boolean;
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

/** Check a RIFF/WAVE PCM file and read its format. */
export function readWav(bytes: Uint8Array): { ok: true; info: WavInfo } | { ok: false; error: string } {
  if (bytes.length < 44 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return { ok: false, error: "Audio must be a WAV file." };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  let dataBytes = -1;
  while (at + 8 <= bytes.length) {
    const id = ascii(bytes, at, 4);
    const size = dv.getUint32(at + 4, true);
    if (id === "fmt " && at + 24 <= bytes.length) {
      fmt = { format: dv.getUint16(at + 8, true), channels: dv.getUint16(at + 10, true), sampleRate: dv.getUint32(at + 12, true), bits: dv.getUint16(at + 22, true) };
    } else if (id === "data") {
      dataBytes = Math.min(size, bytes.length - at - 8);
      break;
    }
    at += 8 + size + (size % 2);
  }
  if (!fmt || dataBytes < 0) return { ok: false, error: "Audio must be a WAV file." };
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1) return { ok: false, error: "Audio must be 16-bit mono PCM." };
  if (fmt.sampleRate < 8000 || fmt.sampleRate > 48000) return { ok: false, error: "Unsupported sample rate." };
  const durationSec = dataBytes / (fmt.sampleRate * 2);
  if (durationSec < 0.5) return { ok: false, error: "The recording is too short." };
  if (durationSec > MAX_AUDIO_SECONDS + 1) return { ok: false, error: "The recording is longer than 10 minutes." };
  return { ok: true, info: { sampleRate: fmt.sampleRate, channels: 1, bitsPerSample: 16, durationSec } };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** ElevenLabs speech-to-text response → words (spacing and audio events
 *  dropped; logprob → confidence). */
export function parseElevenLabs(json: unknown): { words: VerbatimWord[]; transcriptionId: string | null } {
  const j = (json ?? {}) as { words?: unknown[]; transcription_id?: unknown };
  const words: VerbatimWord[] = [];
  for (const w of j.words ?? []) {
    const x = w as { type?: string; text?: string; start?: number; end?: number; logprob?: number };
    if (x.type && x.type !== "word") continue;
    const text = typeof x.text === "string" ? x.text.trim() : "";
    const start = num(x.start);
    const end = num(x.end);
    if (!text || start == null || end == null) continue;
    const lp = num(x.logprob);
    words.push({ text, start, end: Math.max(end, start), ...(lp != null ? { confidence: +Math.exp(lp).toFixed(3) } : {}) });
  }
  return { words, transcriptionId: typeof j.transcription_id === "string" ? j.transcription_id : null };
}

/** AssemblyAI transcript → words (ms → s). */
export function parseAssemblyAI(json: unknown): VerbatimWord[] {
  const j = (json ?? {}) as { words?: unknown[] };
  const out: VerbatimWord[] = [];
  for (const w of j.words ?? []) {
    const x = w as { text?: string; start?: number; end?: number; confidence?: number };
    const text = typeof x.text === "string" ? x.text.trim() : "";
    const start = num(x.start);
    const end = num(x.end);
    if (!text || start == null || end == null) continue;
    const c = num(x.confidence);
    out.push({ text, start: start / 1000, end: Math.max(end, start) / 1000, ...(c != null ? { confidence: c } : {}) });
  }
  return out;
}

/** Any letter outside the Latin script (Devanagari, Cyrillic, CJK…). */
export function hasNonLatin(words: readonly VerbatimWord[]): boolean {
  return words.some((w) => /\p{L}/u.test(w.text) && /[^\p{Script=Latin}\P{L}]/u.test(w.text));
}

/** The AssemblyAI request: STT-3.7, keep stutters, English only. */
export function assemblyRequest(audioUrl: string): Record<string, unknown> {
  return { audio_url: audioUrl, speech_models: ["assemblyai-stt-3-7"], disfluencies: true, language_code: "en" };
}

/** ElevenLabs form fields: Scribe v2, verbatim (no_verbatim false), word
 *  timestamps, English. */
export const ELEVENLABS_FIELDS: Readonly<Record<string, string>> = {
  model_id: "scribe_v2",
  timestamps_granularity: "word",
  no_verbatim: "false",
  tag_audio_events: "false",
  language_code: "en",
  diarize: "false",
};

/** A zero-retention refusal (non-enterprise account): retry with logging. */
export function isZeroRetentionRefusal(status: number, body: string): boolean {
  return (status === 400 || status === 401 || status === 403 || status === 422) && /enable_logging|zero[\s_-]?retention|enterprise/i.test(body);
}

/** Upstream failure → a class for the client (never the raw text). */
export function classifyUpstream(status: number | null): string {
  if (status == null) return "network";
  if (status === 401 || status === 403) return "provider-config";
  if (status === 429) return "provider-busy";
  if (status >= 500) return "provider-down";
  return "provider-rejected";
}
