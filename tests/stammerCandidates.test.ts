/**
 * Phase 3, priority 0: the candidate scanner that pre-marks possible
 * stammers for the user to confirm. Candidates are not labels.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { findCandidates, mergeCandidates, type CandWord } from "../src/lib/debug/stammerCandidates";
import { confirmedEvents, eventOrigin, type LabelEvent } from "../src/lib/debug/recordingModel";

const SR = 16000;
const W = (text: string, start: number, end: number, provider = "speechmatics"): CandWord => ({ text, start, end, provider });

/** quiet room noise with tones (a voice-like harmonic sound) where asked */
function audio(sec: number, tones: [number, number][]): Float32Array {
  const x = new Float32Array(Math.round(sec * SR));
  let seed = 1;
  for (let i = 0; i < x.length; i++) {
    seed = (seed * 16807) % 2147483647;
    x[i] = ((seed / 2147483647) * 2 - 1) * 0.001;
  }
  for (const [a, b] of tones)
    for (let i = Math.round(a * SR); i < Math.round(b * SR); i++)
      x[i] += 0.2 * Math.sin((2 * Math.PI * 140 * i) / SR) + 0.1 * Math.sin((2 * Math.PI * 280 * i) / SR) + 0.05 * Math.sin((2 * Math.PI * 700 * i) / SR);
  return x;
}

test("“per per per Paris” is one sound repetition on Paris", () => {
  const words = [W("per", 1.0, 1.2), W("per", 1.4, 1.6), W("per", 1.8, 2.0), W("Paris", 2.3, 2.8)];
  const c = findCandidates({ samples: audio(4, [[1.0, 1.2], [1.4, 1.6], [1.8, 2.0], [2.3, 2.8]]), sr: SR, words, heard: [[0, 4]] });
  const rep = c.filter((x) => x.type === "sound_repetition");
  assert.equal(rep.length, 1);
  assert.equal(rep[0].wordAt, 2.3);
  assert.match(rep[0].why.join(" "), /per per per”? before “Paris|per per per Paris/);
});

test("ordinary words that share a first sound are not part-words (“She said”)", () => {
  const words = [W("She", 1.0, 1.25), W("said", 1.3, 1.6)];
  const c = findCandidates({ samples: audio(3, [[1.0, 1.25], [1.3, 1.6]]), sr: SR, words, heard: [[0, 3]] });
  assert.equal(c.filter((x) => x.why.some((w) => /part of the word/.test(w))).length, 0);
});

test("a sound held for 0.8 s with no word is a prolongation candidate", () => {
  const c = findCandidates({ samples: audio(3, [[1.0, 1.8]]), sr: SR, words: [], heard: [[0, 3]] });
  assert.ok(c.some((x) => x.type === "prolongation" && x.start < 1.2 && x.end > 1.6));
});

test("silence and room noise produce no candidates", () => {
  assert.equal(findCandidates({ samples: audio(3, []), sr: SR, words: [], heard: [[0, 3]] }).length, 0);
});

test("two signals on the same word merge into one candidate", () => {
  const m = mergeCandidates([
    { start: 1, end: 5, type: "sound_repetition", score: 0.7, why: ["a"], wordAt: 4.8, unheard: false },
    { start: 4.5, end: 5, type: "prolongation", score: 0.4, why: ["b"], wordAt: 4.8, unheard: false },
  ]);
  assert.equal(m.length, 1);
  assert.equal(m[0].type, "sound_repetition");
  assert.deepEqual(m[0].why, ["a", "b"]);
});

test("candidates and rejected spots are not ground truth; script events keep their origin", () => {
  const ev = (id: string, status?: LabelEvent["status"]): LabelEvent => ({ id, type: "block", start: 0, end: 1, word: null, certain: true, ...(status ? { status } : {}) });
  const events = [ev("T5-e0"), ev("cand-1", "candidate"), ev("cand-2", "rejected"), ev("abc1234")];
  assert.deepEqual(confirmedEvents({ events }).map((e) => e.id), ["T5-e0", "abc1234"]);
  assert.equal(eventOrigin(events[0]), "script");
  assert.equal(eventOrigin(events[3]), "natural");
});
