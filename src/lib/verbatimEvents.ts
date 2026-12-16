/**
 * BOLO — stammer evidence from a VERBATIM word list (one provider's final
 * words, in time order). Pure and shared by:
 *   - the app: Speechmatics part-words ("per per per Paris") become a
 *     `verbatim` lane in sessionMoments instead of being ignored;
 *   - the labelling scanner (stammerCandidates.ts);
 *   - the verbatim bake-off scoring (AssemblyAI / ElevenLabs / Gemini).
 *
 * What it reads:
 *   sound_repetition  a run of fragments before a word: "per per per Paris",
 *                     "P P passengers", "Ka ka car"; one token that is a
 *                     prefix of the next ("p passengers"); hyphenated forms
 *                     verbatim services write ("p-p-paris", "b- brother").
 *   word_repetition   the same whole word in a row ("it's it's", "we we we").
 *   revision          the same 2–4 words again within a few seconds
 *                     ("Most of the … Most of the"), or a word cut off and
 *                     replaced ("Tues— on Wednesday", "the— actually").
 *   prolongation      a stretched sound written out: "Sssssunday", "fff-fish",
 *                     "Sss, Sss, Sunday" (a letter three or more times).
 *   interjection      a filler word (um, uh, er…).
 * A sound repetition targets the word being attempted (`target`) when the
 * transcript has it; otherwise it sits on the fragments.
 */

export interface VWord {
  text: string;
  start: number;
  end: number;
}

export type VerbatimType = "sound_repetition" | "word_repetition" | "revision" | "prolongation" | "interjection";

export interface VerbatimEvent {
  type: VerbatimType;
  /** whole span: first fragment/repeat → end of the target (or the run) */
  start: number;
  end: number;
  /** the word being attempted (sound repetition) or repeated, if present */
  target: VWord | null;
  /** the words that make up the evidence, as heard */
  heard: string;
  /** "part-word" = a fragment really was transcribed; others are word-level */
  kind: "part-word" | "hyphenated" | "repeat" | "restart" | "filler" | "stretched";
}

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z']/g, "");
const FILLERS = new Set(["um", "uh", "er", "erm", "ah", "hmm", "mm", "uhm", "umm", "uhh"]);
export const isFiller = (s: string) => FILLERS.has(norm(s));

/** crude first sound: "car" and "ka" both start with k */
export const firstSound = (s: string) => {
  const w = norm(s);
  if (/^c[aou]/.test(w) || w.startsWith("k") || w.startsWith("q")) return "k";
  if (w.startsWith("ph")) return "f";
  if (/^c[eiy]/.test(w)) return "s";
  return w[0] ?? "";
};

export const COMMON_WORDS = new Set(
  ("a an the i to of in on at it is be we he me my so do go no up us as or by if oh um uh er ah hm mm and but for you was are " +
    "she her his its him has had not can did get got see say way who why how all one two new now out our day too any may yes let put use " +
    "it's i'm that this they them then than there their what when with will would just like okay well very").split(" ")
);
const SHORT_REAL = /^(car|cat|sat|sun|mat|man|dog|big|red|bad|end|old|eat|run|try|ask|own)$/;
/** a piece of a word rather than a word: "p", "ka", "per", "puh" */
export const isFragment = (a: string) => a.length <= 3 && !COMMON_WORDS.has(a) && !SHORT_REAL.test(a);

/** a letter written three or more times in a row: "sss", "sssunday", "mmmy" */
export const isStretched = (s: string) => /([a-z])\1\1/.test(norm(s));
/** "sss", "fff": nothing but one stretched letter */
const stretchOnly = (s: string) => /^([a-z])\1{2,}$/.test(norm(s));

const startsLike = (frag: string, word: string) => {
  const f = norm(frag);
  const w = norm(word);
  return w.length > f.length && (w.startsWith(f) || (f.length <= 2 && firstSound(f) === firstSound(w)));
};

/** Rule switches for the tuning script (scripts/tunePass.mjs); the app never changes them. */
export const verbatimTuning = {
  /** a cut-off word that is abandoned marks a restart from where its phrase began */
  restartFromPhraseStart: true,
  /** the same cut-off fragment again within this many seconds continues
   *  the run (3: as any cut-off) */
  sameCutOffJoinSec: 6,
};
const PHRASE_END = /[.?!;:…]["')\]]*$/;

export function verbatimEvents(wordsIn: readonly VWord[]): VerbatimEvent[] {
  const ws = [...wordsIn].filter((w) => norm(w.text) || /-/.test(w.text)).sort((a, b) => a.start - b.start);
  const out: VerbatimEvent[] = [];
  for (let i = 0; i < ws.length; i++) {
    const raw = ws[i].text.trim();
    const a = norm(raw);
    if (FILLERS.has(a)) {
      out.push({ type: "interjection", start: ws[i].start, end: ws[i].end, target: ws[i], heard: raw, kind: "filler" });
      continue;
    }
    // hyphenated in one token: "p-p-paris", "st-st-start" ("fff-fish" is stretched)
    const parts = raw.toLowerCase().split("-").map(norm).filter(Boolean);
    if (parts.length >= 2 && parts.slice(0, -1).every((p) => startsLike(p, parts.at(-1)!) || p === parts.at(-1))) {
      const stretched = parts.slice(0, -1).some(stretchOnly);
      out.push({ type: stretched ? "prolongation" : "sound_repetition", start: ws[i].start, end: ws[i].end, target: ws[i], heard: raw, kind: stretched ? "stretched" : "hyphenated" });
      continue;
    }
    // a stretched sound: "Sssssunday" in one token, or "Sss, Sss, Sunday"
    if (isStretched(raw) && !FILLERS.has(a)) {
      if (!stretchOnly(raw)) {
        out.push({ type: "prolongation", start: ws[i].start, end: ws[i].end, target: ws[i], heard: raw, kind: "stretched" });
        continue;
      }
      let j = i;
      while (j + 1 < ws.length && stretchOnly(ws[j + 1].text) && ws[j + 1].start - ws[j].end < 3) j++;
      const next = ws[j + 1];
      const target = next && next.start - ws[j].end < 3 && firstSound(a) === firstSound(next.text) && !stretchOnly(next.text) ? next : null;
      out.push({
        type: "prolongation",
        start: ws[i].start,
        end: target ? target.end : ws[j].end,
        target,
        heard: ws.slice(i, target ? j + 2 : j + 1).map((w) => w.text).join(" "),
        kind: "stretched",
      });
      i = target ? j + 1 : j;
      continue;
    }
    // a cut-off token ("b-", "pa—") followed by the word it starts
    if (/[-—]$/.test(raw) && a) {
      let j = i;
      // the same cut-off again joins the run even after a long held silence
      // ("f- f- … 4 s … f- f-": one stammer, not two empty markers)
      while (
        j + 1 < ws.length &&
        /[-—]$/.test(ws[j + 1].text.trim()) &&
        ws[j + 1].start - ws[j].end < (norm(ws[j + 1].text) === a ? verbatimTuning.sameCutOffJoinSec : 3)
      )
        j++;
      const next = ws[j + 1];
      const target = next && next.start - ws[j].end < 3 && startsLike(a, next.text) ? next : null;
      // abandoned and replaced ("Tues— on Wednesday", "the— actually"): a restart
      const abandoned = !target && j === i && (a.length >= 3 || COMMON_WORDS.has(a));
      // A restart sits where the abandoned phrase began: the word the
      // speaker goes back to ("on Tues— on Wednesday" → "on"), else the
      // start of the clause ("I went to the— actually" → "I").
      let from = i;
      if (abandoned && verbatimTuning.restartFromPhraseStart) {
        const after = ws[i + 1];
        let back = -1;
        if (after)
          for (let k = i - 1; k >= Math.max(0, i - 4) && ws[i].start - ws[k].end < 6; k--) {
            if (PHRASE_END.test(ws[k].text.trim())) break;
            if (norm(ws[k].text) === norm(after.text)) {
              back = k;
              break;
            }
          }
        if (back < 0) {
          // up to 3 words back; an earlier cut-off is an earlier try at the
          // same phrase and doesn't count ("I wa- I went to the—" → the first "I")
          back = i;
          let words = 0;
          while (back > 0 && words < 3 && !PHRASE_END.test(ws[back - 1].text.trim()) && !FILLERS.has(norm(ws[back - 1].text)) && ws[back].start - ws[back - 1].end < 1.5) {
            back--;
            if (!/[-—]$/.test(ws[back].text.trim())) words++;
          }
          // an earlier try at the same phrase right before it: "I wa- | I went"
          while (back >= 2 && /[-—]$/.test(ws[back - 1].text.trim()) && norm(ws[back - 2].text) === norm(ws[back].text) && ws[back].start - ws[back - 2].end < 1.5) back -= 2;
        }
        from = back;
      }
      out.push({
        type: abandoned ? "revision" : "sound_repetition",
        start: ws[from].start,
        end: target ? target.end : ws[j].end,
        target: from < i ? ws[from] : target,
        heard: ws.slice(i, target ? j + 2 : j + 1).map((w) => w.text).join(" "),
        kind: abandoned ? "restart" : "hyphenated",
      });
      i = target ? j + 1 : j;
      continue;
    }
    if (!a) continue;
    // run of the same token
    let j = i;
    while (j + 1 < ws.length && norm(ws[j + 1].text) === a && ws[j + 1].start - ws[j].end < 1.5) j++;
    const next = ws[j + 1];
    const near = !!next && next.start - ws[j].end < 1.5;
    if (near && !COMMON_WORDS.has(a) && startsLike(a, next.text) && (j > i || a.length <= 3)) {
      out.push({ type: "sound_repetition", start: ws[i].start, end: next.end, target: next, heard: ws.slice(i, j + 2).map((w) => w.text).join(" "), kind: "part-word" });
      i = j + 1;
      continue;
    }
    if (j > i && isFragment(a)) {
      // a repeated fragment only has to share the first sound ("per per per Paris")
      const target =
        ws.slice(j + 1).find((w) => w.start - ws[j].end < 4 && norm(w.text).length > a.length && (startsLike(a, w.text) || firstSound(a) === firstSound(w.text))) ?? null;
      out.push({
        type: "sound_repetition",
        start: ws[i].start,
        end: target ? target.end : ws[j].end,
        target,
        heard: ws.slice(i, j + 1).map((w) => w.text).join(" ") + (target ? ` … ${target.text}` : ""),
        kind: "part-word",
      });
      i = j;
      continue;
    }
    if (j > i) {
      out.push({ type: "word_repetition", start: ws[i].start, end: ws[j].end, target: ws[i], heard: ws.slice(i, j + 1).map((w) => w.text).join(" "), kind: "repeat" });
      i = j;
      continue;
    }
    // restarted phrase: the same 2–4 words again within a few seconds
    for (let n = 4; n >= 2; n--) {
      if (i + 2 * n > ws.length) continue;
      let same = true;
      for (let k = 0; k < n && same; k++) same = norm(ws[i + k].text) === norm(ws[i + n + k].text) && !!norm(ws[i + k].text);
      if (!same || ws[i + n].start - ws[i + n - 1].end > 6) continue;
      out.push({ type: "revision", start: ws[i].start, end: ws[i + n].start, target: null, heard: ws.slice(i, i + n).map((w) => w.text).join(" "), kind: "restart" });
      i += n - 1;
      break;
    }
  }
  return out;
}
