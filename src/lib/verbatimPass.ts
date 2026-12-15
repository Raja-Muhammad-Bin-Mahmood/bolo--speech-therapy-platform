/**
 * BOLO — the after-Stop "verbatim pass" (client side).
 *
 * After the user agrees (the review shows "Your recording is sent to
 * ElevenLabs to find stammers."), the sealed session WAV (lib/sessionAudio)
 * goes to the verbatim-transcript edge function: ElevenLabs Scribe v2,
 * AssemblyAI as the fallback. The verbatim words come back on the session
 * clock and become the review's transcript (sessionMoments `verbatimPassWords`).
 * The result is kept in this browser (localStorage, per session) so a
 * reload of the review doesn't send the audio again.
 */
import { SUPABASE_URL } from "./supabase";
import { describeProviderFailure, NETWORK_MESSAGE, ProviderAccessError, SIGN_IN_MESSAGES, userAccessToken } from "./providerAccess";
import type { VerbatimResult } from "../../supabase/functions/_shared/verbatimTranscript";
import { passFindingsFromWav, type PassFinding } from "./passAcoustics";

/** The pass's words plus the acoustic rules judged at their times
 *  (lib/passAcoustics), computed here from the same WAV: the audio itself
 *  is never stored, so a reload reuses the saved findings. */
export type VerbatimPassResult = VerbatimResult & { debug?: boolean; findings?: PassFinding[] };

export const VERBATIM_NOTICE = "Your recording is sent to ElevenLabs to find stammers.";
const CONSENT_KEY = "bolo.verbatimPass.consent";
const RESULT_KEY = (sessionId: string) => `bolo.verbatimPass.result.${sessionId}`;

export function verbatimConsent(): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === "yes";
  } catch {
    return false;
  }
}

export function setVerbatimConsent(on: boolean): void {
  try {
    if (on) localStorage.setItem(CONSENT_KEY, "yes");
    else localStorage.removeItem(CONSENT_KEY);
  } catch {
    // private mode: the user is just asked again next time
  }
}

export function savedVerbatimPassResult(sessionId: string): VerbatimPassResult | null {
  try {
    const raw = localStorage.getItem(RESULT_KEY(sessionId));
    return raw ? (JSON.parse(raw) as VerbatimPassResult) : null;
  } catch {
    return null;
  }
}

function saveVerbatimPassResult(sessionId: string, r: VerbatimPassResult): void {
  try {
    localStorage.setItem(RESULT_KEY(sessionId), JSON.stringify({ provider: r.provider, words: r.words, durationSec: r.durationSec, findings: r.findings }));
  } catch {
    // too big or blocked: the review just can't be reloaded without a resend
  }
}

// One request per session at a time: a second caller (the review mounting
// twice, an effect firing again) gets the same answer, and the audio is sent
// and paid for once. A failed request is forgotten so "Try again" can send.
const inFlight = new Map<string, Promise<VerbatimPassResult>>();

/** Send the WAV and return the verbatim words. Throws ProviderAccessError
 *  with a message ready to show. */
export function runVerbatimPass(sessionId: string, wav: Uint8Array): Promise<VerbatimPassResult> {
  const saved = savedVerbatimPassResult(sessionId);
  if (saved) return Promise.resolve(saved);
  const pending = inFlight.get(sessionId);
  if (pending) return pending;
  const p = sendVerbatimPass(sessionId, wav).finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, p);
  return p;
}

async function sendVerbatimPass(sessionId: string, wav: Uint8Array): Promise<VerbatimPassResult> {
  const token = await userAccessToken();
  if (!token) throw new ProviderAccessError("sign-in", SIGN_IN_MESSAGES.verbatim);
  let res: Response;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/verbatim-transcript`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav", Authorization: `Bearer ${token}` },
      body: new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }),
    });
  } catch {
    throw new ProviderAccessError("network", NETWORK_MESSAGE);
  }
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body || !Array.isArray(body.words)) {
    const d = describeProviderFailure(res.ok ? 502 : res.status, "verbatim", body);
    throw new ProviderAccessError(d.kind, d.message, res.status, typeof body?.class === "string" ? body.class : null);
  }
  const result = body as VerbatimPassResult;
  // The session WAV starts at the session clock's t = 0, like the words.
  try {
    result.findings = passFindingsFromWav(wav, result.words);
  } catch {
    result.findings = [];
  }
  saveVerbatimPassResult(sessionId, result);
  return result;
}
