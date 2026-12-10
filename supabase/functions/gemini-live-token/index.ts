import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { GoogleGenAI, Modality } from "npm:@google/genai@2.16.0";
import { jsonResponse } from "../_shared/guard.ts";
import { guard } from "../_shared/runtime.ts";

/**
 * gemini-live-token
 *
 * Mints a short-lived, single-use ephemeral token for the Gemini Live API.
 * The master GEMINI_API_KEY never reaches the browser — the token is created
 * server-side and scoped (liveConnectConstraints) to the exact model + config
 * the client uses, so a stolen token can't be replayed elsewhere.
 *
 * Auth mechanism (verified 2026-08-08 against live Google endpoints):
 *   - The SDK authenticates the provisioning request with the
 *     `x-goog-api-key` header — NEVER `Authorization: Bearer`. The API key is
 *     a server-side API-key credential, not an OAuth access token.
 *   - Provisioning endpoint: POST https://generativelanguage.googleapis.com/v1beta/auth_tokens
 *   - Only { token } (auth_tokens/…) is returned to the caller. The browser
 *     never receives the API key.
 *
 * Auth model: requires a signed-in, non-anonymous user, an allowed Origin
 * and a free daily grant (../_shared/guard.ts). Every reconnect mints a new
 * single-use token, so each one counts as a grant. A failed mint refunds
 * its grant (g.refund()).
 *
 * Errors are classified (class field) so the client can show a useful,
 * developer-facing message WITHOUT ever displaying the key:
 *   missing-secret | unsupported-credential-type | invalid-key | forbidden |
 *   quota | model-unavailable | unknown
 */

const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");

// Must match the client (src/hooks/useGeminiLive.ts) exactly.
const LIVE_MODEL = "gemini-3.1-flash-live-preview";
const LIVE_VOICE = "Puck";

function classifyError(err: unknown): { cls: string; message: string } {
  const raw = String((err as Error)?.message || err);
  if (/ACCESS_TOKEN_TYPE_UNSUPPORTED/.test(raw)) {
    // Live-verified: Google returns this (HTTP 401) from the auth_tokens
    // endpoint when the stored credential is not accepted as an API key.
    // Report it truthfully — do NOT guess at a replacement key format.
    return {
      cls: "unsupported-credential-type",
      message:
        "Google rejected the stored credential type when minting the live token (ACCESS_TOKEN_TYPE_UNSUPPORTED). The AI Studio credential in GEMINI_API_KEY is not accepted by the ephemeral-token endpoint in its current form — re-store the credential from AI Studio and try again.",
    };
  }
  if (/API_KEY_INVALID|API key not valid|invalid api key/i.test(raw)) {
    return {
      cls: "invalid-key",
      message:
        "Gemini rejected the stored API key as invalid. Verify it in AI Studio and re-store it.",
    };
  }
  if (/PERMISSION_DENIED|403/.test(raw)) {
    return {
      cls: "forbidden",
      message:
        "Gemini denied access (403) — check that the credential's project has the Gemini API enabled.",
    };
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return {
      cls: "quota",
      message: "Gemini quota exceeded (429) — wait a bit and try again.",
    };
  }
  if (/404|NOT_FOUND|model.*not found/i.test(raw)) {
    return {
      cls: "model-unavailable",
      message: `The Gemini Live model (${LIVE_MODEL}) is unavailable — check the model name.`,
    };
  }
  if (/401|UNAUTHENTICATED/.test(raw)) {
    return {
      cls: "invalid-key",
      message:
        "Gemini rejected the stored credential (401). Verify it in AI Studio and re-store it.",
    };
  }
  // Raw upstream text stays in the server log (see the catch below).
  return { cls: "unknown", message: "The live conversation service is unavailable right now. Try again later." };
}

Deno.serve(async (req: Request) => {
  const g = await guard(req, "gemini-live");
  if (!g.ok) return g.response;
  const json = (body: unknown, status: number) => jsonResponse(body, status, g.cors);

  if (!GEMINI_API_KEY) {
    await g.refund();
    return json(
      {
        class: "missing-secret",
        error:
          "GEMINI_API_KEY is not configured — add it in Supabase Edge Function secrets.",
      },
      500
    );
  }

  try {
    const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

    // Single-use ephemeral token constrained to this exact live session,
    // so it cannot be used to call anything else. The SDK authenticates this
    // with `x-goog-api-key` (never Bearer) against v1beta/auth_tokens.
    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        liveConnectConstraints: {
          model: LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: LIVE_VOICE } },
            },
            generationConfig: { temperature: 1.1 },
          },
        },
      },
    });

    if (!token?.name) {
      throw new Error("Token response missing name");
    }

    console.log("Gemini live ephemeral token minted");
    return json({ token: token.name }, 200);
  } catch (err) {
    console.error("gemini-live-token error:", String(err).slice(0, 300));
    await g.refund();
    const { cls, message } = classifyError(err);
    return json({ class: cls, error: message }, 500);
  }
});
