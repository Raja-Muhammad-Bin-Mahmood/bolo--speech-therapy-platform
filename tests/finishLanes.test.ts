/**
 * Phase 2: Stop waits for every lane's last finals; the live status line
 * says in words when the connection is slow, reconnecting or lost.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { transcriptionStatusText, waitForFinals } from "../src/lib/finishLanes";

test("waitForFinals waits for every lane, and a failing lane doesn't block the others", async () => {
  const done: string[] = [];
  const lane = (name: string, ms: number, fail = false) => ({
    finish: () =>
      new Promise<void>((resolve, reject) =>
        setTimeout(() => {
          done.push(name);
          fail ? reject(new Error(name)) : resolve();
        }, ms)
      ),
  });
  await waitForFinals([lane("sm", 30), lane("dg", 10, true)]);
  assert.deepEqual(done.sort(), ["dg", "sm"]);
});

test("status text names the state in words", () => {
  const live = { state: "live" as const, lagSec: 0.2, reconnects: 0 };
  const opts = { finishing: false, micReady: true };
  assert.match(transcriptionStatusText([live, live], opts), /Transcribing/);
  assert.match(transcriptionStatusText([live, { state: "slow", lagSec: 3.4, reconnects: 0 }], opts), /slow.*about 3 s behind/);
  assert.match(transcriptionStatusText([live, { state: "reconnecting", lagSec: 0, reconnects: 1 }], opts), /reconnecting.*kept/);
  assert.match(transcriptionStatusText([{ state: "connecting", lagSec: 0, reconnects: 0 }], opts), /start speaking; nothing is lost/);
  assert.match(transcriptionStatusText([live], { finishing: true, micReady: true }), /waiting for your last words/);
  // One lane lost while the other is live: transcription still works.
  assert.match(transcriptionStatusText([live, { state: "lost", lagSec: 0, reconnects: 4 }], opts), /Transcribing/);
  assert.match(transcriptionStatusText([{ state: "lost", lagSec: 0, reconnects: 4 }], opts), /connection lost/);
});
