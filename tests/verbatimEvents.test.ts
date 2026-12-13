/**
 * Phase 3: stammer evidence from verbatim words, shared by the app
 * (Speechmatics part-words) and the verbatim bake-off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { verbatimEvents, type VWord } from "../src/lib/verbatimEvents";
import { momentsFromSession } from "../src/lib/sessionMoments";

const seq = (text: string, t0 = 1, step = 0.4): VWord[] => text.split(" ").map((w, i) => ({ text: w, start: t0 + i * step, end: t0 + i * step + 0.3 }));

test("part-word runs target the attempted word", () => {
  const e = verbatimEvents(seq("my per per per Paris"));
  assert.equal(e.length, 1);
  assert.equal(e[0].type, "sound_repetition");
  assert.equal(e[0].target?.text, "Paris");
});

test("hyphenated forms from verbatim services", () => {
  assert.equal(verbatimEvents(seq("the p-p-paris trip"))[0]?.target?.text, "p-p-paris");
  const cut = verbatimEvents(seq("my b- b- brother"));
  assert.equal(cut.length, 1);
  assert.equal(cut[0].target?.text, "brother");
});

test("whole-word repetition, restart and filler are kept apart", () => {
  assert.deepEqual(verbatimEvents(seq("we we we left")).map((e) => e.type), ["word_repetition"]);
  assert.deepEqual(verbatimEvents(seq("most of the most of the passengers")).map((e) => e.type), ["revision"]);
  assert.deepEqual(verbatimEvents(seq("so um I was")).map((e) => e.type), ["interjection"]);
});

test("fluent speech yields nothing (She said / the cat sat)", () => {
  assert.equal(verbatimEvents(seq("She said the cat sat on the mat")).length, 0);
});

test("Speechmatics part-words become a sound repetition moment on the word, even when Deepgram's copy is shown", () => {
  const tok = (word: string, s: number, e: number, source: string) => ({ word, startTimeMs: s, endTimeMs: e, source });
  const tokens = [
    tok("per", 840, 1240, "speechmatics"),
    tok("per", 1720, 2080, "speechmatics"),
    tok("per", 2680, 3120, "speechmatics"),
    tok("Paris", 3400, 3900, "speechmatics"),
    tok("Paris", 3420, 3880, "deepgram"),
  ];
  // the reconciler hides the Speechmatics "Paris" behind Deepgram's
  const m = momentsFromSession({ tokens, hiddenKeys: ["3400-3900"] });
  const rep = m.filter((x) => x.category === "sound_repetition");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].word, "Paris");
  assert.ok(rep[0].sources.some((s) => s.lane === "verbatim"));
});
