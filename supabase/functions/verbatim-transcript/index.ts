import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { jsonResponse } from "../_shared/guard.ts";
import { guard } from "../_shared/runtime.ts";
import {
  ELEVENLABS_FIELDS,
  MAX_AUDIO_BYTES,
  assemblyRequest,
  classifyUpstream,
  hasNonLatin,
  isZeroRetentionRefusal,
  parseAssemblyAI,
  parseElevenLabs,
  readWav,
  type VerbatimResult,
} from "../_shared/verbatimTranscript.ts";

/**
 * verbatim-transcript — the after-Stop "verbatim pass" for stammers.
 *
 * The client POSTs the session audio (16-bit mono PCM WAV, ≤ 10 min) as the
 * raw body. It goes to ElevenLabs Scribe v2 (verbatim, word timestamps,
 * English); AssemblyAI STT-3.7 (disfluencies, English) is the fallback, and
 * its result is rejected if it contains non-Latin script. Returns
 * { provider, words: [{ text, start, end, confidence? }], durationSec }.
 *
 * Same guard as the token functions (../_shared/guard.ts): allowed Origin,
 * signed-in non-anonymous user, one daily grant per call; the grant is
 * refunded when the input is invalid or both providers fail.
 *
 * Data: zero retention (enable_logging=false) is asked for only when
 * ELEVENLABS_ZERO_RETENTION=true (enterprise plans); otherwise the request
 * goes with logging on. The stored transcript is then deleted at both
 * providers. Nothing is kept
 * here. Raw upstream text is logged (server side only), never returned.
 */

const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY");
const ASSEMBLYAI_API_KEY = Deno.env.get("ASSEMBLYAI_API_KEY");
const EL = "https://api.elevenlabs.io/v1/speech-to-text";
const AAI = "https://api.assemblyai.com/v2";
/** Stay well inside the edge function's wall-clock limit. */
const ELEVENLABS_TIMEOUT_MS = 70_000;
const ASSEMBLY_BUDGET_MS = 60_000;

/** Zero retention (enable_logging=false) is enterprise-only: refused on
 *  Bolo's plan (live run 2026-12-15), where trying costs a wasted request
 *  per instance. Only tried when ELEVENLABS_ZERO_RETENTION=true; the stored
 *  transcript is deleted after reading either way. */
const TRY_ZERO_RETENTION = Deno.env.get("ELEVENLABS_ZERO_RETENTION") === "true";
/** Learned per instance: this account can't use zero retention. */
let zeroRetentionRefused = !TRY_ZERO_RETENTION;

class Upstream extends Error {
  constructor(public status: number | null, detail: string) {
    super(detail);
  }
}

async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await run(ctl.signal);
  } catch (err) {
    if (ctl.signal.aborted) throw new Upstream(null, `timeout after ${ms} ms`);
    if (err instanceof Upstream) throw err;
    throw new Upstream(null, String(err).slice(0, 200));
  } finally {
    clearTimeout(t);
  }
}

async function elevenLabs(wav: Uint8Array<ArrayBuffer>, durationSec: number): Promise<VerbatimResult> {
  const send = async (zeroRetention: boolean) => {
    const fd = new FormData();
    fd.append("file", new Blob([wav], { type: "audio/wav" }), "session.wav");
    for (const [k, v] of Object.entries(ELEVENLABS_FIELDS)) fd.append(k, v);
    const url = zeroRetention ? `${EL}?enable_logging=false` : EL;
    return await withTimeout(ELEVENLABS_TIMEOUT_MS, (signal) =>
      fetch(url, { method: "POST", headers: { "xi-api-key": ELEVENLABS_API_KEY! }, body: fd, signal })
    );
  };
  let zeroRetention = !zeroRetentionRefused;
  let res = await send(zeroRetention);
  if (!res.ok && zeroRetention) {
    const body = await res.text();
    if (!isZeroRetentionRefusal(res.status, body)) throw new Upstream(res.status, body.slice(0, 300));
    console.warn("verbatim-transcript: zero retention refused for this account; sending with logging");
    zeroRetentionRefused = true;
    zeroRetention = false;
    res = await send(false);
  }
  if (!res.ok) throw new Upstream(res.status, (await res.text()).slice(0, 300));
  const { words, transcriptionId } = parseElevenLabs(await res.json());
  // Delete even when zero retention seemed accepted: a 404 then shows that
  // nothing was stored; a 200 shows it was stored (and is now removed).
  let deleted = false;
  let storedCopy: boolean | undefined;
  if (transcriptionId) {
    try {
      const d = await withTimeout(8_000, (signal) =>
        fetch(`${EL}/transcripts/${encodeURIComponent(transcriptionId)}`, { method: "DELETE", headers: { "xi-api-key": ELEVENLABS_API_KEY! }, signal })
      );
      if (d.ok) {
        deleted = true;
        storedCopy = true;
      } else if (d.status === 404) {
        deleted = true;
        storedCopy = false;
      } else console.warn(`verbatim-transcript: ElevenLabs delete returned ${d.status}`);
    } catch (err) {
      console.warn("verbatim-transcript: ElevenLabs delete failed:", String(err).slice(0, 200));
    }
  }
  if (!transcriptionId) deleted = zeroRetention;
  console.log(`verbatim-transcript: elevenlabs zeroRetention=${zeroRetention} storedCopy=${storedCopy ?? "unknown"} deleted=${deleted}`);
  return { provider: "elevenlabs", words, durationSec, zeroRetention, storedCopy, deleted };
}

async function assemblyAI(wav: Uint8Array<ArrayBuffer>, durationSec: number): Promise<VerbatimResult> {
  const t0 = Date.now();
  const left = () => Math.max(1_000, ASSEMBLY_BUDGET_MS - (Date.now() - t0));
  const auth = { authorization: ASSEMBLYAI_API_KEY! };
  const up = await withTimeout(left(), (signal) => fetch(`${AAI}/upload`, { method: "POST", headers: auth, body: wav, signal }));
  if (!up.ok) throw new Upstream(up.status, (await up.text()).slice(0, 300));
  const { upload_url } = (await up.json()) as { upload_url: string };
  const cr = await withTimeout(left(), (signal) =>
    fetch(`${AAI}/transcript`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(assemblyRequest(upload_url)), signal })
  );
  if (!cr.ok) throw new Upstream(cr.status, (await cr.text()).slice(0, 300));
  const { id } = (await cr.json()) as { id: string };
  let words: ReturnType<typeof parseAssemblyAI> | null = null;
  let failure: Upstream | null = null;
  try {
    while (!words) {
      if (Date.now() - t0 > ASSEMBLY_BUDGET_MS) throw new Upstream(null, "AssemblyAI did not finish in time");
      await new Promise((r) => setTimeout(r, 1500));
      const pr = await withTimeout(left(), (signal) => fetch(`${AAI}/transcript/${id}`, { headers: auth, signal }));
      if (!pr.ok) throw new Upstream(pr.status, (await pr.text()).slice(0, 300));
      const j = (await pr.json()) as { status: string; error?: string };
      if (j.status === "error") throw new Upstream(422, String(j.error ?? "transcription error").slice(0, 300));
      if (j.status === "completed") words = parseAssemblyAI(j);
    }
    if (hasNonLatin(words)) throw new Upstream(422, "non-Latin script in an English transcript");
  } catch (err) {
    failure = err instanceof Upstream ? err : new Upstream(null, String(err).slice(0, 200));
  }
  // Delete the transcript either way (AssemblyAI then removes the uploaded audio too).
  let deleted = false;
  try {
    const d = await withTimeout(8_000, (signal) => fetch(`${AAI}/transcript/${id}`, { method: "DELETE", headers: auth, signal }));
    deleted = d.ok;
    if (!d.ok) console.warn(`verbatim-transcript: AssemblyAI delete returned ${d.status}`);
  } catch (err) {
    console.warn("verbatim-transcript: AssemblyAI delete failed:", String(err).slice(0, 200));
  }
  if (failure || !words) throw failure ?? new Upstream(null, "no words");
  return { provider: "assemblyai", words, durationSec, deleted };
}

Deno.serve(async (req: Request) => {
  const g = await guard(req, "verbatim-transcript");
  if (!g.ok) return g.response;
  const json = (body: unknown, status: number) => jsonResponse(body, status, g.cors);

  if (!ELEVENLABS_API_KEY && !ASSEMBLYAI_API_KEY) {
    console.error("verbatim-transcript: ELEVENLABS_API_KEY and ASSEMBLYAI_API_KEY missing");
    await g.refund();
    return json({ class: "missing-secret", error: "The verbatim pass isn't configured." }, 500);
  }

  // Read and check the audio before spending anything upstream.
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_AUDIO_BYTES) {
    await g.refund();
    return json({ class: "invalid-input", error: "The recording is longer than 10 minutes." }, 413);
  }
  let wav: Uint8Array<ArrayBuffer>;
  try {
    wav = new Uint8Array(await req.arrayBuffer());
  } catch {
    await g.refund();
    return json({ class: "invalid-input", error: "Could not read the audio." }, 400);
  }
  if (wav.length > MAX_AUDIO_BYTES) {
    await g.refund();
    return json({ class: "invalid-input", error: "The recording is longer than 10 minutes." }, 413);
  }
  const info = readWav(wav);
  if (!info.ok) {
    await g.refund();
    return json({ class: "invalid-input", error: info.error }, 400);
  }

  let fallbackReason: string | undefined;
  if (ELEVENLABS_API_KEY) {
    try {
      return json(await elevenLabs(wav, info.info.durationSec), 200);
    } catch (err) {
      const status = err instanceof Upstream ? err.status : null;
      fallbackReason = classifyUpstream(status);
      console.error(`verbatim-transcript: ElevenLabs failed (${status ?? "no status"}):`, String((err as Error).message).slice(0, 300));
    }
  } else fallbackReason = "missing-secret";

  if (ASSEMBLYAI_API_KEY) {
    try {
      return json({ ...(await assemblyAI(wav, info.info.durationSec)), fallbackReason }, 200);
    } catch (err) {
      const status = err instanceof Upstream ? err.status : null;
      console.error(`verbatim-transcript: AssemblyAI failed (${status ?? "no status"}):`, String((err as Error).message).slice(0, 300));
      await g.refund();
      return json({ class: classifyUpstream(status), error: "The verbatim pass isn't available right now." }, 502);
    }
  }
  await g.refund();
  return json({ class: fallbackReason ?? "unknown", error: "The verbatim pass isn't available right now." }, 502);
});
