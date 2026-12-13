/**
 * Phase 2: the two Deepgram sequence rules that produced most false alarms on
 * the user's recordings are off by default.
 *  - Rule E (revision): any interim word within 350 ms with different text,
 *    which includes the neighbouring words of fluent speech.
 *  - Rule F (gap block): isSpeaking() sampled when the final arrives.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DeepgramDisfluencyDetector, type DeepgramWordToken } from "../src/lib/deepgramDisfluency";

function tok(word: string, startMs: number, endMs: number): DeepgramWordToken {
  return { word, normalizedWord: word.toLowerCase(), rawWord: word, startTimeMs: startMs, endTimeMs: endMs, confidence: 0.99, source: "deepgram", isFinal: true };
}

/** "the train left the station" — fluent, ~250 ms per word, interims match the finals. */
const FLUENT = [tok("The", 0, 240), tok("train", 250, 600), tok("left", 610, 860), tok("the", 870, 950), tok("station", 960, 1500)];

test("fluent words are not revisions, even with interim hypotheses around them (rule E off)", () => {
  const det = new DeepgramDisfluencyDetector({ isSpeaking: () => true });
  det.setInterim(FLUENT.map((t) => ({ norm: t.normalizedWord, startMs: t.startTimeMs })));
  for (const t of FLUENT) assert.equal(det.processToken(t).disfluency, null, t.word);
});

test("an ordinary pause is not a block, even if the user is speaking when the final arrives (rule F off)", () => {
  const det = new DeepgramDisfluencyDetector({ isSpeaking: () => true });
  det.processToken(tok("station", 0, 500));
  const after = det.processToken(tok("Most", 1400, 1700)); // 900 ms sentence pause
  assert.equal(after.disfluency, null);
});

test("the rules can still be switched on explicitly for experiments", () => {
  const det = new DeepgramDisfluencyDetector({ isSpeaking: () => true, revisionRule: true, gapBlockRule: true });
  det.setInterim([{ norm: "train", startMs: 0 }]);
  assert.equal(det.processToken(tok("The", 0, 240)).disfluency?.type, "revision");
  const gap = det.processToken(tok("left", 1200, 1400));
  assert.equal(gap.disfluency?.type, "block");
});

test("real repetitions and fillers are still tagged", () => {
  const det = new DeepgramDisfluencyDetector();
  det.processToken(tok("we", 0, 200));
  assert.equal(det.processToken(tok("we", 300, 500)).disfluency?.type, "word_repetition");
  assert.equal(det.processToken(tok("um", 700, 900)).disfluency?.type, "filler");
});
