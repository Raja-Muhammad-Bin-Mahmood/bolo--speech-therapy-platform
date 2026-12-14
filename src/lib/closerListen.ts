/**
 * BOLO — the after-Stop "closer listen" (client side).
 *
 * After the user agrees (the review shows "Your recording is sent to
 * ElevenLabs to find stammers."), the sealed session WAV (lib/sessionAudio)
 * goes to the verbatim-transcript edge function: ElevenLabs Scribe v2,
 * AssemblyAI as the fallback. The verbatim words come back on the session
 * clock and become the review's transcript (sessionMoments `closerWords`).
 * The result is kept in this browser (localStorage, per session) so a
 * reload of the review doesn't send the audio again.
 */
import { SUPABASE_URL } from "./supabase";
import { describeProviderFailure, NETWORK_MESSAGE, ProviderAccessError, SIGN_IN_MESSAGES, userAccessToken } from "./providerAccess";
import type { VerbatimResult } from "../../supabase/functions/_shared/verbatimTranscript";

export type CloserResult = VerbatimResult & { debug?: boolean };

export const CLOSER_NOTICE = "Your recording is sent to ElevenLabs to find stammers.";
const CONSENT_KEY = "bolo.closerListen.consent";
const RESULT_KEY = (sessionId: string) => `bolo.closerListen.result.${sessionId}`;

export function closerConsent(): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === "yes";
  } catch {
    return false;
  }
}

export function setCloserConsent(on: boolean): void {
  try {
    if (on) localStorage.setItem(CONSENT_KEY, "yes");
    else localStorage.removeItem(CONSENT_KEY);
  } catch {
    // private mode: the user is just asked again next time
  }
}

export function savedCloserResult(sessionId: string): CloserResult | null {
  try {
    const raw = localStorage.getItem(RESULT_KEY(sessionId));
    return raw ? (JSON.parse(raw) as CloserResult) : null;
  } catch {
    return null;
  }
}

function saveCloserResult(sessionId: string, r: CloserResult): void {
  try {
    localStorage.setItem(RESULT_KEY(sessionId), JSON.stringify({ provider: r.provider, words: r.words, durationSec: r.durationSec }));
  } catch {
    // too big or blocked: the review just can't be reloaded without a resend
  }
}

/** Send the WAV and return the verbatim words. Throws ProviderAccessError
 *  with a message ready to show. */
export async function runCloserListen(sessionId: string, wav: Uint8Array): Promise<CloserResult> {
  const token = await userAccessToken();
  if (!token) throw new ProviderAccessError("sign-in", SIGN_IN_MESSAGES.closer);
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
    const d = describeProviderFailure(res.ok ? 502 : res.status, "closer", body);
    throw new ProviderAccessError(d.kind, d.message, res.status, typeof body?.class === "string" ? body.class : null);
  }
  const result = body as CloserResult;
  saveCloserResult(sessionId, result);
  return result;
}
