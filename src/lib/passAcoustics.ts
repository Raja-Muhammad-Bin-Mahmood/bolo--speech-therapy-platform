/**
 * BOLO — acoustic rules after Stop, placed by the verbatim pass's word times.
 *
 * The verbatim pass (ElevenLabs) gives every word a start and end. Between
 * two words there is a gap, and the session audio says what is in it:
 *
 *   prolongation  sound that runs without a break for at least
 *                 PROLONG_MIN_SEC straight into the next word ("sss…Sunday",
 *                 "fff…fish", "mmm…my"): the word's first sound held. Placed
 *                 on that word.
 *   block         a mostly silent gap of BLOCK_MIN_SEC to BLOCK_MAX_SEC in
 *                 mid-phrase (the word before has no . ? ! , ; : and isn't a
 *                 filler): stuck before the word. Placed in the gap. Shorter
 *                 silences can't be told from reading pauses by timing, and
 *                 much longer ones are thinking pauses (T2's 11 s), so both
 *                 are left alone.
 *   held word     a word the pass spelled as one sound repeated ("Mm-mm",
 *                 "sss-sss") with sound all the way through: that is one
 *                 held sound, a prolongation, not a repetition.
 *
 * The live acoustic lane's blocks are then judged against the same words
 * (sessionMoments.judgeLiveBlocks): a block that overlaps a stammer the pass
 * found is part of that moment; a block in any other place must sit in a
 * gap this file calls a block, or it is dropped.
 *
 * Measured on the user's recordings (Dec 2026, scratchpad gap survey): every
 * labelled gap prolongation had ≥ 0.52 s of unbroken sound into the word; no
 * fluent word in T1–T5 had more than 0.38 s (the "sh" of "She"). The three
 * scripted T7 blocks are silent mid-phrase gaps of 3.3–5.3 s.
 *
 * Pure: no DOM, no Web Audio. Times are seconds on the clock of the words;
 * `offsetSec` maps word time → audio time (audio = word + offset).
 */

export interface PassWord {
  text: string;
  start: number;
  end: number;
}

export interface EnergyTrack {
  frameSec: number;
  rms: Float32Array;
  /** noise floor: the 10th-percentile frame */
  floor: number;
  /** frames above this are sound (set from the speech level) */
  threshold: number;
  /** false when the recording is too quiet to judge (speech barely above the floor) */
  usable: boolean;
  /** zero crossings per sample in each frame: high for hiss ("ssss", "ffff") */
  zcr?: Float32Array;
}

/** Sound = above the floor by this share of the way up to the speech level. */
const SOUND_SHARE = 0.08;

export type PassFindingType = "prolongation" | "block";

export interface PassFinding {
  type: PassFindingType;
  /** word clock */
  start: number;
  end: number;
  /** prolongation: index (into the words given) of the word it sits on */
  wordIndex?: number;
  /** block: index of the word before the gap */
  afterIndex?: number;
  /** a held word replaces the pass's own sound-repetition reading of it */
  replacesRepetition?: boolean;
  /** indexes of the words whose own pass reading (a filler "Mm", a sound
   *  repetition "m-mm") this held sound replaces */
  absorbs?: number[];
  /** short human reason, shown in the marker's title */
  evidence: string;
}

export const FRAME_SEC = 0.02;

/**
 * The rules' thresholds. One object so the tuning script
 * (scripts/tunePass.mjs, leave-one-out over the recordings) can try values;
 * the app never changes them.
 */
export const passTuning = {
  /** unbroken sound into a word, at least this long, is a prolongation */
  prolongMinSec: 0.5,
  /** the held sound may stop this long before the word's start (a soft
   *  onset the transcriber times late: T6 "ssss… Sunday") */
  prolongLeadGapSec: 0,
  /** dips shorter than this inside the held sound don't break it */
  prolongDipSec: 0,
  /** a mostly silent mid-phrase gap at least this long is a block */
  blockMinSec: 3,
  blockMaxSec: 8,
  /** a block gap is "mostly silent": at most this share of frames has sound */
  blockMaxActive: 0.35,
  /** a held word has one unbroken stretch of sound at least this long and
   *  covering at least heldMinShare of the word (T6 "Mm-mm,": 2.0 s of a
   *  2.9 s word; a real repetition breaks up: "b-b-brother" peaks at 0.4 s) */
  heldMinSec: 0.6,
  heldMinShare: 0.5,
  /** a stammered spelling of a sound that can be held ("f-fish") with one
   *  unbroken stretch at least this long is a prolongation, not a sound
   *  repetition (Infinity: off; 1.2 s chosen by
   *  scripts/tunePass.mjs, 2026-12-15) */
  heldOnsetSec: 1.2,
  /** a held sound ("Mm, m-mm,") followed within this many seconds by the
   *  word it starts ("my") is a prolongation on that word (0: off) */
  heldLeadInSec: 1.5,
  /** a hissed lead-in ("ssss… Sunday"): at least this much hiss before a
   *  word starting with s, z, f or th (Infinity: off). Too quiet for the
   *  loudness rule above; a hiss crosses zero far more often than voice. */
  hissMinSec: 1,
  /** a frame is hiss when it crosses zero at least this often per sample … */
  hissZcr: 0.3,
  /** … and is this many times above the noise floor */
  hissMinEnergy: 3,
  /** breaks shorter than this between stretches of hiss don't end it */
  hissGapSec: 0.5,
  /** a mostly silent gap this long after a word a phrase can't end on
   *  ("the", "to", "my") is a block, even under blockMinSec (Infinity: off) */
  blockAfterFunctionSec: 2.5,
  /** a mostly silent gap this long that ends in a short burst right before
   *  the word (a release of tension) is a block (Infinity: off; every value
   *  tried turned thinking pauses in T1 into blocks, 2026-12-15) */
  blockBurstGapSec: Infinity,
  /** "some", "any", "you" also count for the rule above (off: it caught
   *  B1c "some … apples" and nothing else, so leave-one-out never kept it,
   *  2026-12-16) */
  blockFunctionExtra: false,
};

/** words a phrase doesn't end on */
const NO_PHRASE_END = new Set(["the", "a", "an", "to", "of", "my", "your", "his", "her", "their", "our", "its", "in", "on", "at", "for", "with", "from", "and", "but", "or", "is", "was", "were", "are", "i", "we", "they"]);

const NO_PHRASE_END_EXTRA = new Set(["some", "any", "you"]);

const FILLERS = new Set(["um", "uh", "er", "erm", "ah", "eh", "hm", "hmm", "mm", "mhm", "uhm", "umm", "uhh"]);
const PHRASE_END = /[.?!,;:…]["')\]]*$/;
/** one continuant sound, repeated or stretched: "Mm-mm", "sss", "Ffff-ff" */
const HELD_SPELLING = /^([mnslfvzh])\1*(?:-+\1+)*[.,!?…]*$/i;
/** words a hiss can lead into */
const HISS_ONSET = /^(s|z|f|th)/;
/** a stammered spelling that starts with a sound that can be held: "f-fish", "s-s-sunday" */
const HELD_ONSET_SPELLING = /^([mnslfvzh])[a-z']*(?:-+[a-z']*)+[.,!?…]*$/i;

const norm = (t: string) => t.toLowerCase().replace(/[^a-z']/g, "");

/** Frame energy of 16-bit PCM, with a noise floor and speech level of its own. */
export function energyTrack(samples: Int16Array | Float32Array, sampleRate: number, frameSec = FRAME_SEC): EnergyTrack {
  const n = Math.max(1, Math.round(frameSec * sampleRate));
  const frames = Math.floor(samples.length / n);
  const rms = new Float32Array(frames);
  const zcr = new Float32Array(frames);
  const scale = samples instanceof Float32Array ? 32768 : 1;
  for (let f = 0; f < frames; f++) {
    let s = 0;
    let z = 0;
    for (let j = f * n; j < (f + 1) * n; j++) {
      const v = samples[j] * scale;
      s += v * v;
      if (j > f * n && v >= 0 !== samples[j - 1] >= 0) z++;
    }
    rms[f] = Math.sqrt(s / n);
    zcr[f] = z / n;
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const q = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
  const floor = q(0.1);
  // Without word times, the loud end of the recording stands in for speech
  // (passFindings replaces it with the level inside the pass's words).
  const speech = q(0.9);
  return { frameSec, rms, zcr, floor, threshold: floor + SOUND_SHARE * (speech - floor), usable: speech > 8 * Math.max(floor, 1) };
}

/** The speech level measured inside the words (75th-percentile frame):
 *  right even when most of the session is silence. */
function withWordLevel(track: EnergyTrack, words: readonly PassWord[], offsetSec: number): EnergyTrack {
  const inWords: number[] = [];
  for (const w of words)
    for (let f = Math.ceil((w.start + offsetSec) / track.frameSec); f < Math.floor((w.end + offsetSec) / track.frameSec); f++)
      if (f >= 0 && f < track.rms.length) inWords.push(track.rms[f]);
  if (inWords.length < 10) return track;
  inWords.sort((a, b) => a - b);
  const speech = inWords[Math.floor(inWords.length * 0.75)];
  return { ...track, threshold: track.floor + SOUND_SHARE * (speech - track.floor), usable: speech > 8 * Math.max(track.floor, 1) };
}

/** 16-bit mono PCM WAV → samples (null when it isn't one). */
export function wavSamples(bytes: Uint8Array): { samples: Int16Array; sampleRate: number } | null {
  if (bytes.length < 44) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let at = 12;
  let rate = 0;
  let bits = 0;
  let channels = 0;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = dv.getUint32(at + 4, true);
    if (id === "fmt ") {
      channels = dv.getUint16(at + 10, true);
      rate = dv.getUint32(at + 12, true);
      bits = dv.getUint16(at + 22, true);
    } else if (id === "data") {
      if (bits !== 16 || channels !== 1 || !rate) return null;
      const len = Math.floor(Math.min(size, bytes.length - at - 8) / 2);
      const out = new Int16Array(len);
      for (let i = 0; i < len; i++) out[i] = dv.getInt16(at + 8 + i * 2, true);
      return { samples: out, sampleRate: rate };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** The rules above, on words sorted by start. */
export function passFindings(wordsIn: readonly PassWord[], trackIn: EnergyTrack, offsetSec = 0): PassFinding[] {
  const words = [...wordsIn].sort((a, b) => a.start - b.start);
  const track = withWordLevel(trackIn, words, offsetSec);
  if (!track.usable) return [];
  const fs = track.frameSec;
  const frame = (t: number) => (t + offsetSec) / fs;
  const loud = (f: number) => f >= 0 && f < track.rms.length && track.rms[f] > track.threshold;
  const out: PassFinding[] = [];

  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const prevEnd = k > 0 ? words[k - 1].end : 0;
    const f0 = Math.max(0, Math.ceil(frame(prevEnd)));
    const f1 = Math.floor(frame(w.start));
    if (f1 <= f0) continue;

    // Prolongation: unbroken sound up to the word's start (allowing a short
    // quiet lead-in and short dips: passTuning).
    let f = f1 - 1;
    for (let lead = 0; f >= f0 && !loud(f) && lead < Math.round(passTuning.prolongLeadGapSec / fs); lead++) f--;
    const runEnd = f;
    let run = 0;
    for (let quiet = 0; f >= f0; f--) {
      if (loud(f)) {
        run += quiet + 1;
        quiet = 0;
      } else if (++quiet > Math.round(passTuning.prolongDipSec / fs)) break;
    }
    // a hissed lead-in, too quiet for the loudness rule
    if (!(run > 0 && run * fs >= passTuning.prolongMinSec) && Number.isFinite(passTuning.hissMinSec) && track.zcr && HISS_ONSET.test(norm(w.text))) {
      const hiss = (fr: number) => fr >= 0 && fr < track.rms.length && track.zcr![fr] >= passTuning.hissZcr && track.rms[fr] >= passTuning.hissMinEnergy * Math.max(track.floor, 1);
      // the latest stretch of hiss in the gap (short breaks allowed): right
      // before the word it is on the word, else it sits in the gap
      const maxGap = Math.round(passTuning.hissGapSec / fs);
      let found: { first: number; last: number; total: number } | null = null;
      for (let fr = f1 - 1; fr >= f0 && !found; ) {
        while (fr >= f0 && !hiss(fr)) fr--;
        if (fr < f0) break;
        const last = fr;
        let total = 0;
        let first = fr;
        for (let quiet = 0; fr >= f0; fr--) {
          if (hiss(fr)) {
            total++;
            first = fr;
            quiet = 0;
          } else if (++quiet > maxGap) break;
        }
        if (total * fs >= passTuning.hissMinSec) found = { first, last, total };
      }
      if (found) {
        const onWord = f1 - 1 - found.last <= maxGap;
        out.push({
          type: "prolongation",
          start: found.first * fs - offsetSec,
          end: onWord ? w.end : (found.last + 1) * fs - offsetSec,
          wordIndex: onWord ? k : undefined,
          evidence: `${(found.total * fs).toFixed(1)} s of held hiss ${onWord ? "into" : "before"} "${w.text}"`,
        });
        continue;
      }
    }
    if (run > 0 && run * fs >= passTuning.prolongMinSec) {
      out.push({
        type: "prolongation",
        start: w.start - (f1 - 1 - runEnd + run) * fs,
        end: w.end,
        wordIndex: k,
        evidence: `${(run * fs).toFixed(1)} s of unbroken sound into "${w.text}"`,
      });
      continue;
    }

    // Block: a long, mostly silent gap in mid-phrase.
    if (k === 0) continue;
    const prev = words[k - 1];
    const gap = w.start - prev.end;
    if (gap > passTuning.blockMaxSec) continue;
    if (PHRASE_END.test(prev.text.trim()) || FILLERS.has(norm(prev.text))) continue;
    let active = 0;
    for (let f = f0; f < f1; f++) if (loud(f)) active++;
    if (active / (f1 - f0) > passTuning.blockMaxActive) continue;
    if (gap < passTuning.blockMinSec) {
      const fn = norm(prev.text);
      const afterFunction = (NO_PHRASE_END.has(fn) || (passTuning.blockFunctionExtra && NO_PHRASE_END_EXTRA.has(fn))) && gap >= passTuning.blockAfterFunctionSec;
      // a short burst (≤ 0.4 s of sound) in the last 0.6 s, silence before it
      let burst = false;
      if (gap >= passTuning.blockBurstGapSec) {
        const tail = Math.round(0.6 / fs);
        let inTail = 0;
        let before = 0;
        for (let f = Math.max(f0, f1 - tail); f < f1; f++) if (loud(f)) inTail++;
        for (let f = f0; f < Math.max(f0, f1 - tail); f++) if (loud(f)) before++;
        burst = inTail > 0 && inTail * fs <= 0.4 && before / Math.max(1, f1 - tail - f0) < 0.1;
      }
      if (!afterFunction && !burst) continue;
    }
    out.push({
      type: "block",
      start: prev.end,
      end: w.start,
      afterIndex: k - 1,
      evidence: `${gap.toFixed(1)} s of silence mid-phrase before "${w.text}"`,
    });
  }

  const longestRun = (w: PassWord) => {
    const a = Math.ceil(frame(w.start));
    const b = Math.floor(frame(w.end));
    let longest = 0;
    for (let f = a, run = 0; f < b; f++) {
      run = loud(f) ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    return { sec: longest * fs, share: b > a ? longest / (b - a) : 0 };
  };
  const firstLetter = (t: string) => norm(t).charAt(0);

  // Held words: one sound spelled out, with sound all the way through.
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const text = w.text.trim();
    if (HELD_SPELLING.test(text)) {
      if (w.end - w.start < passTuning.heldMinSec) continue;
      const r = longestRun(w);
      if (r.sec < passTuning.heldMinSec || r.share < passTuning.heldMinShare) continue;
      // the held sound leads into the word it starts: "Mm, m-mm, my" is a
      // prolongation on "my" (the "m-mm" between is part of it)
      let j = k;
      while (j + 1 < words.length && HELD_SPELLING.test(words[j + 1].text.trim()) && firstLetter(words[j + 1].text) === firstLetter(text)) j++;
      const next = words[j + 1];
      if (passTuning.heldLeadInSec > 0 && next && next.start - words[j].end <= passTuning.heldLeadInSec && firstLetter(next.text) === firstLetter(text)) {
        const absorbs = Array.from({ length: j - k + 1 }, (_, x) => k + x);
        out.push({ type: "prolongation", start: w.start, end: next.end, wordIndex: j + 1, replacesRepetition: true, absorbs, evidence: `"${words.slice(k, j + 1).map((x) => x.text.trim()).join(" ")}" holds the first sound of "${next.text.trim()}" for ${r.sec.toFixed(1)} s` });
        k = j;
        continue;
      }
      out.push({ type: "prolongation", start: w.start, end: w.end, wordIndex: k, replacesRepetition: true, absorbs: [k], evidence: `"${w.text}" is one sound held for ${(w.end - w.start).toFixed(1)} s` });
    } else if (HELD_ONSET_SPELLING.test(text)) {
      // "f-fish" with 1.3 s of unbroken "fff": held, not repeated
      const parts = text.toLowerCase().split(/-+/).map(norm).filter(Boolean);
      if (parts.length < 2 || !parts.every((p) => p[0] === parts[parts.length - 1][0])) continue;
      const r = longestRun(w);
      if (r.sec >= passTuning.heldOnsetSec)
        out.push({ type: "prolongation", start: w.start, end: w.end, wordIndex: k, replacesRepetition: true, absorbs: [k], evidence: `the first sound of "${parts[parts.length - 1]}" held for ${r.sec.toFixed(1)} s` });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}

/** Convenience: findings straight from the session WAV. */
export function passFindingsFromWav(wav: Uint8Array, words: readonly PassWord[], offsetSec = 0): PassFinding[] {
  const pcm = wavSamples(wav);
  if (!pcm) return [];
  return passFindings(words, energyTrack(pcm.samples, pcm.sampleRate), offsetSec);
}
