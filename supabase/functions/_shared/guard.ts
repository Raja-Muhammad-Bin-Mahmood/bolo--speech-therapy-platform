/**
 * BOLO — shared request guard for the provider-token edge functions.
 *
 * Pure TypeScript: no Deno globals, no URL imports. The functions wire in
 * real dependencies (supabase-js, env) through runtime.ts; unit tests in
 * tests/edgeGuard.test.ts wire in fakes and run under `npm test` offline.
 *
 * Order of checks for every request:
 *   1. CORS: the Origin must be listed in ALLOWED_ORIGINS. Preflights from
 *      other origins get 403 with no Access-Control-* headers.
 *   2. Method: only POST (and OPTIONS preflight). Anything else → 405.
 *   3. Auth: `Authorization: Bearer <user access token>`. The token must
 *      carry role "authenticated" (the public anon key and the service key
 *      are rejected), resolve to a real user via auth.getUser(), and that
 *      user must not be anonymous. Any failure → 401.
 *   4. Quota: one grant per call, at most `dailyLimit` per user per provider
 *      per UTC day. Over the limit → 429. If the quota store is unreachable
 *      the call is refused (503): no provider spend without accounting.
 *
 * A passed guard carries `refund()`. A function calls it when the provider
 * call fails after the grant was claimed, so failures don't count against
 * the user's daily limit. It removes at most one grant per request and
 * never throws.
 */

export type Provider = "deepgram" | "speechmatics" | "gemini-live" | "closer-report" | "verbatim-transcript";

export const DEFAULT_DAILY_LIMIT = 30;

/** Built-in per-provider limits. gemini-live mints a new single-use token on
 *  every reconnect, so one Closer call can take several grants. */
export const PROVIDER_DEFAULT_LIMITS: Readonly<Record<Provider, number>> = {
  deepgram: DEFAULT_DAILY_LIMIT,
  speechmatics: DEFAULT_DAILY_LIMIT,
  "gemini-live": 60,
  "closer-report": DEFAULT_DAILY_LIMIT,
  /** one call per finished session; each sends up to 10 min of audio */
  "verbatim-transcript": 20,
};

/** Used when ALLOWED_ORIGINS is unset: local development only. Production
 *  must set ALLOWED_ORIGINS explicitly (see supabase/functions/.env.example). */
export const DEFAULT_ALLOWED_ORIGINS = ["http://localhost:5173"];

export interface GuardEnv {
  allowedOrigins: string[];
  dailyLimit: number;
}

export interface AuthUser {
  id: string;
  is_anonymous?: boolean | null;
}

export interface GrantResult {
  allowed: boolean;
  used: number;
}

export interface GuardDeps {
  /** Resolve an access token to its user (supabase.auth.getUser(token)).
   *  Return null when the token is invalid or expired. */
  getUser(token: string): Promise<AuthUser | null>;
  /** Atomically record one grant if the user is under the limit. */
  claimGrant(userId: string, provider: Provider, dailyLimit: number): Promise<GrantResult>;
  /** Remove one of today's grants for this user + provider (the refund for
   *  a provider call that failed after the claim). */
  refundGrant(userId: string, provider: Provider): Promise<void>;
  /** Server-side log (never sent to the client). */
  log?(message: string): void;
}

export type GuardResult =
  | { ok: true; user: AuthUser; cors: Record<string, string>; refund: () => Promise<void> }
  | { ok: false; response: Response };

// ─── Env parsing ────────────────────────────────────────────────────────

function normalizeOrigin(o: string): string {
  return o.trim().replace(/\/+$/, "").toLowerCase();
}

/** Comma-separated list → exact origins. "*" and blanks are ignored: a
 *  wildcard would defeat the point of the allow-list. */
export function parseAllowedOrigins(raw: string | undefined | null): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_ALLOWED_ORIGINS];
  const list = raw
    .split(",")
    .map(normalizeOrigin)
    .filter((o) => o && o !== "*" && /^https?:\/\/[^/\s]+$/.test(o));
  return [...new Set(list)];
}

export function parseDailyLimit(raw: string | undefined | null, fallback = DEFAULT_DAILY_LIMIT): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 10_000 ? n : fallback;
}

/** Env name of a provider's own override, e.g. PROVIDER_DAILY_LIMIT_GEMINI_LIVE. */
export function providerLimitEnvName(provider: Provider): string {
  return `PROVIDER_DAILY_LIMIT_${provider.toUpperCase().replace(/-/g, "_")}`;
}

/** Daily limit for one provider. First valid value wins:
 *  PROVIDER_DAILY_LIMIT_<PROVIDER> → PROVIDER_DAILY_LIMIT → the built-in
 *  default for that provider (30; gemini-live 60). */
export function dailyLimitFor(provider: Provider, getEnv: (name: string) => string | undefined | null): number {
  const builtIn = PROVIDER_DEFAULT_LIMITS[provider];
  const global = parseDailyLimit(getEnv("PROVIDER_DAILY_LIMIT"), builtIn);
  return parseDailyLimit(getEnv(providerLimitEnvName(provider)), global);
}

// ─── CORS ───────────────────────────────────────────────────────────────

export const ALLOWED_METHODS = "POST, OPTIONS";
export const ALLOWED_HEADERS = "authorization, x-client-info, apikey, content-type";

/** CORS headers for an allowed origin, or null when the origin is not on
 *  the list (no Access-Control-* headers are ever sent for it). */
export function corsHeadersFor(origin: string | null, allowed: string[]): Record<string, string> | null {
  if (!origin) return null;
  const o = normalizeOrigin(origin);
  if (!allowed.includes(o)) return null;
  return {
    "Access-Control-Allow-Origin": origin.trim().replace(/\/+$/, ""),
    "Access-Control-Allow-Methods": ALLOWED_METHODS,
    "Access-Control-Allow-Headers": ALLOWED_HEADERS,
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export function jsonResponse(
  body: unknown,
  status: number,
  cors: Record<string, string> | null = null,
  extra: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(cors ?? { Vary: "Origin" }),
      ...extra,
    },
  });
}

// ─── Tokens ─────────────────────────────────────────────────────────────

export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1]! : null;
}

function base64UrlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return atob(padded);
}

/** Read a JWT's claims WITHOUT verifying it. Only used to reject the anon
 *  and service keys early; the signature is checked by auth.getUser(). */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(base64UrlDecode(parts[1]!));
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Seconds until the next UTC midnight (when the daily quota resets). */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

// ─── The guard ──────────────────────────────────────────────────────────

const SIGN_IN = {
  class: "auth-required",
  error: "Sign in to use this feature.",
};

export async function guardRequest(
  req: Request,
  provider: Provider,
  env: GuardEnv,
  deps: GuardDeps,
  now: Date = new Date()
): Promise<GuardResult> {
  const origin = req.headers.get("origin");
  const cors = corsHeadersFor(origin, env.allowedOrigins);

  // 1. CORS. A browser always sends Origin on a cross-origin call; a call
  //    with no Origin (curl, server) gets no CORS headers but still has to
  //    pass the auth check below.
  if (origin && !cors) {
    deps.log?.(`[guard] ${provider}: origin not allowed: ${origin}`);
    return { ok: false, response: jsonResponse({ class: "origin-not-allowed", error: "Origin not allowed." }, 403) };
  }
  if (req.method === "OPTIONS") {
    return { ok: false, response: new Response(null, { status: 204, headers: cors ?? {} }) };
  }

  // 2. Method.
  if (req.method !== "POST") {
    return {
      ok: false,
      response: jsonResponse({ class: "method-not-allowed", error: "Method not allowed." }, 405, cors, {
        Allow: ALLOWED_METHODS,
      }),
    };
  }

  // 3. Auth.
  const token = bearerToken(req.headers.get("authorization"));
  if (!token) return { ok: false, response: jsonResponse(SIGN_IN, 401, cors) };
  const claims = decodeJwtClaims(token);
  if (!claims || claims.role !== "authenticated") {
    // The public anon key (role "anon"), the service key, or garbage.
    return { ok: false, response: jsonResponse(SIGN_IN, 401, cors) };
  }
  let user: AuthUser | null = null;
  try {
    user = await deps.getUser(token);
  } catch (err) {
    deps.log?.(`[guard] ${provider}: getUser failed: ${String(err).slice(0, 200)}`);
    user = null;
  }
  if (!user || !user.id) return { ok: false, response: jsonResponse(SIGN_IN, 401, cors) };
  if (user.is_anonymous || claims.is_anonymous === true) {
    return {
      ok: false,
      response: jsonResponse(
        { class: "auth-required", error: "Create an account or sign in to use this feature." },
        401,
        cors
      ),
    };
  }

  // 4. Quota.
  let grant: GrantResult;
  try {
    grant = await deps.claimGrant(user.id, provider, env.dailyLimit);
  } catch (err) {
    deps.log?.(`[guard] ${provider}: quota store error: ${String(err).slice(0, 200)}`);
    return {
      ok: false,
      response: jsonResponse({ class: "quota-unavailable", error: "This service is busy. Try again in a moment." }, 503, cors),
    };
  }
  if (!grant.allowed) {
    return {
      ok: false,
      response: jsonResponse(
        { class: "daily-limit", error: "Daily limit reached; try again tomorrow.", limit: env.dailyLimit },
        429,
        cors,
        { "Retry-After": String(secondsUntilUtcMidnight(now)) }
      ),
    };
  }

  let refunded = false;
  const refund = async () => {
    if (refunded) return;
    refunded = true;
    try {
      await deps.refundGrant(user!.id, provider);
    } catch (err) {
      deps.log?.(`[guard] ${provider}: refund failed: ${String(err).slice(0, 200)}`);
    }
  };

  return { ok: true, user, cors: cors ?? { Vary: "Origin" }, refund };
}
