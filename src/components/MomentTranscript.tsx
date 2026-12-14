/**
 * BOLO — MomentTranscript: the review transcript with ONE marker per moment.
 *
 * Draws the review's words (the verbatim pass's verbatim words after Stop,
 * else the saved live transcript) and the session's moments
 * (lib/sessionMoments): each moment is one marker, on its word (a
 * repetition run is one marker over the whole run) or, for blocks and
 * pauses, in the gap between two words. Every marker names its type in
 * text; how sure Bolo is shows in text and line style, never colour alone:
 *   likely     solid underline
 *   possible   dashed underline and the word "possible"
 *   confirmed  solid, with a check ("you confirmed")
 *   dismissed  not drawn (the user said "Not right")
 */
import { Fragment, useMemo } from "react";
import { Check } from "lucide-react";
import { momentWords, type MomentLane, type MomentWord, type SessionMoment } from "../lib/sessionMoments";
import type { ReviewStatus } from "../lib/manualAnnotations";

const NAMES: Record<string, string> = {
  interjection: "filler",
  block: "block",
  sound_repetition: "sound repetition",
  word_repetition: "word repetition",
  prolongation: "prolongation",
  revision: "restart",
  fragment: "part-word",
  pause: "pause",
};

// The same tone classes the live transcript already uses (no new colours).
const TONE: Record<string, string> = {
  interjection: "text-amber-300/90 bg-amber-300/10",
  block: "text-orange-300/90 bg-orange-400/10",
  sound_repetition: "text-red-300/90 bg-red-400/10",
  word_repetition: "text-red-300/90 bg-red-400/10",
  prolongation: "text-pink-300/90 bg-pink-400/10",
  revision: "text-[#A3A3B5]/90 bg-[#A3A3B5]/10",
  fragment: "text-[#A3A3B5]/90 bg-[#A3A3B5]/10",
};

const LANE_NAMES: Record<MomentLane, string> = {
  verbatimPass: "verbatim pass",
  verbatim: "Speechmatics part-words",
  token: "live transcript",
  tag: "Speechmatics tag",
  dsp: "sound analysis",
  pause: "pause timing",
  passTiming: "sound at the word times",
  manual: "you",
};

function why(m: SessionMoment): string {
  const lanes = [...new Set(m.sources.map((s) => LANE_NAMES[s.lane]))];
  const evidence = [...new Set(m.sources.map((s) => s.evidence).filter(Boolean))];
  return `${NAMES[m.category] ?? m.category}: ${m.certainty === "possible" ? "possible, " : ""}found by ${lanes.join(" + ")}${evidence.length ? ` (${evidence.join("; ")})` : ""}`;
}

interface Props {
  words: readonly MomentWord[];
  moments: readonly SessionMoment[];
  /** the user's answer for a moment, when it has one */
  statusOf?: (m: SessionMoment) => ReviewStatus | undefined;
}

/** End a line after sentence punctuation or a long gap. */
const endsLine = (w: MomentWord, next: MomentWord | undefined) => /[.!?…]$/.test(w.text) || (next != null && next.start - w.end > 1.5);

export default function MomentTranscript({ words: wordsIn, moments, statusOf }: Props) {
  const words = useMemo(() => momentWords(wordsIn), [wordsIn]);
  const shown = useMemo(() => moments.filter((m) => statusOf?.(m) !== "dismissed"), [moments, statusOf]);

  // word index → moments that start on it (a run covers words up to wordEnd)
  const { onWord, inGap, runEnd } = useMemo(() => {
    const onWord = new Map<number, SessionMoment[]>();
    const inGap = new Map<number, SessionMoment[]>();
    const runEnd = new Map<number, number>();
    for (const m of shown) {
      if (m.anchor === "word" && m.wordIndex != null) {
        (onWord.get(m.wordIndex) ?? onWord.set(m.wordIndex, []).get(m.wordIndex)!).push(m);
        let last = m.wordIndex;
        while (last + 1 < words.length && m.wordEnd != null && words[last + 1].start < m.wordEnd - 0.01) last++;
        runEnd.set(m.wordIndex, Math.max(runEnd.get(m.wordIndex) ?? m.wordIndex, last));
      } else {
        const k = m.afterIndex ?? -1;
        (inGap.get(k) ?? inGap.set(k, []).get(k)!).push(m);
      }
    }
    return { onWord, inGap, runEnd };
  }, [shown, words]);

  const gapMarkers = (k: number) =>
    (inGap.get(k) ?? []).map((m) => {
      const status = statusOf?.(m);
      if (m.category === "pause") {
        return (
          <span key={m.id} className="inline-flex items-center rounded-md px-1.5 py-0.5 mx-0.5 text-micro font-mono text-soft-gray/70 bg-white/5" title={why(m)} data-moment={m.id}>
            pause {(m.end - m.start).toFixed(1)} s
          </span>
        );
      }
      const possible = m.certainty === "possible" && status !== "confirmed";
      return (
        <span
          key={m.id}
          data-moment={m.id}
          data-certainty={possible ? "possible" : "likely"}
          className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 mx-0.5 text-micro font-medium border ${TONE[m.category] ?? TONE.revision} ${possible ? "border-dashed border-current" : "border-current"}`}
          title={why(m)}
        >
          {status === "confirmed" && <Check className="w-3 h-3" aria-label="you confirmed" />}
          {possible ? `possible ${NAMES[m.category] ?? m.category}` : NAMES[m.category] ?? m.category}
        </span>
      );
    });

  const items: JSX.Element[] = [];
  items.push(<Fragment key="g-start">{gapMarkers(-1)}</Fragment>);
  for (let i = 0; i < words.length; i++) {
    const ms = onWord.get(i);
    let j = i;
    if (ms) {
      j = runEnd.get(i) ?? i;
      const lead = ms[0];
      const status = statusOf?.(lead);
      const possible = ms.every((m) => m.certainty === "possible") && status !== "confirmed";
      const text = words.slice(i, j + 1).map((w) => w.text).join(" ");
      items.push(
        <span
          key={`w-${i}`}
          data-moment={ms.map((m) => m.id).join(" ")}
          data-certainty={possible ? "possible" : "likely"}
          className={`inline-flex items-baseline gap-1 rounded-md px-1 mx-0.5 ${TONE[lead.category] ?? TONE.revision}`}
          title={ms.map(why).join("\n")}
        >
          <span className={`border-b-2 ${possible ? "border-dashed" : "border-solid"} border-current`}>{text}</span>
          <span className="text-micro opacity-80 whitespace-nowrap">
            {status === "confirmed" && <Check className="inline w-3 h-3 mr-0.5 -mt-0.5" aria-label="you confirmed" />}
            {possible ? "possible " : ""}
            {ms.map((m) => NAMES[m.category] ?? m.category).join(" · ")}
          </span>
        </span>
      );
    } else {
      items.push(
        <span key={`w-${i}`} className="mx-0.5 text-white/90">
          {words[i].text}
        </span>
      );
    }
    for (let k = i; k <= j; k++) if (k !== j) items.push(<Fragment key={`gi-${k}`}>{gapMarkers(k)}</Fragment>);
    items.push(<Fragment key={`g-${j}`}>{gapMarkers(j)}</Fragment>);
    if (endsLine(words[j], words[j + 1])) items.push(<br key={`br-${j}`} />);
    i = j;
  }
  return (
    <p className="leading-loose text-sm" data-rec-transcript="review-moments">
      {items}
    </p>
  );
}
