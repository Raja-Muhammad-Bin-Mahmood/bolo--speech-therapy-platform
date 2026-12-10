import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { jsonResponse } from "../_shared/guard.ts";
import { guard } from "../_shared/runtime.ts";

/**
 * speechmatics-token — short-lived realtime JWT for the browser's
 * Speechmatics WebSocket. Requires a signed-in, non-anonymous user, an
 * allowed Origin and a free daily grant (see ../_shared/guard.ts).
 * The API key is never logged (not even a prefix) and never returned;
 * upstream error text is logged server-side only. Any failure after the
 * guard refunds the grant (g.refund()).
 */

const SPEECHMATICS_API_KEY = Deno.env.get("SPEECHMATICS_API_KEY");
// Speechmatics temp keys for type=rt; the token is only needed to open the
// socket. Kept at the previous 3600 s until a shorter TTL is verified live.
const TTL_SECONDS = 3600;

const UPSTREAM_FAILED = { class: "upstream", error: "Live transcription is unavailable right now. Try again later." };

Deno.serve(async (req: Request) => {
  const g = await guard(req, "speechmatics");
  if (!g.ok) return g.response;

  if (!SPEECHMATICS_API_KEY) {
    console.error("speechmatics-token: SPEECHMATICS_API_KEY secret missing");
    await g.refund();
    return jsonResponse({ class: "missing-secret", error: "Live transcription isn't configured." }, 500, g.cors);
  }

  try {
    const res = await fetch("https://mp.speechmatics.com/v1/api_keys?type=rt", {
      method: "POST",
      headers: { Authorization: `Bearer ${SPEECHMATICS_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`speechmatics-token: upstream ${res.status}: ${text.slice(0, 300)}`);
      await g.refund();
      return jsonResponse(UPSTREAM_FAILED, 502, g.cors);
    }
    const data = await res.json();
    // Speechmatics returns the temp JWT under `key_value`.
    const jwt = data?.key_value || data?.jwt;
    if (!jwt) {
      console.error("speechmatics-token: response had no key_value");
      await g.refund();
      return jsonResponse(UPSTREAM_FAILED, 502, g.cors);
    }
    return jsonResponse({ token: jwt, ttl_seconds: TTL_SECONDS }, 200, g.cors);
  } catch (err) {
    console.error("speechmatics-token error:", String(err).slice(0, 300));
    await g.refund();
    return jsonResponse(UPSTREAM_FAILED, 502, g.cors);
  }
});
