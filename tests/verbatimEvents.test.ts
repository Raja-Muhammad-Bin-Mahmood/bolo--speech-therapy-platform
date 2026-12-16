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

test("stretched sounds are prolongations, not repetitions", () => {
  const one = verbatimEvents(seq("Sssssssunday was cold"));
  assert.deepEqual(one.map((e) => e.type), ["prolongation"]);
  const hy = verbatimEvents(seq("we had fff-fish"));
  assert.deepEqual(hy.map((e) => e.type), ["prolongation"]);
  const run = verbatimEvents(seq("Sss, Sss, Sunday was"));
  assert.equal(run.length, 1);
  assert.equal(run[0].type, "prolongation");
  assert.equal(run[0].target?.text, "Sunday");
  // ordinary double letters are not stretched
  assert.equal(verbatimEvents(seq("the coffee was good")).length, 0);
});

test("cut-off attempts reach a word after a long block", () => {
  const ws: VWord[] = [
    { text: "My", start: 2.58, end: 2.8 },
    { text: "b-", start: 3.03, end: 3.2 },
    { text: "b-", start: 3.7, end: 3.9 },
    { text: "brother", start: 5.22, end: 5.6 },
  ];
  const e = verbatimEvents(ws);
  assert.equal(e.length, 1);
  assert.equal(e[0].target?.text, "brother");
});

test("a word cut off and replaced is a restart, a cut-off sound is not", () => {
  assert.deepEqual(verbatimEvents(seq("meet on Tues-- on Wednesday")).map((e) => e.type), ["revision"]);
  assert.deepEqual(verbatimEvents(seq("I went to the-- actually we drove")).map((e) => e.type), ["revision"]);
  assert.deepEqual(verbatimEvents(seq("to g-- to go home")).map((e) => e.type), ["sound_repetition"]);
});

test("a restart sits where the abandoned phrase began (T8)", () => {
  // back to the word the speaker repeats
  const a = verbatimEvents(seq("Let's meet on Tues-- on Wednesday"));
  assert.equal(a[0].target?.text, "on");
  assert.equal(a[0].start, 1.8);
  // else the start of the clause, stepping over an earlier try ("I wa- I went")
  assert.equal(verbatimEvents(seq("instead. I went to the-- actually we drove")).find((e) => e.type === "revision")?.target?.text, "I");
  const b = verbatimEvents(seq("instead. I wa- I went to the-- actually")).filter((e) => e.type === "revision");
  assert.equal(b[0].start, 1.4); // the first "I"
});

test("the same cut-off after a long held silence is one stammer (B3b 'my f- f- … f- f- cousins')", () => {
  // ElevenLabs gives the fragments no length; a 4 s block sits between the pairs
  const w: VWord[] = [
    { text: "my", start: 7.7, end: 7.94 },
    { text: "f-", start: 7.94, end: 7.94 },
    { text: "f-", start: 7.94, end: 7.94 },
    { text: "f-", start: 11.98, end: 11.98 },
    { text: "f-", start: 11.98, end: 11.98 },
    { text: "cousins.", start: 12.88, end: 13.44 },
  ];
  const e = verbatimEvents(w).filter((x) => x.type === "sound_repetition");
  assert.equal(e.length, 1);
  assert.equal(e[0].start, 7.94);
  assert.equal(e[0].end, 11.98);
});
