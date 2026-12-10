import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { jsonResponse } from "../_shared/guard.ts";
import { guard } from "../_shared/runtime.ts";

/**
 * deepgram-token — short-lived credential for the browser's live /v1/listen
 * WebSocket. Requires a signed-in, non-anonymous user, an allowed Origin and
 * a free daily grant (see ../_shared/guard.ts).
 *
 * Two modes (DEEPGRAM_TOKEN_MODE):
 *   grant (default) — POST /v1/auth/grant. Deepgram's docs: the JWT carries
 *     only usage:write (valid for /listen REST + WebSocket), and it only has
 *     to be valid when the socket opens. TTL 60 s. Returned with
 *     scheme "bearer"; the browser sends subprotocols ["bearer", <jwt>].
 *   key — temporary project key (the pre-hardening behaviour), scopes from
 *     DEEPGRAM_KEY_SCOPES (default "member"), TTL DEEPGRAM_KEY_TTL_SECONDS
 *     (default 600). Returned with scheme "token" → ["token", <key>].
 * Which mode works for browser streaming must be verified at deploy time
 * (deploy plan, step D2). Upstream error text is logged, never returned.
 * Any failure after the guard refunds the grant (g.refund()).
 */

const DEEPGRAM_API_KEY = Deno.env.get("DEEPGRAM_API_KEY");
const MODE = (Deno.env.get("DEEPGRAM_TOKEN_MODE") ?? "grant").trim().toLowerCase();
const GRANT_TTL_SECONDS = 60;
const KEY_SCOPES = (Deno.env.get("DEEPGRAM_KEY_SCOPES") ?? "member")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const KEY_TTL_SECONDS = (() => {
  const n = Number(Deno.env.get("DEEPGRAM_KEY_TTL_SECONDS") ?? "600");
  return Number.isInteger(n) && n >= 30 && n <= 3600 ? n : 600;
})();

const UPSTREAM_FAILED = { class: "upstream", error: "Live transcription is unavailable right now. Try again later." };

async function upstreamText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

async function mintGrant(): Promise<{ token: string; ttl: number } | null> {
  const res = await fetch("https://api.deepgram.com/v1/auth/grant", {
    method: "POST",
    headers: { Authorization: `Token ${DEEPGRAM_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl_seconds: GRANT_TTL_SECONDS }),
  });
  if (!res.ok) {
    console.error(`deepgram-token: auth/grant ${res.status}: ${await upstreamText(res)}`);
    return null;
  }
  const data = await res.json();
  if (!data?.access_token) {
    console.error("deepgram-token: auth/grant response had no access_token");
    return null;
  }
  return { token: data.access_token, ttl: Number(data.expires_in ?? GRANT_TTL_SECONDS) };
}

async function mintKey(): Promise<{ token: string; ttl: number } | null> {
  const projectsRes = await fetch("https://api.deepgram.com/v1/projects", {
    headers: { Authorization: `Token ${DEEPGRAM_API_KEY}` },
  });
  if (!projectsRes.ok) {
    console.error(`deepgram-token: projects ${projectsRes.status}: ${await upstreamText(projectsRes)}`);
    return null;
  }
  const pd = await projectsRes.json();
  const projects = Array.isArray(pd) ? pd : pd?.projects;
  const projectId = Array.isArray(projects) ? projects[0]?.project_id : undefined;
  if (!projectId) {
    console.error("deepgram-token: no project for this key");
    return null;
  }
  const keyRes = await fetch(`https://api.deepgram.com/v1/projects/${projectId}/keys`, {
    method: "POST",
    headers: { Authorization: `Token ${DEEPGRAM_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      comment: "BOLO live transcription (browser subprotocol auth)",
      scopes: KEY_SCOPES,
      tags: ["bolo"],
      time_to_live_in_seconds: KEY_TTL_SECONDS,
    }),
  });
  if (!keyRes.ok) {
    console.error(`deepgram-token: create key ${keyRes.status}: ${await upstreamText(keyRes)}`);
    return null;
  }
  const keyData = await keyRes.json();
  if (!keyData?.key) {
    console.error("deepgram-token: create key response had no key");
    return null;
  }
  return { token: keyData.key, ttl: KEY_TTL_SECONDS };
}

Deno.serve(async (req: Request) => {
  const g = await guard(req, "deepgram");
  if (!g.ok) return g.response;

  if (!DEEPGRAM_API_KEY) {
    console.error("deepgram-token: DEEPGRAM_API_KEY secret missing");
    await g.refund();
    return jsonResponse({ class: "missing-secret", error: "Live transcription isn't configured." }, 500, g.cors);
  }

  try {
    const keyMode = MODE === "key";
    const minted = keyMode ? await mintKey() : await mintGrant();
    if (!minted) {
      await g.refund();
      return jsonResponse(UPSTREAM_FAILED, 502, g.cors);
    }
    return jsonResponse(
      { token: minted.token, scheme: keyMode ? "token" : "bearer", ttl_seconds: minted.ttl },
      200,
      g.cors
    );
  } catch (err) {
    console.error("deepgram-token error:", String(err).slice(0, 300));
    await g.refund();
    return jsonResponse(UPSTREAM_FAILED, 502, g.cors);
  }
});
