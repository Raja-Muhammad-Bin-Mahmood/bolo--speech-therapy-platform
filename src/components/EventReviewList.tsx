/**
 * BOLO — EventReviewList ("What Bolo noticed")
 *
 * The user's say over every moment Bolo flagged in this session. Automatic
 * detections arrive as SUGGESTIONS; the user confirms the ones that really
 * happened and dismisses the ones Bolo got wrong. Only confirmed moments
 * feed the long-term onset history and exercise recommendations.
 *
 * Status is always shown as text + icon (never colour alone), every action
 * is a real button (keyboard + screen reader), and a failed save is shown,
 * not swallowed.
 */
import { useMemo, useState } from "react";
import { Check, X, RotateCcw, CircleDashed, HelpCircle } from "lucide-react";
import {
  reviewStatusOf,
  type OfficialDisfluencyEvent,
  type ReviewStatus,
} from "../lib/manualAnnotations";

const TYPE_LABELS: Record<string, string> = {
  stammer: "Stammer",
  stutter: "Stutter",
  block: "Block",
  repetition: "Repetition",
  sound_repetition: "Sound repetition",
  word_repetition: "Word repetition",
  phrase_repetition: "Phrase repetition",
  prolongation: "Prolongation",
  filler: "Filler word",
  interjection: "Filler word",
  revision: "Restart",
};

const STATUS_META: Record<
  ReviewStatus,
  { label: string; Icon: typeof Check; cls: string }
> = {
  suggested: {
    label: "Not reviewed",
    Icon: CircleDashed,
    cls: "text-soft-gray/80 bg-white/5 border-white/15",
  },
  confirmed: {
    label: "Confirmed",
    Icon: Check,
    cls: "text-emerald-200 bg-emerald-400/10 border-emerald-300/30",
  },
  dismissed: {
    label: "Dismissed",
    Icon: X,
    cls: "text-soft-gray/60 bg-white/5 border-white/10 line-through decoration-white/30",
  },
};

export function typeLabel(type: string): string {
  return TYPE_LABELS[type] ?? type.replace(/_/g, " ");
}

/** Automatic moments go back to "not reviewed"; a moment the user added
 *  themselves toggles between kept and removed. */
function undoTarget(source: string, status: ReviewStatus): ReviewStatus {
  if (source === "manual") return status === "confirmed" ? "dismissed" : "confirmed";
  return "suggested";
}

function undoLabel(source: string, status: ReviewStatus): string {
  if (source === "manual") return status === "confirmed" ? "Remove" : "Restore";
  return "Undo";
}

function formatTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface EventReviewListProps {
  events: OfficialDisfluencyEvent[];
  /** Persist the verdict; resolve with an error message on failure. */
  onReview: (
    event: OfficialDisfluencyEvent,
    status: ReviewStatus
  ) => Promise<string | null>;
  /** False when nobody is signed in — review can't be saved. */
  canSave: boolean;
  /** "possible" = only one weak signal found it (shown as text, not colour). */
  certaintyOf?: (e: OfficialDisfluencyEvent) => "likely" | "possible" | undefined;
}

export default function EventReviewList({
  events,
  onReview,
  canSave,
  certaintyOf,
}: EventReviewListProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sorted = useMemo(
    () => [...events].sort((a, b) => a.timeMs - b.timeMs),
    [events]
  );
  const counts = useMemo(() => {
    const c = { suggested: 0, confirmed: 0, dismissed: 0 };
    for (const e of events) c[reviewStatusOf(e)]++;
    return c;
  }, [events]);

  const act = async (e: OfficialDisfluencyEvent, status: ReviewStatus) => {
    const key = `${e.sessionId}|${e.tokenId}|${e.source}`;
    setBusyKey(key);
    setError(null);
    const err = await onReview(e, status);
    if (err) setError(err);
    setBusyKey(null);
  };

  if (sorted.length === 0) return null;

  return (
    <section
      className="glass rounded-2xl p-5 border border-neon-purple/10"
      aria-labelledby="event-review-heading"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-1">
        <h3
          id="event-review-heading"
          className="font-heading text-sm font-semibold text-white"
        >
          What Bolo noticed
        </h3>
        <span className="text-[11px] text-soft-gray/70" data-testid="review-counts">
          {counts.confirmed} confirmed · {counts.dismissed} dismissed ·{" "}
          {counts.suggested} to review
        </span>
      </div>
      <p className="text-xs text-soft-gray/70 leading-relaxed mb-4">
        Bolo can guess wrong. Confirm the moments that really happened and
        dismiss the rest — only confirmed moments shape your exercises.
      </p>

      {!canSave && (
        <p className="text-xs text-amber-200/90 mb-3" role="note">
          Sign in (or continue as a guest) to save your review.
        </p>
      )}

      <ul className="flex flex-col gap-2">
        {sorted.map((e) => {
          const key = `${e.sessionId}|${e.tokenId}|${e.source}`;
          const status = reviewStatusOf(e);
          const meta = STATUS_META[status];
          const busy = busyKey === key;
          const word = e.word?.trim();
          return (
            <li
              key={key}
              data-testid="review-item"
              data-status={status}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-white/[0.04] border border-white/10 px-3 py-2.5"
            >
              <span className="font-mono text-[11px] text-soft-gray/60 tabular-nums w-10">
                {formatTime(e.timeMs)}
              </span>
              <span className="text-sm text-white min-w-0">
                {word ? (
                  <span className="font-semibold">"{word}"</span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-soft-gray/80">
                    <HelpCircle className="w-3.5 h-3.5" aria-hidden />
                    unclear word
                  </span>
                )}
                <span className="text-soft-gray/70"> · {typeLabel(e.type)}</span>
                {certaintyOf?.(e) === "possible" && (
                  <span className="text-soft-gray/60"> · possible (one signal only)</span>
                )}
                {e.source === "manual" && (
                  <span className="text-soft-gray/50"> · added by you</span>
                )}
              </span>

              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.cls}`}
              >
                <meta.Icon className="w-3 h-3" aria-hidden />
                {meta.label}
              </span>

              <span className="ml-auto flex items-center gap-1.5">
                {status === "suggested" ? (
                  <>
                    <button
                      type="button"
                      disabled={!canSave || busy}
                      onClick={() => act(e, "confirmed")}
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 hover:bg-emerald-400/25 text-emerald-100 border border-emerald-300/30 px-3 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300"
                      aria-label={`Confirm ${typeLabel(e.type)}${word ? ` on "${word}"` : ""} at ${formatTime(e.timeMs)}`}
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden />
                      That happened
                    </button>
                    <button
                      type="button"
                      disabled={!canSave || busy}
                      onClick={() => act(e, "dismissed")}
                      className="inline-flex items-center gap-1 rounded-full bg-white/5 hover:bg-white/10 text-white/85 border border-white/15 px-3 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/70"
                      aria-label={`Dismiss ${typeLabel(e.type)}${word ? ` on "${word}"` : ""} at ${formatTime(e.timeMs)}`}
                    >
                      <X className="w-3.5 h-3.5" aria-hidden />
                      Not right
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={!canSave || busy}
                    onClick={() => act(e, undoTarget(e.source, status))}
                    className="inline-flex items-center gap-1 rounded-full text-soft-gray/80 hover:text-white px-2.5 py-1 text-[11px] transition-colors cursor-pointer disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/70"
                    aria-label={`${undoLabel(e.source, status)}: ${typeLabel(e.type)}${word ? ` on "${word}"` : ""}`}
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden />
                    {undoLabel(e.source, status)}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>

      {error && (
        <p className="mt-3 text-xs text-red-300" role="alert">
          Couldn't save that change: {error}
        </p>
      )}
    </section>
  );
}
