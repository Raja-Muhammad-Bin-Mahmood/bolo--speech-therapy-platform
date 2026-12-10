/**
 * Signed-in persistence against a fake Supabase client: a write that
 * returns no error but changes no row (what RLS does with a missing UPDATE
 * policy) must be reported as a failure, never as success. No network.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setSupabaseClientForTests } from "../src/lib/supabase";
import {
  NOT_SAVED_MESSAGE,
  persistEvents,
  persistMarkers,
  setEventReviewStatus,
  type OfficialDisfluencyEvent,
  type UserAccount,
} from "../src/lib/manualAnnotations";
import { saveTrainingCompletion } from "../src/lib/exerciseHistory";

const member: UserAccount = { id: "00000000-0000-4000-8000-000000000001", isLocal: false };

type Result = { data: unknown; error: { message: string; code?: string } | null };

interface Call {
  table: string;
  op: "upsert" | "update" | "select" | "insert" | "delete";
  payload?: any;
  opts?: any;
  filters: [string, unknown][];
  returning?: string;
}

/** Minimal chainable stand-in for supabase-js: records each call and asks
 *  `respond` for the `{ data, error }` it resolves to. */
function fakeClient(respond: (call: Call, index: number) => Result) {
  const calls: Call[] = [];
  const client = {
    from(table: string) {
      const begin = (op: Call["op"], payload?: any, opts?: any) => {
        const call: Call = { table, op, payload, opts, filters: [] };
        const builder: any = {
          eq(col: string, val: unknown) {
            call.filters.push([col, val]);
            return builder;
          },
          select(cols = "*") {
            call.returning = cols;
            return builder;
          },
          then(resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) {
            const index = calls.push(call) - 1;
            return Promise.resolve().then(() => respond(call, index)).then(resolve, reject);
          },
        };
        return builder;
      };
      return {
        upsert: (rows: any, opts?: any) => begin("upsert", rows, opts),
        update: (vals: any) => begin("update", vals),
      };
    },
  };
  return { client, calls };
}

const event: OfficialDisfluencyEvent = {
  id: "evt_s1_t1",
  sessionId: "s1",
  tokenId: "t1",
  word: "sun",
  firstLetter: "s",
  type: "repetition",
  timeMs: 1000,
  source: "automatic",
  reviewStatus: "suggested",
  createdAt: "2026-12-10T10:00:00.000Z",
};

afterEach(() => setSupabaseClientForTests(null));

test("review update that matches 0 rows is a failure, not a silent success", async () => {
  const { client, calls } = fakeClient(() => ({ data: [], error: null }));
  setSupabaseClientForTests(client);
  const res = await setEventReviewStatus(member, event, "confirmed");
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /didn't save this review/);
  assert.equal(res.error, NOT_SAVED_MESSAGE);
  // It asked for the changed rows back, scoped to the owner and the event.
  assert.equal(calls[0]!.op, "update");
  assert.equal(calls[0]!.returning, "id");
  assert.deepEqual(calls[0]!.payload, { review_status: "confirmed" });
  assert.deepEqual(Object.fromEntries(calls[0]!.filters), {
    user_id: member.id,
    session_id: "s1",
    token_id: "t1",
    source: "automatic",
  });
});

test("review update that returns 1 row succeeds and returns the updated event", async () => {
  const { client } = fakeClient(() => ({ data: [{ id: event.id }], error: null }));
  setSupabaseClientForTests(client);
  const res = await setEventReviewStatus(member, event, "dismissed");
  assert.equal(res.ok, true);
  assert.equal(res.event?.reviewStatus, "dismissed");
});

test("review update when review_status is missing says the migration is needed", async () => {
  const { client } = fakeClient(() => ({
    data: null,
    error: { code: "PGRST204", message: "Could not find the 'review_status' column of 'disfluency_events'" },
  }));
  setSupabaseClientForTests(client);
  const res = await setEventReviewStatus(member, event, "confirmed");
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /review_status column/);
});

test("missing review_status column: legacy fallback still saves the events", async () => {
  const { client, calls } = fakeClient((call) =>
    "review_status" in call.payload[0]
      ? { data: null, error: { code: "PGRST204", message: "Could not find the 'review_status' column of 'disfluency_events'" } }
      : { data: null, error: null }
  );
  setSupabaseClientForTests(client);
  const res = await persistEvents(member, [event, { ...event, id: "evt_s1_t2", tokenId: "t2" }]);
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  const retry = calls[1]!;
  assert.equal(retry.op, "upsert");
  assert.equal(retry.payload.length, 2);
  for (const row of retry.payload) {
    assert.ok(!("review_status" in row), "legacy rows drop review_status");
    assert.equal(row.user_id, member.id);
  }
  assert.deepEqual(retry.opts, { onConflict: "session_id,token_id,source", ignoreDuplicates: true });
});

test("event save that already exists (ignoreDuplicates, 0 rows) is still ok", async () => {
  const { client } = fakeClient(() => ({ data: null, error: null }));
  setSupabaseClientForTests(client);
  assert.equal((await persistEvents(member, [event])).ok, true);
});

test("marker upsert that writes fewer rows than sent is a failure", async () => {
  const markers = [
    { id: "m1", sessionId: "s1", timeMs: 10, createdAt: "2026-12-10T10:00:00.000Z" },
    { id: "m2", sessionId: "s1", timeMs: 20, createdAt: "2026-12-10T10:00:01.000Z" },
  ];
  const { client: short } = fakeClient(() => ({ data: [{ id: "m1" }], error: null }));
  setSupabaseClientForTests(short);
  const bad = await persistMarkers(member, markers);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /saved 1 of 2 markers/);

  const { client: full } = fakeClient(() => ({ data: [{ id: "m1" }, { id: "m2" }], error: null }));
  setSupabaseClientForTests(full);
  assert.equal((await persistMarkers(member, markers)).ok, true);
});

test("training completion upsert: 0 rows fails, 1 row succeeds", async () => {
  const done = {
    id: "tc1",
    exerciseId: "easy-onset",
    category: "onset",
    target: "s",
    exerciseName: "Easy onset",
    completedAt: "2026-12-10T10:00:00.000Z",
    durationSeconds: 60,
    status: "done",
    sessionId: null,
    mode: null,
  } as any;
  const { client: none } = fakeClient(() => ({ data: [], error: null }));
  setSupabaseClientForTests(none);
  const bad = await saveTrainingCompletion(member, done);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /didn't save this exercise/);

  const { client: one } = fakeClient(() => ({ data: [{ id: "tc1" }], error: null }));
  setSupabaseClientForTests(one);
  assert.equal((await saveTrainingCompletion(member, done)).ok, true);
});
