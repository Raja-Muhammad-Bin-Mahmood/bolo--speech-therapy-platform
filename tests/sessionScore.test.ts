/**
 * Scoring must not invent a result from silence or noise.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSessionScore, MIN_SCORABLE_WORDS } from "../src/hooks/useSessionAnalysis";

// 13 acoustic "blocks" and no words — what the Chrome test tone produced in
// the baseline run, which used to score 60 with "Clarity −20: 13 blocks".
const noiseBlocks = Array.from({ length: 13 }, (_, i) => ({
  type: "block",
  startTime: i * 0.5,
  endTime: i * 0.5 + 0.4,
  durationMs: 400,
})) as any[];

function words(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    word: `word${i}`,
    startTime: i * 0.4,
    endTime: i * 0.4 + 0.3,
    confidence: 0.9,
    tag: null,
  })) as any[];
}

test("no transcribed words → no score and no stutter penalties", () => {
  const s = computeSessionScore([], noiseBlocks, []);
  assert.equal(s.scorable, false);
  assert.equal(s.score, 0);
  assert.equal(s.clarityPenalty, 0);
  assert.equal(s.blocks, 0);
  assert.match(s.reasons[0]!, /Not enough speech/);
});

test(`fewer than ${MIN_SCORABLE_WORDS} words is still not scored`, () => {
  assert.equal(computeSessionScore(words(MIN_SCORABLE_WORDS - 1), [], []).scorable, false);
});

test("real speech is scored as before", () => {
  const s = computeSessionScore(words(40), [], []);
  assert.equal(s.scorable, true);
  assert.ok(s.score > 0);
  assert.equal(s.totalWords, 40);
});
