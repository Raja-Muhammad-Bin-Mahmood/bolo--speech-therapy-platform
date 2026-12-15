/**
 * BOLO — Script Mode alignment: what the reader actually said, laid onto the
 * passage (Phase 4).
 *
 * The old live matcher walked the final words in ARRIVAL order with a greedy
 * pointer and a 3-word lookahead. Deepgram's words came first and
 * Speechmatics-only words were appended after them (lib/finalChunks), so a
 * first word only Speechmatics heard ("rain", when Deepgram's stream started
 * late) reached the matcher after the pointer had moved on, and the script
 * word was marked skipped for good: the "rain" bug.
 *
 * This aligner is recomputed from ALL words, sorted by time, on every
 * update: a global alignment (dynamic programming) between the spoken words
 * and the script tokens. Each spoken word is one of:
 *
 *   read          matches the script word (tolerant: scriptWordMatches);
 *                 "r-r-rain" or "P-P-Paris" reads its word WITH a stammer
 *   repetition    repeats a script word just read or about to be read
 *                 ("the the rain") — a stutter-like event, not a misreading
 *   restart       goes back further in the passage ("the rain came — the
 *                 rain came down") — also not a misreading
 *   fragment      a part-word or held sound on its own ("r-", "Sss")
 *   filler        um / uh / er …
 *   substitution  a different word in place of the script word (reading)
 *   insertion     an extra word (reading)
 *
 * Script words are read, substituted, skipped, uncertain or unread. While
 * the session is live a miss is always UNCERTAIN: a word no live provider
 * returned (T1's first "The", lost under a stammer) looks exactly like a
 * skipped one. On the final words (after Stop: the verbatim pass) a miss is
 * skipped once UNCERTAIN_UNTIL_READ later script words have been read. Script words after the last one read are unread,
 * never skipped. Reading deviations (substitutions, skips, insertions) are
 * counted apart from stutter-like events.
 *
 * Pure: no React. Times in seconds.
 */
import { scriptWordMatches } from "./scriptWordMatch";

export interface SpokenWord {
  text: string;
  start: number;
  end: number;
}

export type ScriptWordState = "read" | "substituted" | "skipped" | "uncertain" | "unread";
export type SpokenKind = "read" | "repetition" | "restart" | "fragment" | "filler" | "substitution" | "insertion";
export type ScriptStammer = "sound_repetition" | "word_repetition" | "restart" | "prolongation";

export interface ScriptWordResult {
  state: ScriptWordState;
  /** the spoken word that read (or replaced) it */
  spoken?: number;
  start?: number;
  end?: number;
  /** stutter-like events ON this script word (the read itself, or the
   *  repetitions / restart / fragments right before it) */
  stammers: ScriptStammer[];
}

export interface SpokenResult {
  kind: SpokenKind;
  /** the script word it reads, repeats or replaces */
  script?: number;
}

export interface ScriptAlignment {
  script: ScriptWordResult[];
  /** in time order (the order of `spokenSorted`) */
  spoken: SpokenResult[];
  spokenSorted: SpokenWord[];
  /** index after the last script word read or substituted */
  frontier: number;
  deviations: { skipped: number; substituted: number; inserted: number; uncertain: number };
  stutterLike: { repetitions: number; restarts: number; fragments: number; stammeredReads: number; fillers: number };
}

/** A skipped word becomes final once this many later script words are read. */
export const UNCERTAIN_UNTIL_READ = 3;
/** How far back a repeated word may reach and still count as a restart. */
const RESTART_WINDOW = 8;

const COST = {
  read: 0,
  stammeredRead: 0.05,
  repetition: 0.15,
  restart: 0.3,
  fragment: 0.1,
  filler: 0.05,
  insertion: 0.7,
  substitution: 1.1,
  skip: 0.9,
};

/** Bonus per script word reached, for choosing where the reader is (see alignScript). */
const PROGRESS = 0.25;

const FILLERS = new Set(["um", "uh", "er", "erm", "ah", "eh", "hm", "hmm", "mm", "mhm", "uhm", "umm", "uhh", "mmm"]);

const bare = (w: string) => w.toLowerCase().replace(/[^a-z0-9']/g, "");

/** The word a stuttered spelling is reaching for: "r-r-rain" → "rain",
 *  "P-P-P-Paris." → "Paris", "sssun" → "sun". */
export function intendedWord(spoken: string): { word: string; stammered: boolean } {
  const t = spoken.trim();
  const parts = t.split(/-+/).filter(Boolean);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (/[a-z]/i.test(last.replace(/[^a-z]/gi, ""))) return { word: last, stammered: true };
  }
  // a stretched first sound: "sssunday" → "sunday"
  const m = /^([a-z])\1{2,}(.*)$/i.exec(t.replace(/[^a-z']/gi, ""));
  if (m && m[2].length >= 2) return { word: m[1] + m[2], stammered: true };
  return { word: t, stammered: false };
}

/** A part-word on its own: "r-", "g--", "Sss", "p-p-p…". */
function isFragment(spoken: string): boolean {
  const t = spoken.trim();
  if (/[-–—]+\W*$/.test(t) || /…$/.test(t)) return true;
  const b = bare(t);
  if (!b) return true;
  if (/^([a-z])\1+$/i.test(b)) return true; // "sss", "mmm"
  const parts = t.split(/-+/).map(bare).filter(Boolean);
  return parts.length > 1 && parts.every((p) => p.length <= 2);
}

function matches(spoken: string, script: string): { ok: boolean; stammered: boolean } {
  if (isFragment(spoken)) return { ok: false, stammered: false };
  if (scriptWordMatches(spoken, script)) return { ok: true, stammered: intendedWord(spoken).stammered };
  const want = intendedWord(spoken);
  if (want.stammered && scriptWordMatches(want.word, script)) return { ok: true, stammered: true };
  return { ok: false, stammered: false };
}

type Move = "read" | "sread" | "sub" | "skip" | "ins";

export function alignScript(scriptTokens: readonly string[], spokenIn: readonly SpokenWord[], opts: { final?: boolean } = {}): ScriptAlignment {
  // The same word twice, overlapping in time, is one word transcribed twice
  // (two providers, or a final re-sent), never a repetition: a spoken
  // repetition follows its first copy.
  const spoken: SpokenWord[] = [];
  for (const w of [...spokenIn].filter((x) => bare(x.text) !== "" || isFragment(x.text)).sort((a, b) => a.start - b.start || a.end - b.end)) {
    const dup = spoken.find(
      (x) => bare(x.text) === bare(w.text) && Math.min(x.end, w.end) - Math.max(x.start, w.start) > 0.5 * Math.min(x.end - x.start, w.end - w.start)
    );
    if (!dup) spoken.push(w);
  }
  const n = spoken.length;
  const m = scriptTokens.length;
  // every spoken × script comparison once (0 unknown, 1 no, 2 read, 3 stammered read)
  const memo = new Uint8Array(n * m);
  // a match needs a shared first letter somewhere (scriptWordMatches is
  // exact, or fuzzy with the same first letter, per part): a cheap reject
  const initials = (w: string) => new Set(w.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((x) => x[0]));
  const spInit = spoken.map((w) => initials(w.text + " " + intendedWord(w.text).word));
  const scInit = scriptTokens.map(initials);
  const match = (i: number, j: number): { ok: boolean; stammered: boolean } => {
    let v = memo[i * m + j];
    if (!v && ![...scInit[j]].some((c) => spInit[i].has(c))) v = memo[i * m + j] = 1;
    if (!v) {
      const r = matches(spoken[i].text, scriptTokens[j]);
      v = memo[i * m + j] = r.ok ? (r.stammered ? 3 : 2) : 1;
    }
    return { ok: v >= 2, stammered: v === 3 };
  };
  const filler = spoken.map((w) => FILLERS.has(bare(w.text)));
  const fragment = spoken.map((w) => isFragment(w.text));
  const insMemo = new Map<number, { cost: number; kind: SpokenKind; script?: number }>();

  // Insertion cost and kind for spoken word i when j script words are done.
  const insertion = (i: number, j: number): { cost: number; kind: SpokenKind; script?: number } => {
    const key = i * (m + 1) + j;
    const hit = insMemo.get(key);
    if (hit) return hit;
    let r: { cost: number; kind: SpokenKind; script?: number } = { cost: COST.insertion, kind: "insertion" };
    if (filler[i]) r = { cost: COST.filler, kind: "filler" };
    else if (fragment[i]) r = { cost: COST.fragment, kind: "fragment", script: j < m ? j : undefined };
    // repeats the word just read, or the one about to be read
    else if (j > 0 && match(i, j - 1).ok) r = { cost: COST.repetition, kind: "repetition", script: j - 1 };
    else if (j < m && match(i, j).ok) r = { cost: COST.repetition, kind: "repetition", script: j };
    else
      for (let k = j - 2; k >= Math.max(0, j - RESTART_WINDOW); k--)
        if (match(i, k).ok) {
          r = { cost: COST.restart, kind: "restart", script: k };
          break;
        }
    insMemo.set(key, r);
    return r;
  };

  // D[i][j]: best cost having used i spoken words and j script words.
  const W = m + 1;
  const D = new Float64Array((n + 1) * W).fill(Infinity);
  const B = new Uint8Array((n + 1) * W); // 0 read,1 sread,2 sub,3 skip,4 ins
  const at = (i: number, j: number) => i * W + j;
  D[at(0, 0)] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      const here = D[at(i, j)];
      if (here === Infinity) continue;
      if (j < m) {
        // skip script word j
        const c = here + COST.skip;
        if (c < D[at(i, j + 1)]) {
          D[at(i, j + 1)] = c;
          B[at(i, j + 1)] = 3;
        }
      }
      if (i < n) {
        const ins = insertion(i, j);
        const c = here + ins.cost;
        if (c < D[at(i + 1, j)]) {
          D[at(i + 1, j)] = c;
          B[at(i + 1, j)] = 4;
        }
        if (j < m) {
          const mt = match(i, j);
          if (mt.ok) {
            const c2 = here + (mt.stammered ? COST.stammeredRead : COST.read);
            if (c2 < D[at(i + 1, j + 1)]) {
              D[at(i + 1, j + 1)] = c2;
              B[at(i + 1, j + 1)] = mt.stammered ? 1 : 0;
            }
          } else if (!filler[i] && !fragment[i]) {
            const c3 = here + COST.substitution;
            if (c3 < D[at(i + 1, j + 1)]) {
              D[at(i + 1, j + 1)] = c3;
              B[at(i + 1, j + 1)] = 2;
            }
          }
        }
      }
    }
  }
  // Free end: script words after the reader's position are unread, not
  // skipped. Each script word reached earns PROGRESS: without it, a reading
  // that starts with a misheard or stammered word ("But per per per Paris
  // The" for "My brother lives in Paris. The") costs less as all-insertions
  // than as a reading, and the cursor stays on the first word for good.
  // PROGRESS < insertion→substitution gap (0.4), so one stray trailing word
  // is still not read as the next script word.
  let endJ = 0;
  const endCost = (j: number) => D[at(n, j)] - PROGRESS * j;
  for (let j = 0; j <= m; j++) if (endCost(j) < endCost(endJ) - 1e-9) endJ = j;

  const moves: { move: Move; i: number; j: number }[] = [];
  for (let i = n, j = endJ; i > 0 || j > 0; ) {
    const b = B[at(i, j)];
    const move: Move = (["read", "sread", "sub", "skip", "ins"] as const)[b];
    if (i === 0 && move !== "skip") {
      moves.push({ move: "skip", i, j: j - 1 });
      j--;
      continue;
    }
    if (move === "read" || move === "sread" || move === "sub") {
      moves.push({ move, i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (move === "skip") {
      moves.push({ move, i, j: j - 1 });
      j--;
    } else {
      moves.push({ move, i: i - 1, j });
      i--;
    }
  }
  moves.reverse();

  const script: ScriptWordResult[] = scriptTokens.map(() => ({ state: "unread" as ScriptWordState, stammers: [] }));
  const spokenOut: SpokenResult[] = spoken.map(() => ({ kind: "insertion" as SpokenKind }));
  for (const mv of moves) {
    if (mv.move === "read" || mv.move === "sread") {
      script[mv.j] = { state: "read", spoken: mv.i, start: spoken[mv.i].start, end: spoken[mv.i].end, stammers: mv.move === "sread" ? ["sound_repetition"] : [] };
      spokenOut[mv.i] = { kind: "read", script: mv.j };
    } else if (mv.move === "sub") {
      script[mv.j] = { state: "substituted", spoken: mv.i, start: spoken[mv.i].start, end: spoken[mv.i].end, stammers: [] };
      spokenOut[mv.i] = { kind: "substitution", script: mv.j };
    } else if (mv.move === "skip") {
      script[mv.j] = { state: "skipped", stammers: [] };
    } else {
      const ins = insertion(mv.i, mv.j);
      spokenOut[mv.i] = { kind: ins.kind, script: ins.script };
    }
  }

  // Stutter-like insertions land on the script word they lead into.
  for (let i = 0; i < n; i++) {
    const s = spokenOut[i];
    if (s.kind !== "repetition" && s.kind !== "restart" && s.kind !== "fragment") continue;
    // the next script word read after this spoken word
    let target: number | undefined;
    for (let k = i + 1; k < n; k++)
      if (spokenOut[k].kind === "read" || spokenOut[k].kind === "substitution") {
        target = spokenOut[k].script;
        break;
      }
    if (target == null) target = s.script;
    if (target == null || !script[target]) continue;
    const kind: ScriptStammer = s.kind === "repetition" ? "word_repetition" : s.kind === "restart" ? "restart" : isHeld(spoken[i].text) ? "prolongation" : "sound_repetition";
    if (!script[target].stammers.includes(kind)) script[target].stammers.push(kind);
  }

  // Early misses stay uncertain until enough later words are read.
  let readAfter = 0;
  for (let j = m - 1; j >= 0; j--) {
    const st = script[j].state;
    if (st === "read") readAfter++;
    else if (st === "skipped" && (!opts.final || readAfter < UNCERTAIN_UNTIL_READ)) script[j].state = "uncertain";
  }

  let frontier = 0;
  for (let j = 0; j < m; j++) if (script[j].state === "read" || script[j].state === "substituted") frontier = j + 1;

  const count = (k: SpokenKind) => spokenOut.filter((s) => s.kind === k).length;
  return {
    script,
    spoken: spokenOut,
    spokenSorted: spoken,
    frontier,
    deviations: {
      skipped: script.filter((s) => s.state === "skipped").length,
      substituted: script.filter((s) => s.state === "substituted").length,
      inserted: count("insertion"),
      uncertain: script.filter((s) => s.state === "uncertain").length,
    },
    stutterLike: {
      repetitions: count("repetition"),
      restarts: count("restart"),
      fragments: count("fragment"),
      stammeredReads: script.filter((s) => s.stammers.includes("sound_repetition") && s.state === "read").length,
      fillers: count("filler"),
    },
  };
}

function isHeld(spoken: string): boolean {
  const t = spoken.toLowerCase().replace(/[^a-z-]/g, "");
  return /^([a-z])\1{2,}$/.test(t) || /^([mnslfvzh])\1*(?:-+\1+)+$/.test(t);
}

/** Anything with a time span and a word or gap anchor (a SessionMoment). */
export interface TimedMoment {
  anchor: "word" | "gap";
  start: number;
  end: number;
  wordStart?: number;
  wordEnd?: number;
}

/**
 * Lays the review's moments (lib/sessionMoments, the same ones Free Practice
 * shows) onto the script: a moment on a word that reads a script word sits on
 * that script word; a moment on a repeated word, a restart or a part-word, or
 * in the gap before a word, sits on the next script word read. Fillers and
 * extra words have no script word: `offScript` lists them by moment index.
 */
export function momentsOnScript<M extends TimedMoment>(a: ScriptAlignment, moments: readonly M[]): { onWord: M[][]; offScript: M[] } {
  const onWord: M[][] = a.script.map(() => []);
  const offScript: M[] = [];
  const sp = a.spokenSorted;
  const nextRead = (from: number): number | undefined => {
    for (let k = from; k < sp.length; k++) {
      const s = a.spoken[k];
      if ((s.kind === "read" || s.kind === "substitution") && s.script != null) return s.script;
    }
    return undefined;
  };
  for (const m of moments) {
    let target: number | undefined;
    if (m.anchor === "word") {
      const ws = m.wordStart ?? m.start;
      const we = m.wordEnd ?? m.end;
      let best = -1;
      let bestOv = 0;
      sp.forEach((w, k) => {
        const ov = Math.min(we, w.end) - Math.max(ws, w.start);
        if (ov > bestOv || (best < 0 && Math.abs(w.start - ws) < 0.05)) {
          bestOv = Math.max(ov, bestOv);
          best = k;
        }
      });
      if (best >= 0) {
        const s = a.spoken[best];
        if ((s.kind === "read" || s.kind === "substitution") && s.script != null) target = s.script;
        else if (s.kind === "repetition" || s.kind === "restart" || s.kind === "fragment") target = nextRead(best + 1) ?? s.script;
      }
    } else {
      const k = sp.findIndex((w) => w.start >= m.end - 0.05);
      if (k >= 0) target = nextRead(k);
    }
    if (target != null && onWord[target]) onWord[target].push(m);
    else offScript.push(m);
  }
  return { onWord, offScript };
}
