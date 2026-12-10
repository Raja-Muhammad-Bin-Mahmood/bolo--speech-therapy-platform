/**
 * Session-end save status (src/lib/sessionSaveStatus.ts): what the review
 * screen shows after persistMarkers / persistEvents settle. No network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getSessionSaveState,
  resetSessionSaveStates,
  trackSessionSave,
} from "../src/lib/sessionSaveStatus";

test("saving → saved when every step succeeds", async () => {
  resetSessionSaveStates();
  let finish!: (v: { ok: boolean }) => void;
  const markers = new Promise<{ ok: boolean }>((r) => (finish = r));
  const done = trackSessionSave("s1", [
    { label: "markers", result: markers },
    { label: "detected moments", result: Promise.resolve({ ok: true }) },
  ]);
  assert.deepEqual(getSessionSaveState("s1"), { status: "saving" });
  finish({ ok: true });
  assert.deepEqual(await done, { status: "saved" });
  assert.deepEqual(getSessionSaveState("s1"), { status: "saved" });
});

test("failed names each failing step with its reason, including a rejected promise", async () => {
  resetSessionSaveStates();
  const state = await trackSessionSave("s2", [
    { label: "markers", result: Promise.resolve({ ok: true }) },
    { label: "detected moments", result: Promise.resolve({ ok: false, error: "new row violates row-level security" }) },
    { label: "extra", result: Promise.reject(new Error("Failed to fetch")) },
  ]);
  assert.equal(state.status, "failed");
  if (state.status === "failed") {
    assert.equal(state.error, "detected moments: new row violates row-level security; extra: Failed to fetch");
  }
  assert.deepEqual(getSessionSaveState("s2"), state);
});

test("unknown or missing session ids have no state (no notice after a reload)", () => {
  resetSessionSaveStates();
  assert.equal(getSessionSaveState("never-tracked"), null);
  assert.equal(getSessionSaveState(null), null);
  assert.equal(getSessionSaveState(undefined), null);
});
