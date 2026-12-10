import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { GoogleGenAI } from "npm:@google/genai@2.16.0";
import { jsonResponse } from "../_shared/guard.ts";
import { guard } from "../_shared/runtime.ts";
import {
  MAX_BODY_BYTES,
  REPORT_RESPONSE_SCHEMA,
  buildReportPrompt,
  validateCloserReportInput,
} from "../_shared/closerReport.ts";

/**
 * closer-report — post-call sales coaching report.
 *
 * The client sends ONLY { scenarioId, transcript, durationSeconds } plus an
 * optional outcome (how the call ended). The
 * system prompt, the report prompt and the JSON schema live here
 * (../_shared/closerReport.ts), so the Gemini key can no longer be used to
 * run arbitrary prompts. Requires a signed-in, non-anonymous user, an
 * allowed Origin and a free daily grant (../_shared/guard.ts).
 *
 * Errors are classified (class field) so the client can show a useful
 * message; raw upstream text is logged here and never returned. Invalid
 * input and upstream failures refund the grant (g.refund()).
 */

const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
// Probe-verified 2026-08-08: gemini-3-flash-preview works for this key.
const REPORT_MODEL = "gemini-3-flash-preview";

function classifyError(err: unknown): { cls: string; status: number; message: string } {
  const raw = String((err as Error)?.message || err);
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
    return { cls: "quota", status: 503, message: "The report service is busy. Try again in a few minutes." };
  }
  if (/404|NOT_FOUND|model.*not found|no longer available/i.test(raw)) {
    return { cls: "model-unavailable", status: 502, message: "The report model is unavailable right now." };
  }
  if (/ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|API key not valid|PERMISSION_DENIED|401|403|UNAUTHENTICATED/i.test(raw)) {
    return { cls: "provider-config", status: 502, message: "The report service isn't configured correctly." };
  }
  return { cls: "unknown", status: 502, message: "The report couldn't be generated right now." };
}

Deno.serve(async (req: Request) => {
  const g = await guard(req, "closer-report");
  if (!g.ok) return g.response;
  const json = (body: unknown, status: number) => jsonResponse(body, status, g.cors);

  if (!GEMINI_API_KEY) {
    console.error("closer-report: GEMINI_API_KEY secret missing");
    await g.refund();
    return json({ class: "missing-secret", error: "The report service isn't configured." }, 500);
  }

  // Read and validate the body before spending anything upstream.
  let body: unknown;
  try {
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      await g.refund();
      return json({ class: "invalid-input", error: "Request is too large." }, 413);
    }
    body = JSON.parse(text);
  } catch {
    await g.refund();
    return json({ class: "invalid-input", error: "Body must be JSON." }, 400);
  }
  const v = validateCloserReportInput(body);
  if (!v.ok) {
    await g.refund();
    return json({ class: "invalid-input", error: v.error }, 400);
  }

  try {
    const { system, user } = buildReportPrompt(
      v.scenario,
      v.value.transcript,
      v.value.durationSeconds,
      v.value.outcome
    );
    const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
    const result = await ai.models.generateContent({
      model: REPORT_MODEL,
      contents: [{ role: "user", parts: [{ text: user }] }],
      config: {
        systemInstruction: system,
        responseMimeType: "application/json",
        responseSchema: REPORT_RESPONSE_SCHEMA,
        temperature: 0.7,
        maxOutputTokens: 4096,
      },
    });
    const text = result?.text;
    if (!text) throw new Error("Model returned no content");
    const parsed = JSON.parse(text);
    return json(parsed, 200);
  } catch (err) {
    console.error("closer-report error:", String(err).slice(0, 300));
    await g.refund();
    const { cls, status, message } = classifyError(err);
    return json({ class: cls, error: message }, status);
  }
});
