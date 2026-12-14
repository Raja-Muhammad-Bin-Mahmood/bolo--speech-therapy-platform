/**
 * BOLO — ground-truth detection test scripts (T1–T10), structured.
 * Source: C:\Users\ahmad\Documents\bolo-test-scripts.md (the user's scripts).
 *
 * `words` is what is said, in order, as plain lexical words (fillers and
 * repeated words included; stutter spellings collapsed: "b-b-brother" →
 * "brother"). `events` index into `words`:
 *   on        the event belongs to words[from..to]
 *   gapBefore the event sits in the gap before words[from]
 * `pausesBefore`: relaxed pauses (never blocks) before these word indices.
 */
import type { LabelType } from "./recordingModel";

export interface ScriptEvent {
  type: LabelType;
  from: number;
  to?: number;
  where: "on" | "gapBefore";
}

export interface TestScript {
  id: string;
  title: string;
  say: string;
  expect: string;
  words: string[];
  events: ScriptEvent[];
  pausesBefore: number[];
}

const w = (s: string) => s.split(/\s+/).filter(Boolean);

export const TEST_SCRIPTS: TestScript[] = [
  {
    id: "T1",
    title: "Fluent control",
    say: "The train left the station a little after nine. Most of the passengers were reading or looking out of the window. By noon the fields had turned into hills, and the air in the carriage felt cooler.",
    expect: "0 stutter events, 0 blocks, 0 fillers.",
    words: w("the train left the station a little after nine most of the passengers were reading or looking out of the window by noon the fields had turned into hills and the air in the carriage felt cooler"),
    events: [],
    pausesBefore: [],
  },
  {
    id: "T2",
    title: "Thinking pauses only",
    say: "I think the best place to live is [pause 2s] probably somewhere near the sea. [pause 3s] Mostly because of the weather, and [pause 2s] the food.",
    expect: "0 stutter events, 0 blocks. Pauses may be shown as pauses only, never as blocks.",
    words: w("i think the best place to live is probably somewhere near the sea mostly because of the weather and the food"),
    events: [],
    pausesBefore: [8, 13, 19],
  },
  {
    id: "T3",
    title: "Fillers only",
    say: "So, [um] I was going to, [uh] call you yesterday, but [um] I completely forgot.",
    expect: "3 fillers (um, uh, um), 0 stutters, 0 blocks.",
    words: w("so um i was going to uh call you yesterday but um i completely forgot"),
    events: [
      { type: "interjection", from: 1, where: "on" },
      { type: "interjection", from: 6, where: "on" },
      { type: "interjection", from: 11, where: "on" },
    ],
    pausesBefore: [],
  },
  {
    id: "T4",
    title: "Whole-word repetitions",
    say: "I want to, to go home. She said that that was fine. We, we, we left early.",
    expect: '3 word repetitions, on "to", "that", "we". Nothing else.',
    words: w("i want to to go home she said that that was fine we we we left early"),
    events: [
      { type: "word_repetition", from: 2, to: 3, where: "on" },
      { type: "word_repetition", from: 8, to: 9, where: "on" },
      { type: "word_repetition", from: 12, to: 14, where: "on" },
    ],
    pausesBefore: [],
  },
  {
    id: "T5",
    title: "Sound repetitions",
    say: "My b-b-brother lives in P-P-Paris. The c-c-cat sat on the m-m-mat.",
    expect: '4 sound repetitions, on "brother", "Paris", "cat", "mat".',
    words: w("my brother lives in paris the cat sat on the mat"),
    events: [
      { type: "sound_repetition", from: 1, where: "on" },
      { type: "sound_repetition", from: 4, where: "on" },
      { type: "sound_repetition", from: 6, where: "on" },
      { type: "sound_repetition", from: 10, where: "on" },
    ],
    pausesBefore: [],
  },
  {
    id: "T6",
    title: "Prolongations",
    say: "Sssssunday was cold. Mmmmmy friend came over, and we had fffffish for dinner.",
    expect: '3 prolongations, on "Sunday", "My", "fish".',
    words: w("sunday was cold my friend came over and we had fish for dinner"),
    events: [
      { type: "prolongation", from: 0, where: "on" },
      { type: "prolongation", from: 3, where: "on" },
      { type: "prolongation", from: 10, where: "on" },
    ],
    pausesBefore: [],
  },
  {
    id: "T7",
    title: "Blocks",
    say: "I would like a [block] coffee, please. Could you [block] tell me the way to the [block] station?",
    expect: '3 blocks, each placed in the gap before "coffee", "tell", "station". Not on the word before.',
    words: w("i would like a coffee please could you tell me the way to the station"),
    events: [
      { type: "block", from: 4, where: "gapBefore" },
      { type: "block", from: 8, where: "gapBefore" },
      { type: "block", from: 14, where: "gapBefore" },
    ],
    pausesBefore: [],
  },
  {
    id: "T8",
    title: "Revisions and restarts",
    say: "Let's meet on Tues— on Wednesday instead. I went to the — actually, we drove to the market.",
    expect: "2 revisions/restarts. 0 blocks.",
    words: w("let's meet on tues on wednesday instead i went to the actually we drove to the market"),
    events: [
      { type: "revision", from: 2, to: 3, where: "on" },
      { type: "revision", from: 7, to: 11, where: "on" },
    ],
    pausesBefore: [],
  },
  {
    id: "T9",
    title: "Mixed",
    say: "[um] My name is [block] Sam, and I w-w-work at a b-bakery. It's, it's [pause 2s] a sssssmall place, but [uh] I really like it.",
    expect:
      '2 fillers (um, uh); 1 block before "Sam"; sound repetitions on "work" and "bakery"; 1 word repetition on "it\'s"; 1 prolongation on "small"; the 2 s pause is NOT a block.',
    words: w("um my name is sam and i work at a bakery it's it's a small place but uh i really like it"),
    events: [
      { type: "interjection", from: 0, where: "on" },
      { type: "block", from: 4, where: "gapBefore" },
      { type: "sound_repetition", from: 7, where: "on" },
      { type: "sound_repetition", from: 10, where: "on" },
      { type: "word_repetition", from: 11, to: 12, where: "on" },
      { type: "prolongation", from: 14, where: "on" },
      { type: "interjection", from: 17, where: "on" },
    ],
    pausesBefore: [13],
  },
  {
    id: "T10",
    title: "Noise control",
    say: "Stay silent for 15 seconds. Breathe normally, type a little on the keyboard, maybe move your chair.",
    expect: "0 events of any kind, no words.",
    words: [],
    events: [],
    pausesBefore: [],
  },
];

export function testScript(id: string): TestScript | null {
  return TEST_SCRIPTS.find((s) => s.id.toLowerCase() === id.toLowerCase()) ?? null;
}

/**
 * The script as a reader would see it in Script Mode: the test's text
 * without its cues ([pause], [block], [um]) and without the scripted
 * stammers ("b-b-brother" → "brother", "Sssunday" → "Sunday", "to, to" →
 * "to"). `wordMap[i]` is the clean word that test word `i` belongs to (a
 * dropped "um" maps to null), so the answer key's word indices carry over.
 */
export function cleanScript(t: TestScript): { text: string; words: string[]; wordMap: (number | null)[] } {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9']/g, "");
  const shown = t.say
    .replace(/\[(pause[^\]]*|block|um|uh|er)\]\s*/gi, "")
    .replace(/\b(?:[A-Za-z]+-)+([A-Za-z])/g, "$1")
    .replace(/\b([a-z])\1{2,}/gi, "$1")
    .split(/\s+/)
    .filter(Boolean);
  // collapse a repeated word into one (first one's case, last one's punctuation)
  const kept: string[] = [];
  for (const w of shown) {
    const prev = kept[kept.length - 1];
    if (prev && norm(prev) === norm(w)) kept[kept.length - 1] = prev.replace(/[^A-Za-z0-9']+$/, "") + (w.match(/[^A-Za-z0-9']+$/)?.[0] ?? "");
    else kept.push(w);
  }
  // test words → clean words, in order
  const keptNorm = kept.map(norm);
  const wordMap: (number | null)[] = [];
  let k = -1;
  for (const w of t.words) {
    const n = norm(w);
    if (k >= 0 && keptNorm[k] === n) wordMap.push(k);
    else if (keptNorm[k + 1] === n) wordMap.push(++k);
    else wordMap.push(null);
  }
  return { text: kept.join(" "), words: keptNorm, wordMap };
}
