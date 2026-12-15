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
 *   dismissed  not drawn (the user said "Not right"); struck through, "not
 *              right", when the transcript is answerable
 *
 * With `onAnswer`, every marker (not pauses) is a button: pressing it opens
 * one answer row under the transcript with "That happened" / "Not right",
 * the current answer in words and the save state (saving, saved, or the
 * error, announced). This is where the review is answered; the list under
 * "What Bolo noticed" stays as the full record.
 */
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { Check, X } from "lucide-react";
import { Button } from "./ui/Button";
import { cx, focusRing } from "./ui/cx";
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
  /** save the user's answer; resolves with an error message on failure */
  onAnswer?: (m: SessionMoment, status: ReviewStatus) => Promise<string | null>;
  /** why answers can't be saved right now (e.g. not signed in) */
  answerBlocked?: string | null;
}

type SaveState = { id: string; state: "saving" | "saved" | "failed"; error?: string };

const STATUS_TEXT: Record<ReviewStatus, string> = {
  suggested: "not answered yet",
  confirmed: "you said it happened",
  dismissed: "you said not right",
};

/** End a line after sentence punctuation or a long gap. */
const endsLine = (w: MomentWord, next: MomentWord | undefined) => /[.!?…]$/.test(w.text) || (next != null && next.start - w.end > 1.5);

export default function MomentTranscript({ words: wordsIn, moments, statusOf, onAnswer, answerBlocked }: Props) {
  const words = useMemo(() => momentWords(wordsIn), [wordsIn]);
  // answerable: dismissed moments stay (struck through) so they can be changed
  const shown = useMemo(() => (onAnswer ? [...moments] : moments.filter((m) => statusOf?.(m) !== "dismissed")), [moments, statusOf, onAnswer]);
  const [selected, setSelected] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState | null>(null);
  const answerable = (m: SessionMoment) => !!onAnswer && m.category !== "pause";
  const selectedMoment = selected ? shown.find((m) => m.id === selected) ?? null : null;
  const toggle = (id: string) => {
    setSelected((cur) => (cur === id ? null : id));
    setSave((cur) => (cur?.id === id ? cur : null));
  };
  const answer = async (m: SessionMoment, status: ReviewStatus) => {
    if (!onAnswer) return;
    setSave({ id: m.id, state: "saving" });
    const err = await onAnswer(m, status);
    setSave(err ? { id: m.id, state: "failed", error: err } : { id: m.id, state: "saved" });
  };
  /** a marker: a button when it can be answered, else plain text */
  const marker = (m: SessionMoment, key: string, dataMoment: string, certainty: string, className: string, children: ReactNode) => {
    const status = statusOf?.(m);
    if (!answerable(m))
      return (
        <span key={key} data-moment={dataMoment} data-certainty={certainty} className={className} title={why(m)}>
          {children}
        </span>
      );
    return (
      <button
        key={key}
        type="button"
        data-moment={dataMoment}
        data-certainty={certainty}
        data-status={status ?? "suggested"}
        aria-expanded={selected === m.id}
        aria-controls="moment-answer"
        aria-label={`${NAMES[m.category] ?? m.category}${m.word ? ` on "${m.word}"` : ""}, ${STATUS_TEXT[status ?? "suggested"]}. Press to answer.`}
        onClick={() => toggle(m.id)}
        // the hit area reaches 8 px above and below the text (≥ 36 px on
        // phones) without changing the line layout
        className={cx(className, status === "dismissed" && "line-through opacity-60", "relative cursor-pointer hover:brightness-125 after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']", selected === m.id && "ring-1 ring-current", focusRing)}
        title={why(m)}
      >
        {children}
      </button>
    );
  };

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
      return marker(
        m,
        m.id,
        m.id,
        possible ? "possible" : "likely",
        `inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 mx-0.5 text-micro font-medium border ${TONE[m.category] ?? TONE.revision} ${possible ? "border-dashed border-current" : "border-current"}`,
        <>
          {status === "confirmed" && <Check className="w-3 h-3" aria-label="you confirmed" />}
          {status === "dismissed" && <X className="w-3 h-3" aria-label="you said not right" />}
          {possible ? `possible ${NAMES[m.category] ?? m.category}` : NAMES[m.category] ?? m.category}
        </>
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
        marker(
          lead,
          `w-${i}`,
          ms.map((m) => m.id).join(" "),
          possible ? "possible" : "likely",
          `inline-flex items-baseline gap-1 rounded-md px-1 mx-0.5 ${TONE[lead.category] ?? TONE.revision}`,
          <>
            <span className={`border-b-2 ${possible ? "border-dashed" : "border-solid"} border-current`}>{text}</span>
            <span className="text-micro opacity-80 whitespace-nowrap">
              {status === "confirmed" && <Check className="inline w-3 h-3 mr-0.5 -mt-0.5" aria-label="you confirmed" />}
              {status === "dismissed" && <X className="inline w-3 h-3 mr-0.5 -mt-0.5" aria-label="you said not right" />}
              {possible ? "possible " : ""}
              {ms.map((m) => NAMES[m.category] ?? m.category).join(" · ")}
            </span>
          </>
        )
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
  const selStatus: ReviewStatus = selectedMoment ? statusOf?.(selectedMoment) ?? "suggested" : "suggested";
  const selSave = selectedMoment && save?.id === selectedMoment.id ? save : null;
  const busy = selSave?.state === "saving";
  return (
    <>
      <p className="leading-loose text-sm" data-rec-transcript="review-moments">
        {items}
      </p>
      {onAnswer && (
        <div id="moment-answer" className="mt-3 pt-3 border-t border-white/10" data-testid="moment-answer">
          {!selectedMoment ? (
            <p className="text-caption text-soft-gray">Press a marked word or gap to say whether it really happened.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-xs text-white min-w-0">
                <span className="font-medium">
                  {selectedMoment.certainty === "possible" ? "Possible " : ""}
                  {NAMES[selectedMoment.category] ?? selectedMoment.category}
                </span>
                {selectedMoment.word ? <> on “{selectedMoment.word}”</> : null}
                <span className="text-soft-gray"> · {STATUS_TEXT[selStatus]}</span>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="glass" size="sm" className="min-h-11" disabled={!!answerBlocked || busy || selStatus === "confirmed"} onClick={() => void answer(selectedMoment, "confirmed")}>
                  That happened
                </Button>
                <Button variant="ghost" size="sm" className="min-h-11" disabled={!!answerBlocked || busy || selStatus === "dismissed"} onClick={() => void answer(selectedMoment, "dismissed")}>
                  Not right
                </Button>
                {selStatus !== "suggested" && (
                  <Button variant="ghost" size="sm" className="min-h-11" disabled={!!answerBlocked || busy} onClick={() => void answer(selectedMoment, "suggested")}>
                    Undo
                  </Button>
                )}
              </div>
              <p className="text-caption text-soft-gray w-full" aria-live="polite" data-testid="moment-save-state">
                {answerBlocked ? answerBlocked : busy ? "Saving…" : selSave?.state === "saved" ? "Saved to your account." : null}
              </p>
              {selSave?.state === "failed" && (
                <p className="text-xs text-red-300 w-full" role="alert" data-testid="moment-save-error">
                  Not saved: {selSave.error}. Your answer is not stored yet; try again.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
