/**
 * Client side of the hosted provider calls: guests never call out, the
 * user's access token (not the anon key) is sent, and 401 / 429 / network
 * failures become the agreed messages. fetch and the session are fakes.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setSupabaseClientForTests } from "../src/lib/supabase";
import {
  DAILY_LIMIT_MESSAGE,
  NETWORK_MESSAGE,
  ProviderAccessError,
  SIGN_IN_MESSAGES,
  callProviderFunction,
  describeProviderFailure,
} from "../src/lib/providerAccess";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSupabaseClientForTests(null);
});

function session(s: { access_token: string; user?: { is_anonymous?: boolean } } | null) {
  setSupabaseClientForTests({ auth: { getSession: async () => ({ data: { session: s }, error: null }) } });
}

function stubFetch(fn: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return fn(String(url), init);
  }) as typeof fetch;
  return calls;
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function rejects(p: Promise<unknown>): Promise<ProviderAccessError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ProviderAccessError);
    return e;
  }
  throw new Error("expected a ProviderAccessError");
}

test("messages: 401 → sign in, 429 → daily limit, network → connection", () => {
  assert.equal(describeProviderFailure(401, "transcription").message, "Sign in to use live transcription");
  assert.equal(describeProviderFailure(429, "report").message, "Daily limit reached; try again tomorrow");
  assert.equal(describeProviderFailure("network", "conversation").kind, "network");
  assert.equal(describeProviderFailure(502, "transcription", { error: "Live transcription is unavailable right now." }).message,
    "Live transcription is unavailable right now.");
});

test("guest / signed-out: sign-in message and no request at all", async () => {
  session(null);
  const calls = stubFetch(async () => json({}, 200));
  const e = await rejects(callProviderFunction("speechmatics-token", "transcription"));
  assert.equal(e.kind, "sign-in");
  assert.equal(e.message, SIGN_IN_MESSAGES.transcription);
  assert.equal(calls.length, 0);
});

test("anonymous Supabase user is treated as signed out", async () => {
  session({ access_token: "anon-user-token", user: { is_anonymous: true } });
  const calls = stubFetch(async () => json({}, 200));
  assert.equal((await rejects(callProviderFunction("deepgram-token", "transcription"))).kind, "sign-in");
  assert.equal(calls.length, 0);
});

test("signed in: POSTs with the user's access token and returns the JSON", async () => {
  session({ access_token: "user-access-token", user: { is_anonymous: false } });
  const calls = stubFetch(async () => json({ token: "t", scheme: "bearer" }, 200));
  const out = await callProviderFunction<{ token: string }>("deepgram-token", "transcription");
  assert.equal(out.token, "t");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/functions\/v1\/deepgram-token$/);
  assert.equal(calls[0]!.init.method, "POST");
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer user-access-token");
  assert.equal(h.apikey, undefined, "the anon key is not sent");
});

test("401 / 429 / network failures from a signed-in call", async () => {
  session({ access_token: "user-access-token" });
  stubFetch(async () => json({ class: "auth-required", error: "Sign in to use this feature." }, 401));
  assert.equal((await rejects(callProviderFunction("gemini-live-token", "conversation"))).message, SIGN_IN_MESSAGES.conversation);

  stubFetch(async () => json({ class: "daily-limit", error: "Daily limit reached; try again tomorrow." }, 429));
  const limited = await rejects(callProviderFunction("closer-report", "report", { scenarioId: "v1.0.0.0.0" }));
  assert.equal(limited.kind, "daily-limit");
  assert.equal(limited.message, DAILY_LIMIT_MESSAGE);

  stubFetch(async () => {
    throw new TypeError("Failed to fetch");
  });
  const offline = await rejects(callProviderFunction("speechmatics-token", "transcription"));
  assert.equal(offline.kind, "network");
  assert.equal(offline.message, NETWORK_MESSAGE);
});

test("other failures can be described by the caller (Gemini classes)", async () => {
  session({ access_token: "user-access-token" });
  stubFetch(async () => json({ class: "model-unavailable", error: "x" }, 500));
  const e = await rejects(
    callProviderFunction("gemini-live-token", "conversation", undefined, (_s, b) => `class=${b.class}`)
  );
  assert.equal(e.kind, "unavailable");
  assert.equal(e.message, "class=model-unavailable");
});
