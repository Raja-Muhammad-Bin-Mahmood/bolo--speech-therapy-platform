/**
 * BOLO — calling the hosted provider functions (deepgram-token,
 * speechmatics-token, gemini-live-token, closer-report).
 *
 * The functions only serve signed-in, non-anonymous users, with a daily
 * limit per provider. This helper:
 *   • refuses up front, with a sign-in message, when there is no Supabase
 *     session (guests, local demo accounts, signed-out users) or the session
 *     is anonymous — no request is made;
 *   • sends `Authorization: Bearer <user access token>` (never the anon key);
 *   • turns 401 / 429 / network failures into clear, recoverable messages.
 * Hosted providers stay optional: callers catch ProviderAccessError and the
 * page keeps working without them.
 */
import { SUPABASE_URL, db } from "./supabase";
import { replayFakesProviders } from "./debug/replay";

export type ProviderFunction = "deepgram-token" | "speechmatics-token" | "gemini-live-token" | "closer-report" | "verbatim-transcript";
export type ProviderFeature = "transcription" | "conversation" | "report" | "verbatim";
export type ProviderFailureKind = "sign-in" | "daily-limit" | "network" | "unavailable";

export const SIGN_IN_MESSAGES: Record<ProviderFeature, string> = {
  transcription: "Sign in to use live transcription",
  conversation: "Sign in to use live conversation practice",
  report: "Sign in to get the AI call report",
  verbatim: "Sign in to get a verbatim pass for stammers",
};
export const DAILY_LIMIT_MESSAGE = "Daily limit reached; try again tomorrow";
export const NETWORK_MESSAGE = "Couldn't reach Bolo's servers. Check your connection and try again.";
export const UNAVAILABLE_MESSAGE = "This service is unavailable right now. Try again later.";

export class ProviderAccessError extends Error {
  readonly kind: ProviderFailureKind;
  readonly status: number | null;
  readonly serverClass: string | null;
  constructor(kind: ProviderFailureKind, message: string, status: number | null = null, serverClass: string | null = null) {
    super(message);
    this.name = "ProviderAccessError";
    this.kind = kind;
    this.status = status;
    this.serverClass = serverClass;
  }
}

/** Pure: what to tell the user for a failed call. `body` is the parsed
 *  `{ class, error }` the functions return, when there is one. */
export function describeProviderFailure(
  status: number | "network",
  feature: ProviderFeature,
  body?: { class?: unknown; error?: unknown } | null
): { kind: ProviderFailureKind; message: string } {
  if (status === "network") return { kind: "network", message: NETWORK_MESSAGE };
  if (status === 401) {
    return { kind: "sign-in", message: SIGN_IN_MESSAGES[feature] };
  }
  if (status === 429) return { kind: "daily-limit", message: DAILY_LIMIT_MESSAGE };
  const serverMessage = typeof body?.error === "string" && body.error.trim() ? body.error.trim().slice(0, 240) : null;
  return { kind: "unavailable", message: serverMessage ?? UNAVAILABLE_MESSAGE };
}

/** The signed-in user's access token, or null for guests / anonymous users. */
export async function userAccessToken(): Promise<string | null> {
  try {
    const { data } = await db().auth.getSession();
    const session = data?.session;
    if (!session?.access_token) return null;
    if ((session.user as { is_anonymous?: boolean } | undefined)?.is_anonymous) return null;
    return session.access_token;
  } catch {
    return null;
  }
}

/**
 * POST to a provider function as the signed-in user and return its JSON.
 * Throws ProviderAccessError for every failure, with a message ready to show.
 * `describe` can turn a function-specific error body into a better message
 * (used for Gemini's classified errors); 401 / 429 / network always use the
 * standard messages.
 */
export async function callProviderFunction<T = any>(
  fn: ProviderFunction,
  feature: ProviderFeature,
  body?: unknown,
  describe?: (status: number, body: any) => string | null
): Promise<T> {
  // Dev replay of a saved recording: the provider sockets are fakes, so
  // answer the token call locally — no request, no account, no credit.
  if (replayFakesProviders() && fn !== "closer-report") {
    return { token: "replay", scheme: "token" } as T;
  }
  const token = await userAccessToken();
  if (!token) throw new ProviderAccessError("sign-in", SIGN_IN_MESSAGES[feature]);

  let res: Response;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // Offline, DNS, CORS refusal, or a gateway response without CORS
    // headers all look the same to the browser.
    throw new ProviderAccessError("network", NETWORK_MESSAGE);
  }

  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const d = describeProviderFailure(res.status, feature, parsed);
    const custom = d.kind === "unavailable" && describe ? describe(res.status, parsed) : null;
    const cls = typeof parsed?.class === "string" ? parsed.class : null;
    throw new ProviderAccessError(d.kind, custom ?? d.message, res.status, cls);
  }
  if (parsed === null) throw new ProviderAccessError("unavailable", UNAVAILABLE_MESSAGE, res.status);
  return parsed as T;
}
