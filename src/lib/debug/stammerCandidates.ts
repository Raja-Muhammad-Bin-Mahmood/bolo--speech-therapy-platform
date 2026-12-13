/**
 * BOLO — pre-mark CANDIDATE stammer spots in a debug recording, for the user
 * to confirm or reject on the labelling page (Phase 3, priority 0).
 *
 * This is a labelling aid, not the detector: it is tuned for recall (miss
 * little), and the user throws away what is wrong. Nothing here is shown in
 * the app. Pure: samples + provider words in, candidates out.
 *
 * Signals (each candidate lists the ones that fired, in plain words):
 *   text     a provider kept a part-word or a repetition: "per per per Paris",
 *            "P P passengers", "car car car", a restarted phrase.
 *   unworded voice energy that neither provider turned into a word (sound
 *            attempts, tense onsets, stretched sounds the ASR dropped).
 *   bursts   several short, similar bursts in a row ("b- b- b-").
 *   stretch  one sound held with an unchanging spectrum for a long time.
 *   longword a word far longer than its letters suggest, with sound
 *            throughout (not a provider stretching a word into silence).
 *   onset    voice starts well before the word the provider placed there.
 *
 * Audio time = seconds from sample 0 of audio.wav (see recordingModel.ts).
 */
import type { LabelType } from "./recordingModel";

export interface CandWord {
  text: string;
  start: number;
  end: number;
  provider: string;
}

export interface Candidate {
  start: number;
  end: number;
  type: LabelType;
  /** 0..1, how likely this is a real stammer (ranking only). */
  score: number;
  /** plain-language reasons, one per signal that fired */
  why: string[];
  /** audio time of the word the stammer belongs to, or null (between words) */
  wordAt: number | null;
  /** no provider heard this stretch of audio: only acoustic evidence */
  unheard: boolean;
}

export interface CandidateInput {
  samples: Float32Array;
  sr: number;
  words: CandWord[];
  /** audio ranges [start, end) s that at least one provider received */
  heard: [number, number][];
}

// ─── frame features ─────────────────────────────────────────────────────

const HOP = 0.01;
const WIN = 0.025;
const NFFT = 512;
const BANDS = 24;

export interface Frames {
  db: Float32Array;
  /** normalised autocorrelation peak in the 70–400 Hz pitch range */
  voicing: Float32Array;
  /** mean-removed log band energies (spectral shape, level independent) */
  shape: Float32Array[];
  n: number;
}

function fftMag(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export function frameFeatures(samples: Float32Array, sr: number): Frames {
  const hop = Math.round(HOP * sr);
  const win = Math.round(WIN * sr);
  const n = Math.max(0, Math.floor((samples.length - win) / hop) + 1);
  const db = new Float32Array(n);
  const voicing = new Float32Array(n);
  const shape: Float32Array[] = [];
  const hann = new Float64Array(win).map((_v, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1)));
  // log-spaced band edges 100–7000 Hz, as FFT bins
  const edges: number[] = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.round(((100 * Math.pow(70, b / BANDS)) / sr) * NFFT));
  const minLag = Math.floor(sr / 400);
  const maxLag = Math.ceil(sr / 70);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  for (let f = 0; f < n; f++) {
    const o = f * hop;
    let e = 0;
    for (let i = 0; i < win; i++) e += samples[o + i] * samples[o + i];
    db[f] = 10 * Math.log10(e / win + 1e-12);
    // voicing: autocorrelation over a 2.5-pitch-period window
    let best = 0;
    const L = Math.min(win, samples.length - o - maxLag);
    if (L > 0) {
      let e0 = 0;
      for (let i = 0; i < L; i++) e0 += samples[o + i] * samples[o + i];
      for (let lag = minLag; lag <= maxLag; lag += 2) {
        let c = 0;
        let el = 0;
        for (let i = 0; i < L; i++) {
          c += samples[o + i] * samples[o + i + lag];
          el += samples[o + i + lag] * samples[o + i + lag];
        }
        const r = c / Math.sqrt(e0 * el + 1e-12);
        if (r > best) best = r;
      }
    }
    voicing[f] = best;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < win; i++) re[i] = samples[o + i] * hann[i];
    fftMag(re, im);
    const v = new Float32Array(BANDS);
    let mean = 0;
    for (let b = 0; b < BANDS; b++) {
      let s = 0;
      for (let k = edges[b]; k < Math.max(edges[b] + 1, edges[b + 1]); k++) s += re[k] * re[k] + im[k] * im[k];
      v[b] = Math.log10(s + 1e-10);
      mean += v[b];
    }
    mean /= BANDS;
    for (let b = 0; b < BANDS; b++) v[b] -= mean;
    shape.push(v);
  }
  return { db, voicing, shape, n };
}

function cos(a: Float32Array, b: Float32Array): number {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb + 1e-12);
}

function meanShape(fr: Frames, a: number, b: number): Float32Array {
  const v = new Float32Array(BANDS);
  let k = 0;
  for (let f = Math.max(0, a); f < Math.min(fr.n, b); f++, k++) for (let i = 0; i < BANDS; i++) v[i] += fr.shape[f][i];
  if (k) for (let i = 0; i < BANDS; i++) v[i] /= k;
  return v;
}

function percentile(xs: Float32Array, p: number): number {
  const s = Array.from(xs).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : -120;
}

// ─── text signals ───────────────────────────────────────────────────────

const norm = (s: string) => s.toLowerCase().replace(/[^a-z']/g, "");
/** crude first sound: "car" and "ka" both start with k */
const firstSound = (s: string) => {
  const w = norm(s);
  if (/^c[aou]/.test(w) || w.startsWith("k") || w.startsWith("q")) return "k";
  if (w.startsWith("ph")) return "f";
  if (/^c[eiy]/.test(w)) return "s";
  return w[0] ?? "";
};
const FUNCTION_WORDS = new Set(
  ("a an the i to of in on at it is be we he me my so do go no up us as or by if oh um uh er ah hm mm and but for you was are " +
    "she her his its him has had not can did get got see say way who why how all one two new now out our day too any may yes let put use " +
    "it's i'm that this they them then than there their what when with will would just like okay well very").split(" ")
);
/** a piece of a word rather than a word: "p", "ka", "per", "puh" */
const isFragment = (a: string) => a.length <= 3 && !FUNCTION_WORDS.has(a) && !/^(car|cat|sat|sun|mat|man|dog|big|red|bad|end|old|eat|run|try|ask|own)$/.test(a);
const FILLERS = new Set(["um", "uh", "er", "erm", "ah", "hmm", "mm", "uhm"]);

function textCandidates(words: CandWord[]): Candidate[] {
  const out: Candidate[] = [];
  const byProv = new Map<string, CandWord[]>();
  for (const w of words) byProv.set(w.provider, [...(byProv.get(w.provider) ?? []), w]);
  for (const [prov, ws0] of byProv) {
    const ws = [...ws0].sort((a, b) => a.start - b.start).filter((w) => norm(w.text));
    const name = prov === "speechmatics" ? "Speechmatics" : prov === "deepgram" ? "Deepgram" : prov;
    for (let i = 0; i < ws.length; i++) {
      const a = norm(ws[i].text);
      if (FILLERS.has(a)) continue;
      // run of the same token
      let j = i;
      while (j + 1 < ws.length && norm(ws[j + 1].text) === a && ws[j + 1].start - ws[j].end < 1.5) j++;
      const next = ws[j + 1];
      const nextN = next ? norm(next.text) : "";
      const near = next && next.start - ws[j].end < 1.5;
      const partOfNext =
        near && nextN.length > a.length && !FUNCTION_WORDS.has(a) && (nextN.startsWith(a) || (a.length <= 2 && firstSound(a) === firstSound(nextN)));
      if (partOfNext && (j > i || a.length <= 3)) {
        const shown = ws.slice(i, j + 2).map((w) => w.text).join(" ");
        out.push({
          start: ws[i].start,
          end: Math.min(next.end, next.start + 0.25),
          type: "sound_repetition",
          score: j > i ? 0.85 : 0.6,
          why: [`${name} heard “${shown}” (part of the word, then the word)`],
          wordAt: next.start,
          unheard: false,
        });
        i = j;
        continue;
      }
      if (j > i && isFragment(a)) {
        // "p P", "Per Per", "car car car" before a word the ASR lost: a
        // sound/syllable repetition. Attach it to the next word that starts
        // with the same sound, if one follows soon.
        const target = ws.slice(j + 1).find((w) => w.start - ws[j].end < 4 && firstSound(w.text) === firstSound(a) && norm(w.text).length > a.length);
        out.push({
          start: ws[i].start,
          end: target ? Math.min(target.end, target.start + 0.25) : ws[j].end,
          type: "sound_repetition",
          score: 0.75,
          why: [`${name} heard the fragment “${ws.slice(i, j + 1).map((w) => w.text).join(" ")}”${target ? ` before “${target.text}”` : ""}`],
          wordAt: target?.start ?? null,
          unheard: false,
        });
        i = j;
        continue;
      }
      if (j > i) {
        out.push({
          start: ws[i].start,
          end: ws[j].end,
          type: "word_repetition",
          score: 0.7,
          why: [`${name} heard “${ws.slice(i, j + 1).map((w) => w.text).join(" ")}”`],
          wordAt: ws[j].start,
          unheard: false,
        });
        i = j;
        continue;
      }
      // restarted phrase: the same 2–4 words again within a few seconds
      for (let n = 4; n >= 2; n--) {
        if (i + 2 * n > ws.length) continue;
        let same = true;
        for (let k = 0; k < n && same; k++) same = norm(ws[i + k].text) === norm(ws[i + n + k].text);
        if (!same || ws[i + n].start - ws[i + n - 1].end > 6) continue;
        out.push({
          start: ws[i].start,
          end: ws[i + n].start,
          type: "revision",
          score: 0.6,
          why: [`${name} heard the phrase “${ws.slice(i, i + n).map((w) => w.text).join(" ")}” twice in a row (restart)`],
          wordAt: null,
          unheard: false,
        });
        i += n - 1;
        break;
      }
    }
  }
  return out;
}

// ─── acoustic signals ───────────────────────────────────────────────────

export function findCandidates(input: CandidateInput): Candidate[] {
  const { samples, sr, words, heard } = input;
  const fr = frameFeatures(samples, sr);
  const floor = percentile(fr.db, 0.1);
  const loud = percentile(fr.db, 0.95);
  const thr = floor + Math.max(10, 0.35 * (loud - floor));
  const speech = new Uint8Array(fr.n);
  for (let f = 0; f < fr.n; f++) speech[f] = fr.db[f] > thr ? 1 : 0;
  // close gaps < 50 ms, drop blips < 40 ms
  closeGaps(speech, 5);
  dropShort(speech, 4);

  const t = (f: number) => f * HOP + WIN / 2;
  const fAt = (s: number) => Math.max(0, Math.min(fr.n, Math.round((s - WIN / 2) / HOP)));
  const isHeard = (s: number) => heard.some(([a, b]) => s >= a && s < b);
  const sorted = [...words].filter((w) => norm(w.text)).sort((a, b) => a.start - b.start);
  const worded = new Uint8Array(fr.n);
  for (const w of sorted) for (let f = fAt(w.start - 0.08); f < fAt(w.end + 0.08); f++) worded[f] = 1;
  const wordAfter = (s: number, within: number) => sorted.find((w) => w.start >= s - 0.05 && w.start - s <= within) ?? null;
  const wordOver = (a: number, b: number) => {
    let best: CandWord | null = null;
    let bo = 0;
    for (const w of sorted) {
      const o = Math.min(b, w.end) - Math.max(a, w.start);
      if (o > bo) {
        bo = o;
        best = w;
      }
    }
    return best;
  };

  const out: Candidate[] = textCandidates(words);

  // ── unworded voice energy, grouped into attempts (bursts within 400 ms) ──
  const bursts: { a: number; b: number }[] = [];
  for (let f = 0; f < fr.n; ) {
    if (!(speech[f] && !worded[f] && isHeard(t(f)))) {
      f++;
      continue;
    }
    let g = f;
    while (g < fr.n && speech[g] && !worded[g]) g++;
    bursts.push({ a: f, b: g });
    f = g;
  }
  const groups: { a: number; b: number }[][] = [];
  for (const x of bursts) {
    const last = groups.at(-1);
    if (last && x.a - last.at(-1)!.b <= 40) last.push(x);
    else groups.push([x]);
  }
  for (const g of groups) {
    const a = g[0].a;
    const b = g.at(-1)!.b;
    const dur = (b - a) * HOP;
    const total = g.reduce((s, x) => s + (x.b - x.a), 0) * HOP;
    if (total < 0.12) continue;
    let peak = -120;
    let voiced = 0;
    for (const x of g)
      for (let f = x.a; f < x.b; f++) {
        peak = Math.max(peak, fr.db[f]);
        if (fr.voicing[f] > 0.6) voiced++;
      }
    const vfrac = voiced / Math.max(1, total / HOP);
    // quiet and unvoiced: a breath or room noise
    if (vfrac < 0.25 && peak < thr + 8) continue;
    const next = wordAfter(t(b), 0.8);
    // a lone short unvoiced blip with no word after it: a click or a breath
    if (!next && g.length === 1 && vfrac <= 0.5 && total < 0.3) continue;
    const sim = next ? cos(meanShape(fr, a, a + 8), meanShape(fr, fAt(next.start), fAt(next.start) + 8)) : 0;
    const why: string[] = [`${total.toFixed(2)} s of ${vfrac > 0.5 ? "voice" : "sound"} with no word transcribed${next ? ` just before “${next.text}”` : ""}`];
    let type: LabelType = "block";
    let score = 0.35 + (next ? 0.1 : 0) + (vfrac > 0.5 ? 0.1 : 0);
    if (g.length >= 2) {
      type = "sound_repetition";
      score += 0.15;
      why.push(`${g.length} separate bursts in a row`);
    } else if (total >= 0.35) {
      type = "prolongation";
    }
    if (sim > 0.85) {
      score += 0.15;
      why.push(`sounds like the start of “${next!.text}”`);
    }
    out.push({ start: t(a), end: next ? Math.min(next.start + 0.2, next.end) : t(b), type, score: Math.min(1, score), why, wordAt: next?.start ?? null, unheard: false });
    void dur;
  }

  // ── held sounds: spectrum unchanged over a long stretch ──
  const K = 10; // compare frames 100 ms apart
  let run = -1;
  for (let f = 0; f + K < fr.n; f++) {
    const steady =
      speech[f] && speech[f + K] && Math.abs(fr.db[f] - fr.db[f + K]) < 6 && cos(fr.shape[f], fr.shape[f + K]) > 0.93;
    if (steady && run < 0) run = f;
    if ((!steady || f + K + 1 >= fr.n) && run >= 0) {
      const a = run;
      const b = f + K;
      run = -1;
      let voiced = 0;
      for (let k = a; k < b; k++) if (fr.voicing[k] > 0.6) voiced++;
      const isVoiced = voiced / (b - a) > 0.5;
      const len = (b - a) * HOP;
      if (len < (isVoiced ? 0.4 : 0.28)) continue;
      const s = t(a);
      const e = t(b);
      const w = wordOver(s, e);
      out.push({
        start: s,
        end: e,
        type: "prolongation",
        score: Math.min(0.9, 0.3 + (len - 0.3) * 0.8),
        why: [`one ${isVoiced ? "voiced" : "hissing/breathy"} sound held for ${len.toFixed(2)} s${w ? ` in “${w.text}”` : ""}`],
        wordAt: w?.start ?? null,
        unheard: !isHeard(s),
      });
    }
  }

  // ── long words / long voiced onsets ──
  for (const w of sorted) {
    if (FILLERS.has(norm(w.text))) continue;
    const letters = norm(w.text).replace(/'/g, "").length;
    const expected = Math.max(0.25, 0.1 + 0.07 * letters);
    const dur = w.end - w.start;
    let soundy = 0;
    for (let f = fAt(w.start); f < fAt(w.end); f++) soundy += speech[f];
    const cover = soundy / Math.max(1, fAt(w.end) - fAt(w.start));
    if (dur > Math.max(0.65, 2.2 * expected) && cover > 0.7) {
      out.push({
        start: w.start,
        end: w.end,
        type: "prolongation",
        score: 0.4,
        why: [`“${w.text}” lasts ${dur.toFixed(2)} s (about ${expected.toFixed(2)} s expected), with sound throughout (${w.provider})`],
        wordAt: w.start,
        unheard: false,
      });
    }
    // voice that runs continuously into the word from well before it
    const f0 = fAt(w.start - 0.09);
    let f = f0 - 1;
    while (f >= 0 && speech[f] && !worded[f]) f--;
    const lead = (f0 - 1 - f) * HOP + 0.09;
    if (lead >= 0.3 && f0 > 0 && speech[f0 - 1]) {
      out.push({
        start: t(f + 1),
        end: w.start + 0.15,
        type: "prolongation",
        score: 0.45,
        why: [`voice starts ${lead.toFixed(2)} s before “${w.text}” and runs into it (stretched or tense first sound?)`],
        wordAt: w.start,
        unheard: false,
      });
    }
  }

  // ── audio no provider heard: repeated similar bursts only ──
  const segs: { a: number; b: number }[] = [];
  for (let f = 0; f < fr.n; ) {
    if (!speech[f]) {
      f++;
      continue;
    }
    let g = f;
    while (g < fr.n && speech[g]) g++;
    segs.push({ a: f, b: g });
    f = g;
  }
  for (let i = 0; i < segs.length; i++) {
    if (isHeard(t(segs[i].a))) continue;
    let j = i;
    while (
      j + 1 < segs.length &&
      !isHeard(t(segs[j + 1].a)) &&
      segs[j + 1].a - segs[j].b <= 35 &&
      segs[j + 1].b - segs[j + 1].a <= 30 &&
      segs[j].b - segs[j].a <= 30 &&
      cos(meanShape(fr, segs[j].a, segs[j].b), meanShape(fr, segs[j + 1].a, segs[j + 1].b)) > 0.9
    )
      j++;
    if (j - i >= 2) {
      out.push({
        start: t(segs[i].a),
        end: t(segs[j + 1]?.a ?? segs[j].b),
        type: "sound_repetition",
        score: 0.4,
        why: [`${j - i + 1} short, similar bursts in a row (no transcript here)`],
        wordAt: null,
        unheard: true,
      });
      i = j;
    }
  }

  return mergeCandidates(out);
}

function closeGaps(x: Uint8Array, maxGap: number) {
  let last = -1;
  for (let f = 0; f < x.length; f++) {
    if (!x[f]) continue;
    if (last >= 0 && f - last - 1 > 0 && f - last - 1 <= maxGap) for (let k = last + 1; k < f; k++) x[k] = 1;
    last = f;
  }
}

function dropShort(x: Uint8Array, minLen: number) {
  for (let f = 0; f < x.length; ) {
    if (!x[f]) {
      f++;
      continue;
    }
    let g = f;
    while (g < x.length && x[g]) g++;
    if (g - f < minLen) x.fill(0, f, g);
    f = g;
  }
}

const TYPE_RANK: Partial<Record<LabelType, number>> = { sound_repetition: 4, word_repetition: 3, revision: 2, prolongation: 1, block: 0 };

/** Overlapping candidates (within 0.2 s) become one, with every reason. The
 *  type comes from the strongest-evidence signal; each extra independent
 *  signal raises the score. */
export function mergeCandidates(cs: Candidate[]): Candidate[] {
  const s = [...cs].sort((a, b) => a.start - b.start);
  const out: Candidate[] = [];
  for (const c of s) {
    const last = out.at(-1);
    const sameWord = last && last.wordAt != null && c.wordAt != null && Math.abs(last.wordAt - c.wordAt) < 0.1;
    const ov = last ? Math.min(last.end, c.end) - Math.max(last.start, c.start) : 0;
    const mostly = last && ov > 0.5 * Math.min(last.end - last.start, c.end - c.start);
    if (last && (sameWord || mostly || (c.start <= last.end + 0.2 && Math.max(last.end, c.end) - last.start <= 3))) {
      const textual = (x: Candidate) => x.why.some((w) => /heard/.test(w));
      const pick = textual(c) !== textual(last) ? (textual(c) ? c : last) : (TYPE_RANK[c.type] ?? 0) > (TYPE_RANK[last.type] ?? 0) ? c : last;
      out[out.length - 1] = {
        start: Math.min(last.start, c.start),
        end: Math.max(last.end, c.end),
        type: pick.type,
        score: Math.min(1, Math.max(last.score, c.score) + 0.1),
        why: [...new Set([...last.why, ...c.why])],
        wordAt: pick.wordAt ?? last.wordAt ?? c.wordAt,
        unheard: last.unheard && c.unheard,
      };
    } else out.push({ ...c });
  }
  return out;
}
