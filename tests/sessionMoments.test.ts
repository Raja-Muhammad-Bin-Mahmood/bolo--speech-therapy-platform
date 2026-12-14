/**
 * Phase 2: one moment = one event. Blocks between words are gaps, lanes
 * reporting the same moment merge, repetition runs are one moment, and ids
 * don't change as later words arrive (live view → review).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMoments, momentsFromSession, type MomentWord } from "../src/lib/sessionMoments";

const W = (text: string, start: number, end: number): MomentWord => ({ text, start, end });

test("a block in the silence before a word is a gap, not the word", () => {
  const words = [W("I", 1.0, 1.2), W("want", 2.4, 2.7)];
  const m = buildMoments(words, [{ lane: "dsp", type: "block", start: 1.4, end: 2.3 }]);
  assert.equal(m.length, 1);
  assert.equal(m[0].anchor, "gap");
  assert.equal(m[0].afterIndex, 0);
  assert.equal(m[0].id, "block:g1000");
});

test("a block mostly inside a word stays on that word", () => {
  const words = [W("I", 1.0, 1.2), W("want", 2.4, 3.4)];
  const m = buildMoments(words, [{ lane: "dsp", type: "block", start: 2.3, end: 3.0 }]);
  assert.equal(m[0].anchor, "word");
  assert.equal(m[0].word, "want");
});

test("lanes reporting the same moment merge into one, with every source kept", () => {
  const words = [W("so", 0.5, 0.7), W("um", 1.0, 1.3), W("yes", 1.6, 1.9)];
  const m = buildMoments(words, [
    { lane: "token", type: "filler", start: 1.0, end: 1.3, wordStartMs: 1000 },
    { lane: "tag", type: "filler", start: 1.0, end: 1.3, wordStartMs: 1000 },
    { lane: "dsp", type: "block", start: 1.32, end: 1.58 },
    { lane: "pause", type: "hesitation", start: 1.3, end: 1.6 },
  ]);
  const cats = m.map((x) => `${x.category}:${x.anchor}:${x.sources.length}`);
  assert.deepEqual(cats, ["interjection:word:2", "pause:gap:1", "block:gap:1"]);
});

test("a repetition run of the same word is one moment on its first word", () => {
  const words = [W("We", 16.75, 16.93), W("we", 17.25, 17.56), W("we", 18.04, 18.51), W("we", 19.12, 19.62), W("left", 21.02, 21.31)];
  const src = [1, 2, 3].map((i) => ({ lane: "token" as const, type: "word_repetition", start: words[i].start, end: words[i].end, wordStartMs: Math.round(words[i].start * 1000) }));
  const m = buildMoments(words, src);
  assert.equal(m.length, 1);
  assert.equal(m[0].id, "word_repetition:w17250");
  assert.equal(m[0].wordEnd, 19.62);
  assert.equal(m[0].sources.length, 3);
});

test("ids don't change when later words arrive", () => {
  const src = [{ lane: "dsp" as const, type: "block", start: 1.4, end: 2.3 }, { lane: "token" as const, type: "filler", start: 0.5, end: 0.7, wordStartMs: 500 }];
  const live = buildMoments([W("uh", 0.5, 0.7), W("I", 1.0, 1.2)], src).map((x) => x.id);
  const review = buildMoments([W("uh", 0.5, 0.7), W("I", 1.0, 1.2), W("want", 2.4, 2.7), W("tea", 2.8, 3.0)], src).map((x) => x.id);
  assert.deepEqual(live, review);
});

test("a tag on a Speechmatics word the transcript doesn't show is not a moment; block tags never are", () => {
  const tokens = [
    { word: "um", startTimeMs: 7220, endTimeMs: 7240, source: "deepgram", disfluency: { type: "filler" } },
    { word: "per", startTimeMs: 6500, endTimeMs: 6900, source: "speechmatics" },
  ];
  const m = momentsFromSession({
    tokens,
    wordTags: [["6520-6920", "filler"], ["6500-6900", "block"]],
  });
  assert.deepEqual(m.map((x) => `${x.id}`), ["interjection:w7220"]);
});

test("one filler heard by both providers on neighbouring words is one moment; the same provider twice is not", () => {
  const both = buildMoments(
    [{ text: "Um", start: 6.52, end: 6.92, provider: "speechmatics" }, { text: "um", start: 7.22, end: 7.24, provider: "deepgram" }],
    [
      { lane: "tag", type: "filler", start: 6.52, end: 6.92, wordStartMs: 6520 },
      { lane: "token", type: "filler", start: 7.22, end: 7.24, wordStartMs: 7220 },
    ]
  );
  assert.equal(both.length, 1);
  assert.equal(both[0].id, "interjection:w6520");
  const twice = buildMoments(
    [{ text: "um", start: 1.0, end: 1.2, provider: "deepgram" }, { text: "um", start: 1.6, end: 1.8, provider: "deepgram" }],
    [
      { lane: "token", type: "filler", start: 1.0, end: 1.2, wordStartMs: 1000 },
      { lane: "token", type: "filler", start: 1.6, end: 1.8, wordStartMs: 1600 },
    ]
  );
  assert.equal(twice.length, 2);
});

test("a gap moment between the two words doesn't split a filler echo or a repetition run", () => {
  const m = buildMoments(
    [{ text: "um", start: 17.16, end: 17.76, provider: "speechmatics" }, { text: "um", start: 18.26, end: 18.29, provider: "deepgram" }],
    [
      { lane: "tag", type: "filler", start: 17.16, end: 17.76, wordStartMs: 17160 },
      { lane: "dsp", type: "block", start: 17.8, end: 18.2 },
      { lane: "token", type: "filler", start: 18.26, end: 18.29, wordStartMs: 18260 },
    ]
  );
  assert.deepEqual(m.map((x) => x.id), ["interjection:w17160", "block:g17160"]);
});

test("after Stop the verbatim-pass words are the transcript and live lanes attach by time", async () => {
  const { momentsFromSession } = await import("../src/lib/sessionMoments");
  const tok = (word: string, s: number, e: number, source = "deepgram", type?: string) => ({ word, startTimeMs: s, endTimeMs: e, source, ...(type ? { disfluency: { type } } : {}) });
  // live: Deepgram heard "May" for "mat" and tagged nothing; a DSP block in a pause
  const tokens = [tok("the", 16100, 16400), tok("May", 22200, 22600), tok("um", 30000, 30300, "deepgram", "filler")];
  const verbatimPassWords = [
    { text: "the", start: 16.13, end: 16.4 },
    { text: "m-", start: 21.86, end: 22.0 },
    { text: "mat.", start: 22.25, end: 22.6 },
    { text: "um", start: 30.0, end: 30.3 },
    { text: "next", start: 33.0, end: 33.3 },
  ];
  const m = momentsFromSession({ tokens, verbatimPassWords, dspEvents: [{ type: "block", startTime: 31, endTime: 32.5 }] });
  const rep = m.find((x) => x.category === "sound_repetition");
  assert.equal(rep?.word, "mat.");
  assert.equal(rep?.certainty, "possible"); // the verbatim pass alone
  const filler = m.find((x) => x.category === "interjection");
  assert.equal(filler?.certainty, "likely"); // verbatim pass + Deepgram's tag agree
  assert.ok(filler?.sources.some((s) => s.lane === "token") && filler?.sources.some((s) => s.lane === "verbatimPass"));
  // a live block in a 2.7 s gap right after a filler isn't a block once the
  // pass's words are known (lib/passAcoustics: 3–8 s, mid-phrase)
  assert.equal(m.find((x) => x.category === "block"), undefined);
});

test("after Stop: live blocks join the stammer they sit in, or need a silent mid-phrase gap", async () => {
  const { momentsFromSession } = await import("../src/lib/sessionMoments");
  const words = [
    { text: "lives", start: 5.78, end: 6.0 },
    { text: "in", start: 6.04, end: 6.14 },
    { text: "P-P-P-P-Paris.", start: 6.3, end: 9.74 },
    { text: "The", start: 10.58, end: 10.7 },
    { text: "a", start: 12.0, end: 12.1 },
    { text: "coffee", start: 16.7, end: 17.1 },
  ];
  const dspEvents = [
    { type: "block", startTime: 7.91, endTime: 8.64 }, // inside the repetition
    { type: "block", startTime: 9.56, endTime: 10.57 }, // just after it
    { type: "block", startTime: 10.2, endTime: 10.5 }, // in the short gap after the sentence: no
    { type: "block", startTime: 13.0, endTime: 15.0 }, // in a 4.6 s silent gap: yes
  ];
  const passFindings = [{ type: "block" as const, start: 12.1, end: 16.7, afterIndex: 4, evidence: "4.6 s of silence" }];
  const m = momentsFromSession({ tokens: [], verbatimPassWords: words, dspEvents, passFindings });
  const rep = m.filter((x) => x.category === "sound_repetition");
  assert.equal(rep.length, 1);
  assert.ok(rep[0].sources.some((s) => s.lane === "dsp" && s.absorbed));
  assert.equal(rep[0].certainty, "possible"); // absorbed reports don't count as a second lane
  const blocks = m.filter((x) => x.category === "block");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].anchor, "gap");
  assert.equal(blocks[0].afterIndex, 4);
  assert.equal(blocks[0].certainty, "likely"); // silence at the word times + the live acoustic lane
});

test("after Stop: a held sound into a word is one prolongation; a live filler snaps to the pass's word", async () => {
  const { momentsFromSession } = await import("../src/lib/sessionMoments");
  const tok = (word: string, s: number, e: number, type?: string) => ({ word, startTimeMs: s, endTimeMs: e, source: "deepgram", ...(type ? { disfluency: { type } } : {}) });
  const words = [
    { text: "cold.", start: 6.2, end: 6.6 },
    { text: "Mm-mm,", start: 6.72, end: 9.66 },
    { text: "my", start: 10.2, end: 10.56 },
    { text: "um,", start: 12.0, end: 12.4 },
    { text: "friend", start: 14.0, end: 14.3 },
  ];
  const passFindings = [
    { type: "prolongation" as const, start: 9.66, end: 10.56, wordIndex: 2, evidence: "0.5 s into my" },
    { type: "prolongation" as const, start: 6.72, end: 9.66, wordIndex: 1, replacesRepetition: true, evidence: "held" },
  ];
  const m = momentsFromSession({ tokens: [tok("um", 12900, 12950, "filler")], verbatimPassWords: words, passFindings });
  assert.equal(m.filter((x) => x.category === "sound_repetition").length, 0);
  const pro = m.filter((x) => x.category === "prolongation");
  assert.equal(pro.length, 1);
  assert.equal(pro[0].word, "Mm-mm,");
  const filler = m.filter((x) => x.category === "interjection");
  assert.equal(filler.length, 1);
  assert.equal(filler[0].word, "um,");
  assert.equal(filler[0].certainty, "likely");
});

test("a cut-off attempt inside a word-repetition run is part of the run", async () => {
  const { momentsFromSession } = await import("../src/lib/sessionMoments");
  const verbatimPassWords = [
    { text: "want", start: 6.16, end: 6.4 },
    { text: "to,", start: 6.5, end: 6.66 },
    { text: "to", start: 7.7, end: 7.86 },
    { text: "g--", start: 8.04, end: 8.1 },
    { text: "to", start: 8.34, end: 8.44 },
    { text: "go", start: 8.5, end: 8.68 },
    { text: "home.", start: 8.76, end: 9.1 },
  ];
  const m = momentsFromSession({ tokens: [], verbatimPassWords });
  assert.equal(m.filter((x) => x.category === "sound_repetition" || x.category === "fragment").length, 0);
  assert.ok(m.some((x) => x.category === "word_repetition" && x.sources.some((s) => s.start >= 8.0 && s.end <= 8.2)));
});
