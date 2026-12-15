import { test } from "node:test";
import assert from "node:assert/strict";
import { alignScript, intendedWord } from "../src/lib/scriptAlign";

const RAIN = "The rain came down in sheets, beating a steady rhythm on the roof.".split(/\s+/);
/** words at 0.4 s steps from t0, in the order given */
function say(text: string, t0 = 0.3, step = 0.4) {
  return text.split(/\s+/).map((w, i) => ({ text: w, start: t0 + i * step, end: t0 + i * step + 0.3 }));
}
const states = (a: ReturnType<typeof alignScript>) => a.script.map((s) => s.state);

test('"rain" bug: the first word heard only by the other provider, arriving last, is still read', () => {
  // Deepgram missed "The rain" (its stream started late); Speechmatics heard
  // them, and the merge appended its words AFTER all of Deepgram's.
  const dg = say("came down in sheets, beating a steady", 1.1);
  const sm = say("The rain", 0.3);
  const a = alignScript(RAIN, [...dg, ...sm]);
  assert.equal(a.script[0].state, "read");
  assert.equal(a.script[1].state, "read");
  assert.equal(a.deviations.skipped + a.deviations.uncertain, 0);
});

test("a miss is uncertain while live; after Stop it is skipped once three later words are read", () => {
  const live = alignScript(RAIN, say("The came down in sheets", 0.3));
  assert.equal(live.script[1].state, "uncertain");
  const early = alignScript(RAIN, say("The came down", 0.3), { final: true });
  assert.equal(early.script[1].state, "uncertain");
  const later = alignScript(RAIN, say("The came down in sheets", 0.3), { final: true });
  assert.equal(later.script[1].state, "skipped");
  // words after the reader's position are unread, never skipped
  assert.equal(later.script[RAIN.length - 1].state, "unread");
});

test("deliberate sound repetitions read their word with a stammer on it", () => {
  const a = alignScript(RAIN, say("The r-r-r-rain came d-d-down in sheets,"));
  assert.deepEqual(states(a).slice(0, 6), ["read", "read", "read", "read", "read", "read"]);
  assert.deepEqual(a.script[1].stammers, ["sound_repetition"]);
  assert.deepEqual(a.script[3].stammers, ["sound_repetition"]);
  assert.equal(a.deviations.substituted + a.deviations.inserted, 0);
  // a part-word on its own leads into the next word: "r- rain"
  const b = alignScript(RAIN, say("The r- r- rain came"));
  assert.equal(b.script[1].state, "read");
  assert.ok(b.script[1].stammers.includes("sound_repetition"));
  assert.equal(intendedWord("P-P-P-Paris.").word, "Paris.");
});

test("a restart after a hesitation is a restart on the word it restarts from, not a misreading", () => {
  const a = alignScript(RAIN, say("The rain came um the rain came down in sheets,"));
  assert.deepEqual(states(a).slice(0, 6), ["read", "read", "read", "read", "read", "read"]);
  assert.equal(a.deviations.inserted + a.deviations.substituted + a.deviations.skipped, 0);
  assert.equal(a.stutterLike.fillers, 1);
  assert.ok(a.stutterLike.restarts + a.stutterLike.repetitions >= 2);
});

test("a repeated passage word lands on the right occurrence", () => {
  // "the" is script word 0 and script word 11 ("on the roof")
  const a = alignScript(RAIN, say("The rain came down in sheets, beating a steady rhythm on the the roof."));
  assert.equal(a.script[11].state, "read");
  assert.ok(a.script[11].stammers.includes("word_repetition"));
  assert.deepEqual(a.script[0].stammers, []);
  assert.equal(a.script[12].state, "read");
});

test("reading deviations are counted apart from stutters: a substitution and an insertion", () => {
  const a = alignScript(RAIN, say("The rain fell down in big sheets,"));
  assert.equal(a.script[2].state, "substituted");
  assert.equal(a.deviations.substituted, 1);
  assert.equal(a.deviations.inserted, 1); // "big"
  assert.equal(a.stutterLike.repetitions + a.stutterLike.restarts + a.stutterLike.fragments, 0);
});

test("the review's moments land on the right script word (word, repetition, gap)", async () => {
  const { momentsOnScript } = await import("../src/lib/scriptAlign");
  const words = say("The rain came um the rain came down in sheets,"); // 0.3, 0.7, … step 0.4
  const a = alignScript(RAIN, words, { final: true });
  const at = (i: number) => ({ anchor: "word" as const, start: words[i].start, end: words[i].end, wordStart: words[i].start, wordEnd: words[i].end });
  const filler = at(3); // "um"
  const restart = at(4); // the second "the"
  const onDown = at(7);
  const gap = { anchor: "gap" as const, start: words[8].end + 0.02, end: words[9].start - 0.02 }; // before "sheets,"
  const r = momentsOnScript(a, [filler, restart, onDown, gap]);
  assert.deepEqual(r.offScript, [filler]);
  // "The rain came um the rain came": the restart sits on "came", the word
  // the reader went back for
  assert.deepEqual(r.onWord[2], [restart]);
  assert.deepEqual(r.onWord[3], [onDown]);
  assert.deepEqual(r.onWord[5], [gap]);
});

test("the same word transcribed twice (overlapping in time) is one word, not a repetition", () => {
  const words = say("The rain came down");
  const a = alignScript(RAIN, [...words, ...words.map((w) => ({ ...w, start: w.start + 0.02, end: w.end - 0.01 }))]);
  assert.equal(a.stutterLike.repetitions, 0);
  assert.ok(a.script.slice(0, 4).every((s) => s.state === "read" && s.stammers.length === 0));
});

test("the reader's place moves on when the reading starts with misheard words (the cursor stuck on 'My')", () => {
  const T5 = "My brother lives in Paris. The cat sat on the mat.".split(/\s+/);
  // what Speechmatics finalised for "My b-b-b-brother lives in P-P-Paris. The"
  const a = alignScript(T5, say("But per per per Paris The"));
  assert.equal(T5[a.frontier], "cat");
  assert.equal(a.script[4].state, "read"); // Paris
  // a late start: the first words weren't heard at all
  assert.equal(T5[alignScript(T5, say("per Paris The cat")).frontier], "sat");
  // one stray word after the last read word does not move the place on
  assert.equal(T5[alignScript(T5, say("My brother lives banana")).frontier], "in");
});
