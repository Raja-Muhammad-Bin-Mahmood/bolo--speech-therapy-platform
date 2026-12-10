/**
 * Review loop: a user's verdict on what Bolo noticed must persist and must
 * change what Bolo coaches next. Runs in Node against the local (guest)
 * store — no network, no provider accounts.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateConfirmedOnsets,
  loadSessionEvents,
  persistEvents,
  reviewStatusOf,
  setEventReviewStatus,
  type OfficialDisfluencyEvent,
  type UserAccount,
} from "../src/lib/manualAnnotations";
import { buildTrainingProfile, tallyReviewedEvents } from "../src/lib/exerciseHistory";
import { recommendExercises } from "../src/lib/exerciseRecommender";

const guest: UserAccount = { id: "demo-user-test", isLocal: true };

function auto(word: string, tokenId: string, type = "repetition"): OfficialDisfluencyEvent {
  return {
    id: `evt_s1_${tokenId}`,
    sessionId: "s1",
    tokenId,
    word,
    firstLetter: word[0]!.toLowerCase(),
    type,
    timeMs: 1000,
    source: "automatic",
    reviewStatus: "suggested",
    createdAt: "2026-12-10T10:00:00.000Z",
  };
}

beforeEach(() => localStorage.clear());

test("legacy events without a status: automatic = suggested, manual = confirmed", () => {
  const a = { ...auto("sun", "t1"), reviewStatus: undefined };
  assert.equal(reviewStatusOf(a), "suggested");
  assert.equal(reviewStatusOf({ ...a, source: "manual" }), "confirmed");
});

test("only confirmed stutter-like events reach the long-term onset history", () => {
  const events = [
    { ...auto("sun", "t1"), reviewStatus: "confirmed" as const },
    { ...auto("sea", "t2") }, // suggested
    { ...auto("road", "t3"), reviewStatus: "dismissed" as const },
    { ...auto("um", "t4", "filler"), reviewStatus: "confirmed" as const },
  ];
  assert.deepEqual(aggregateConfirmedOnsets(events), [{ letter: "s", count: 1 }]);
});

test("fillers count unless dismissed; onsets only when confirmed", () => {
  const { onsetCounts, fillerCounts } = tallyReviewedEvents([
    auto("um", "f1", "filler"),
    { ...auto("um", "f2", "filler"), reviewStatus: "dismissed" },
    auto("sun", "t1"),
  ]);
  assert.equal(fillerCounts.get("um"), 1);
  assert.equal(onsetCounts.size, 0);
});

test("a verdict persists, and re-saving the session never overwrites it", async () => {
  const e = auto("sun", "t1");
  assert.ok((await persistEvents(guest, [e])).ok);

  const res = await setEventReviewStatus(guest, e, "dismissed");
  assert.ok(res.ok);

  // The session finalizer runs persistEvents again with the same event.
  await persistEvents(guest, [e]);

  // "Reload": read straight back from storage.
  const [reloaded] = await loadSessionEvents(guest, "s1");
  assert.equal(reloaded!.reviewStatus, "dismissed");
});

test("confirming a moment changes the next recommendation; dismissing removes it", async () => {
  const e = auto("sun", "t1");
  await persistEvents(guest, [e]);

  const before = recommendExercises(await buildTrainingProfile(guest));
  assert.ok(
    !before.all.some((r) => r.category === "onset"),
    "an unreviewed guess must not drive an onset exercise"
  );

  await setEventReviewStatus(guest, e, "confirmed");
  const confirmed = recommendExercises(await buildTrainingProfile(guest));
  assert.equal(confirmed.recommended[0]!.id, "onset-s");

  await setEventReviewStatus(guest, e, "dismissed");
  const dismissed = recommendExercises(await buildTrainingProfile(guest));
  assert.ok(!dismissed.all.some((r) => r.category === "onset"));
});
