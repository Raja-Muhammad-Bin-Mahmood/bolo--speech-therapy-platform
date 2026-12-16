import { useLocation, useNavigate } from "react-router-dom";
import { useMemo, useState, useEffect, useCallback, useRef } from "react";
import { motion } from "framer-motion";
import {
  ArrowLeft,
  Zap,
  BarChart3,
  Brain,
  MessageSquare,
  Lightbulb,
  RotateCcw,
  Gauge,
  Radio,
  Activity,
  BookOpen,
  Type,
  Sparkles,
  Check,
  Loader2,
} from "lucide-react";
import Navbar from "../components/Navbar";
import EvidenceReviewPanel from "../components/EvidenceReviewPanel";
import ManualAnnotationPanel from "../components/ManualAnnotationPanel";
import type { SensorSession } from "../lib/sensorTypes";
import FeedChip from "../components/FeedChip";
import StutterSpan from "../components/StutterSpan";
import {
  toFeedEvents,
  assignEventsToSpans,
  type FeedEvent,
} from "../lib/feedEvents";
import {
  buildRecoveredItems,
} from "../lib/recoveryRender";
import type { RecoveredAnnotation } from "../lib/recoveryTypes";
import { scoreAcousticEvents, type ScoredEvent } from "../lib/evidenceFusion";
import type { PauseEvent } from "../lib/pauseDetector";
import { useEvidenceTuning } from "../context/EvidenceTuningContext";
import { visibleTagForWord } from "../lib/evidenceGating";
import { mergeAcousticEvents } from "../lib/mergeAcousticEvents";
import { useAuth } from "../context/AuthContext";
import {
  loadSessionEvents,
  getOnsetLetterHistory,
  reviewStatusOf,
  setEventReviewStatus,
  persistEvents,
  type OfficialDisfluencyEvent,
  type ReviewStatus,
  type SessionMarker,
  type UserAccount,
} from "../lib/manualAnnotations";
import EventReviewList from "../components/EventReviewList";
import MomentTranscript from "../components/MomentTranscript";
import { Button } from "../components/ui/Button";
import { focusRing } from "../components/ui/cx";
import { alignScript, momentsOnScript } from "../lib/scriptAlign";
import { momentCategory, momentsFromPayload, reviewWords as reviewWordsOf, type SessionMoment } from "../lib/sessionMoments";
import {
  VERBATIM_NOTICE,
  verbatimConsent,
  runVerbatimPass,
  savedVerbatimPassResult,
  setVerbatimConsent,
  type VerbatimPassResult,
} from "../lib/verbatimPass";
import * as sessionAudio from "../lib/sessionAudio";
import { useSessionSaveState } from "../lib/sessionSaveStatus";
import * as rec from "../lib/debug/recorder";

// ─── Stat Card ──────────────────────────────────────────────────────────

function StatCard({
  label,
  value,
  icon: Icon,
  color,
}: {
  label: string;
  value: string | number;
  icon: any;
  color: string;
}) {
  return (
    <div className="glass rounded-2xl p-4 flex items-center gap-3">
      <div
        className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0`}
        style={{
          background: `linear-gradient(135deg, ${color}20, ${color}08)`,
        }}
      >
        <Icon className="w-5 h-5" style={{ color }} />
      </div>
      <div>
        <p className="text-xs text-soft-gray/50">{label}</p>
        <p className="text-lg font-semibold text-white">{value}</p>
      </div>
    </div>
  );
}

// ─── Score Ring Summary ────────────────────────────────────────────────

/**
 * Interpolate ring color from dark purple (#2e1a47) at low scores to
 * bright purple (#a855f7) near 100 — the Phase 5 progress-ring spec.
 */
function interpolateScoreColor(value: number): string {
  const c1 = { r: 0x2e, g: 0x1a, b: 0x47 }; // #2e1a47
  const c2 = { r: 0xa8, g: 0x55, b: 0xf7 }; // #a855f7
  const t = Math.max(0, Math.min(100, value)) / 100;
  const r = Math.round(c1.r + (c2.r - c1.r) * t);
  const g = Math.round(c1.g + (c2.g - c1.g) * t);
  const b = Math.round(c1.b + (c2.b - c1.b) * t);
  return `rgb(${r}, ${g}, ${b})`;
}

function ScoreRing({
  value,
  label,
  radius = 32,
  strokeWidth = 4,
  glow = true,
}: {
  value: number;
  label: string;
  radius?: number;
  strokeWidth?: number;
  glow?: boolean;
}) {
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - value / 100);
  const color = interpolateScoreColor(value);

  return (
    <div className="flex flex-col items-center gap-1">
      <div className="relative">
        <svg
          width={(radius + strokeWidth) * 2}
          height={(radius + strokeWidth) * 2}
          className="-rotate-90"
        >
          <circle
            cx={radius + strokeWidth}
            cy={radius + strokeWidth}
            r={radius}
            fill="none"
            stroke="rgba(255,255,255,0.04)"
            strokeWidth={strokeWidth}
          />
          <circle
            cx={radius + strokeWidth}
            cy={radius + strokeWidth}
            r={radius}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className="transition-all duration-1000"
            style={{
              filter: glow
                ? `drop-shadow(0 0 6px ${color}40)`
                : undefined,
            }}
          />
        </svg>
        <span
          className="absolute inset-0 flex items-center justify-center font-heading text-xl font-bold text-white"
        >
          {value}
        </span>
      </div>
      <span className="text-[10px] text-soft-gray/50">{label}</span>
    </div>
  );
}

// ─── Main Component ────────────────────────────────────────────────────

export default function Analysis() {
  const location = useLocation();
  const navigate = useNavigate();
  const data = location.state as any;

  // Default values if navigating directly
  const clarityScore = data?.clarityScore ?? 0;
  const fluencyScore = data?.fluencyScore ?? 0;
  const totalWords = data?.totalWords ?? 0;
  const disfluentWords = data?.disfluentWords ?? 0;
  const disfluencyRate = data?.disfluencyRate ?? 0;
  const longestPhrase = data?.longestPhrase ?? 0;
  const avgWordsPerBurst = data?.avgWordsPerBurst ?? 0;
  const topFiller = data?.topFiller ?? "none";
  const fillerWords: Record<string, number> = data?.fillerWords ?? {};
  const topic = data?.topic ?? "General";

  const overallScore = data?.overallScore ?? Math.round((clarityScore + fluencyScore) / 2);
  // Older payloads have no flag: treat a session with no words as unscorable.
  const scorable: boolean = data?.scorable ?? totalWords > 0;

  // ── Sensor session data (Phase 1 — raw physics layer) ────────────
  const sensorSession: SensorSession | null = data?.sensorSession ?? null;
  const sensorFrameCount = sensorSession?.frames.length ?? 0;
  const sensorDuration = sensorSession?.totalDuration ?? 0;
  const isSensorOnly = sensorFrameCount > 0;

  // Compute summary stats from sensor frames
  const sensorStats = isSensorOnly && sensorSession
    ? (() => {
        const frames = sensorSession.frames;
        const avgRms = frames.reduce((s, f) => s + f.rms, 0) / frames.length;
        const avgZcr = frames.reduce((s, f) => s + f.zcr, 0) / frames.length;
        const peakRms = Math.max(...frames.map((f) => f.rms));
        const peakDeltaEnergy = Math.max(
          ...frames.map((f) => Math.abs(f.deltaEnergy))
        );
        return { avgRms, avgZcr, peakRms, peakDeltaEnergy };
      })()
    : null;

  // ── Phase 5 new metrics ─────────────────────────────────────────
  const stutters = data?.stutters ?? 0;
  const stammers = data?.stammers ?? 0;
  const pauseStats = data?.pauses ?? {
    total: 0,
    thinking: 0,
    awkward: 0,
    severe: 0,
    totalMs: 0,
    longestMs: 0,
    avgMs: 0,
  };

  // ── Pace engine data (from Phase 5 shared engine) ────────────────
  const wpm = data?.wpm ?? 0;
  const paceZone: "green" | "yellow" | "orange" | "red" = data?.paceZone ?? "green";
  const paceLabel: string = data?.paceLabel ?? "";
  const reasons: string[] = Array.isArray(data?.reasons) ? data.reasons : [];

  // ── New shared pace engine report ─────────────────────────────────
  const paceReport = data?.paceReport;
  const paceReportClarity = paceReport?.clarity ?? 0;
  const paceReportConsistency = paceReport?.pacingConsistency ?? 0;
  const paceReportExplanation = paceReport?.explanation ?? "";
  const paceReportPauseSummary = paceReport?.pauseSummary ?? null;
  const paceReportLabels = paceReport?.labels ?? null;

  const PACE_COLORS: Record<string, string> = {
    green: "#34D399",
    yellow: "#FBBF24",
    orange: "#FB923C",
    red: "#EF4444",
  };
  const PACE_SEGMENTS = [
    { min: 0, max: 75, color: "#EF4444" },
    { min: 75, max: 95, color: "#FB923C" },
    { min: 95, max: 120, color: "#FBBF24" },
    { min: 120, max: 160, color: "#34D399" },
    { min: 160, max: 185, color: "#FBBF24" },
    { min: 185, max: 210, color: "#FB923C" },
    { min: 210, max: 300, color: "#EF4444" },
  ];
  // Where the current WPM sits on the 0–300 pace axis
  const pacePositionPct = Math.min(100, Math.max(0, (wpm / 300) * 100));

  // ── Annotated review payload (from the practice session) ──────────
  const taggedWords: Array<{
    word: string;
    startTime: number;
    endTime: number;
    confidence: number;
    utterance: number;
    tag: string | null;
    fused: number;
  }> = Array.isArray(data?.taggedWords) ? data.taggedWords : [];
  const pauseEvents: PauseEvent[] = Array.isArray(data?.pauseEvents)
    ? (data.pauseEvents as PauseEvent[])
    : [];
  const confidenceTimeline: Array<{ t: number; value: number | null }> =
    Array.isArray(data?.confidenceTimeline) ? data.confidenceTimeline : [];
  const avgConfidence = data?.avgConfidence ?? 0;

  // ── Existing detector events (the SAME list the Detection Feed rendered) ──
  // Reconstructed from the acoustic events snapshot carried on the session.
  const feedEvents: FeedEvent[] = useMemo(() => {
    const raw: unknown = data?.acousticEvents ?? data?.sensorEvents ?? [];
    if (Array.isArray(raw) && raw.length > 0) {
      return toFeedEvents(raw as any[]);
    }
    // Fallback: reconstruct from tagged words (the live view used the same
    // source events; tags carry the type + timestamp of the event).
    const fromTags: any[] = [];
    for (const w of taggedWords) {
      if (!w.tag) continue;
      if (w.tag === "filler" || w.tag === "repetition" || w.tag === "prolongation") continue;
      fromTags.push({
        type: w.tag,
        startTime: w.startTime,
        endTime: w.endTime,
        durationMs: (w.endTime - w.startTime) * 1000,
      });
    }
    return toFeedEvents(fromTags);
  }, [data, taggedWords]);

  // ── Stage 3: recovery annotations (carried on the session) ──────────
  const recoveredAnnotations: RecoveredAnnotation[] = useMemo(
    () => (Array.isArray(data?.recoveredAnnotations) ? data.recoveredAnnotations : []),
    [data]
  );

  // ── AFTER-SESSION TRANSCRIPT (single source of truth) ────────────────
  // The SAVED live transcript token array — the EXACT array that powered
  // the live transcript. The after-session screen renders THIS; it is NOT a
  // newly generated transcript. Same words, ordering, disfluency tags,
  // firstLetter metadata, timestamps and sentence grouping as the live view.
  const transcriptTokens = useMemo(
    () => (Array.isArray(data?.transcriptTokens) ? data.transcriptTokens : []),
    [data]
  );
  // ── AFTER-SESSION DISFLUENCY DATA (structured, never lost) ──────────
  const sessionDisfluencies = useMemo(
    () => (Array.isArray(data?.sessionDisfluencies) ? data.sessionDisfluencies : []),
    [data]
  );

  // ── MANUAL MARKERS + OFFICIAL EVENTS (user-level) ────────────────────
  // Markers are timestamped placeholders the user reviews after the session.
  // Official disfluency events (automatic + manual) come from the user's
  // account and drive the manual-annotation review.
  const { user, isLocal } = useAuth();
  const account: UserAccount | null = useMemo(
    () => (user ? { id: user.id, isLocal } : null),
    [user, isLocal]
  );
  const sessionId: string | null = data?.sessionId ?? null;
  const navMarkers: SessionMarker[] = useMemo(
    () => (Array.isArray(data?.markers) ? data.markers : []),
    [data]
  );
  const [markers, setMarkers] = useState<SessionMarker[]>(navMarkers);
  useEffect(() => setMarkers(navMarkers), [navMarkers]);

  // ── SCRIPT MODE review payload (intact script + per-word annotations) ──
  // The original script is preserved EXACTLY — the purple disfluency
  // styling is applied to the specific script words that were detected,
  // never replacing the text or printing raw Deepgram stutter spelling.
  const scriptReview = data?.script as
    | {
        title: string;
        text: string;
        tokens: string[];
        details: { state: string; disfluency: string | null }[];
      }
    | undefined;
  const isScriptMode = data?.mode === "script";

  // Official events for this session (auto + manual) — loaded from the
  // user's account; manual annotations append to this list and re-render
  // the transcript with the EXISTING disfluency styling.
  const [officialEvents, setOfficialEvents] = useState<OfficialDisfluencyEvent[]>([]);
  // True once this session's saved events have loaded (new moment events
  // are only added after that, so nothing is created twice).
  const [eventsLoaded, setEventsLoaded] = useState(false);
  // Result of the session page's save (in memory; null after a reload). The
  // first load can run before those writes land, so load again once saved.
  const saveState = useSessionSaveState(sessionId);
  const saveStatus = saveState?.status ?? null;
  useEffect(() => {
    if (!account || !sessionId || saveStatus === "saving") return;
    let alive = true;
    loadSessionEvents(account, sessionId)
      .then((evts) => {
        if (!alive) return;
        setOfficialEvents(evts);
        setEventsLoaded(true);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [account, sessionId, saveStatus]);

  const handleAnnotated = useCallback(
    (created: OfficialDisfluencyEvent[]) => {
      setOfficialEvents((prev) => {
        const byKey = new Map(
          prev.map((e) => [`${e.sessionId}|${e.tokenId}|${e.source}`, e])
        );
        for (const e of created) byKey.set(`${e.sessionId}|${e.tokenId}|${e.source}`, e);
        return [...byKey.values()];
      });
    },
    []
  );

  // ── REVIEW: the user confirms or dismisses what Bolo noticed ─────────
  // Bumped after every saved verdict so account-level aggregates reload.
  const [reviewVersion, setReviewVersion] = useState(0);
  // The last answer that failed to save, shown at the top of the review
  // until an answer saves again.
  const [reviewSaveError, setReviewSaveError] = useState<string | null>(null);
  const handleReview = useCallback(
    async (
      event: OfficialDisfluencyEvent,
      status: ReviewStatus
    ): Promise<string | null> => {
      if (!account) {
        setReviewSaveError("you're not signed in");
        return "you're not signed in";
      }
      const res = await setEventReviewStatus(account, event, status);
      if (!res.ok || !res.event) {
        const msg = res.error ?? "unknown error";
        setReviewSaveError(msg);
        // debug recordings keep failed answers too, so a lost answer shows up
        void rec.reviewAnswer(event.sessionId, { eventId: event.id, tokenId: event.tokenId, type: event.type, word: event.word, timeMs: event.timeMs, source: event.source, status, error: msg });
        return msg;
      }
      setReviewSaveError(null);
      const saved = res.event;
      void rec.reviewAnswer(saved.sessionId, {
        eventId: saved.id,
        tokenId: saved.tokenId,
        type: saved.type,
        word: saved.word,
        timeMs: saved.timeMs,
        source: saved.source,
        status,
      });
      const key = (e: OfficialDisfluencyEvent) =>
        `${e.sessionId}|${e.tokenId}|${e.source}`;
      setOfficialEvents((prev) =>
        prev.map((e) => (key(e) === key(saved) ? saved : e))
      );
      setReviewVersion((v) => v + 1);
      return null;
    },
    [account]
  );

  // ── VERBATIM PASS (after Stop): verbatim words from ElevenLabs ───────
  // Asked first ("Your recording is sent to ElevenLabs to find stammers."),
  // then remembered. The words become the review's transcript; a reload
  // uses the saved result instead of sending the audio again. In dev,
  // /debug/review can attach saved bake-off words (no provider call).
  const debugVerbatim = import.meta.env.DEV ? ((data?.debugVerbatim as VerbatimPassResult | undefined) ?? null) : null;
  const [passResult, setPassResult] = useState<VerbatimPassResult | null>(() => debugVerbatim ?? (sessionId ? savedVerbatimPassResult(sessionId) : null));
  const [verbatimBusy, setVerbatimBusy] = useState(false);
  const [verbatimError, setVerbatimError] = useState<string | null>(null);
  // "Not now" for this review only; the question comes back next session
  const [verbatimDeclined, setVerbatimDeclined] = useState(false);
  const verbatimAudio = sessionId ? sessionAudio.sealedAudio(sessionId) : null;
  const signedIn = !!account && !account.isLocal;
  const canVerbatim = !passResult && !!verbatimAudio && !!sessionId;
  // One pass per session at a time: the audio is sent (and paid for) once.
  // A ref, not state: the auto-start effect can fire again before a state
  // update lands (sign-in settling), and each firing would send it again.
  const verbatimInFlight = useRef<string | null>(null);
  const startVerbatim = useCallback(async (remember = false) => {
    if (!sessionId || !verbatimAudio || verbatimBusy || verbatimInFlight.current === sessionId) return;
    verbatimInFlight.current = sessionId;
    if (remember) setVerbatimConsent(true);
    setVerbatimBusy(true);
    setVerbatimError(null);
    try {
      setPassResult(await runVerbatimPass(sessionId, verbatimAudio.wav));
    } catch (err) {
      setVerbatimError((err as Error).message || "The verbatim pass isn't available right now.");
      verbatimInFlight.current = null; // "Try again" may send it again
    } finally {
      setVerbatimBusy(false);
    }
  }, [sessionId, verbatimAudio, verbatimBusy]);
  const autoVerbatim = verbatimConsent();
  useEffect(() => {
    if (canVerbatim && signedIn && verbatimConsent() && !verbatimBusy && !verbatimError) void startVerbatim(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canVerbatim, signedIn]);

  // ── ONE MARKER PER MOMENT: the review's moments ───────────────────────
  const reviewMoments: SessionMoment[] = useMemo(() => {
    const tokens = Array.isArray(data?.transcriptTokens) ? data.transcriptTokens : [];
    return momentsFromPayload(data, {
      verbatimPassWords: passResult?.words,
      passFindings: passResult?.findings,
      // the user's own annotations are moments too (on the word they chose)
      extraSources: officialEvents
        .filter((e) => e.source === "manual" && reviewStatusOf(e) !== "dismissed")
        .map((e) => {
          const t = tokens.find((x: { id?: string }) => x.id === e.tokenId) as { startTimeMs: number; endTimeMs: number } | undefined;
          const start = (t?.startTimeMs ?? e.timeMs) / 1000;
          const end = (t?.endTimeMs ?? e.timeMs + 300) / 1000;
          return { lane: "manual" as const, type: e.type, start, end, wordStartMs: passResult ? undefined : Math.round(start * 1000) };
        }),
    });
  }, [data, passResult, officialEvents]);
  const reviewWordList = useMemo(
    () =>
      reviewWordsOf({
        tokens: Array.isArray(data?.transcriptTokens) ? data.transcriptTokens : [],
        hiddenKeys: Array.isArray(data?.transcriptHiddenKeys) ? (data.transcriptHiddenKeys as string[]) : [],
        verbatimPassWords: passResult?.words,
      }),
    [data, passResult]
  );

  // ── SCRIPT MODE after Stop: the review's words (the verbatim pass when
  // there is one) laid onto the script, and the same moments Free Practice
  // shows laid onto the script words (lib/scriptAlign). Reading deviations
  // (skipped, read differently, extra words) are counted apart from
  // stutter-like moments.
  const scriptFinal = useMemo(() => {
    if (!isScriptMode || !scriptReview || reviewWordList.length === 0) return null;
    const alignment = alignScript(scriptReview.tokens, reviewWordList, { final: true });
    const placed = momentsOnScript(
      alignment,
      reviewMoments.filter((m) => m.category !== "pause" && m.category !== "interjection")
    );
    return { alignment, onWord: placed.onWord, fromPass: !!passResult?.words?.length };
  }, [isScriptMode, scriptReview, reviewWordList, reviewMoments, passResult]);

  // Each moment (not pauses) is one item in "What Bolo noticed": the saved
  // event that matches it in time and kind, or a new suggested event.
  const eventForMoment = useCallback(
    (m: SessionMoment, pool: OfficialDisfluencyEvent[]) => {
      const exact = pool.find((e) => e.tokenId === `m:${m.id}`);
      if (exact) return exact;
      return pool.find((e) => {
        if (e.tokenId.startsWith("m:")) return false;
        if (e.source === "manual" && !m.sources.some((x) => x.lane === "manual")) return false;
        const c = momentCategory(e.type);
        const sameKind = c === m.category || (c !== "interjection" && m.category !== "interjection" && c !== "pause");
        const t = e.timeMs / 1000;
        return sameKind && t >= m.start - 0.3 && t <= m.end + 0.3;
      });
    },
    []
  );
  // Saving this review's moments to the account failed: answers can't be
  // stored until it works (shown when the user answers).
  const [momentsSaveError, setMomentsSaveError] = useState<string | null>(null);
  const momentEvents = useMemo(() => {
    const out = new Map<string, OfficialDisfluencyEvent>();
    for (const m of reviewMoments) {
      if (m.category === "pause") continue;
      const e = eventForMoment(m, officialEvents);
      if (e) out.set(m.id, e);
    }
    return out;
  }, [reviewMoments, officialEvents, eventForMoment]);
  useEffect(() => {
    if (!account || !sessionId || !eventsLoaded) return;
    const missing: OfficialDisfluencyEvent[] = reviewMoments
      .filter((m) => m.category !== "pause" && !momentEvents.has(m.id))
      .map((m) => {
        const word = m.word?.trim() ?? "";
        const letter = word.toLowerCase().replace(/[^a-z]/g, "")[0] ?? null;
        return {
          id: `evt_${sessionId}_m_${m.id}`,
          sessionId,
          tokenId: `m:${m.id}`,
          word,
          firstLetter: m.category === "interjection" ? null : letter,
          type: m.category === "interjection" ? "filler" : m.category,
          timeMs: Math.round((m.wordStart ?? m.start) * 1000),
          source: "automatic" as const,
          reviewStatus: "suggested" as const,
          createdAt: new Date().toISOString(),
        };
      });
    if (!missing.length) return;
    let alive = true;
    void persistEvents(account, missing).then((res) => {
      if (!alive) return;
      if (res.ok) {
        setMomentsSaveError(null);
        setOfficialEvents((prev) => [...prev, ...missing.filter((x) => !prev.some((p) => p.tokenId === x.tokenId))]);
      } else setMomentsSaveError(res.error ?? "unknown error");
    });
    return () => {
      alive = false;
    };
  }, [account, sessionId, eventsLoaded, reviewMoments, momentEvents]);
  const reviewListEvents = useMemo(() => {
    const fromMoments = [...new Set(momentEvents.values())];
    const manual = officialEvents.filter((e) => e.source === "manual" && !fromMoments.includes(e));
    return [...fromMoments, ...manual];
  }, [momentEvents, officialEvents]);
  const certaintyOfEvent = useCallback(
    (e: OfficialDisfluencyEvent) => {
      if (e.source === "manual") return undefined;
      const m = reviewMoments.find((x) => momentEvents.get(x.id) === e);
      return m?.certainty;
    },
    [reviewMoments, momentEvents]
  );
  const momentStatus = useCallback(
    (m: SessionMoment) => {
      const e = momentEvents.get(m.id);
      return e ? reviewStatusOf(e) : undefined;
    },
    [momentEvents]
  );
  /** An answer given on a transcript marker: saved on the moment's event. */
  const answerMoment = useCallback(
    async (m: SessionMoment, status: ReviewStatus): Promise<string | null> => {
      const e = momentEvents.get(m.id);
      if (!e) {
        const msg = momentsSaveError
          ? `this session's moments couldn't be saved to your account (${momentsSaveError})`
          : "this moment isn't in your account yet (still saving the session)";
        setReviewSaveError(msg);
        if (sessionId) void rec.reviewAnswer(sessionId, { eventId: "", tokenId: `m:${m.id}`, type: m.category, word: m.word ?? "", timeMs: Math.round(m.start * 1000), source: "automatic", status, error: msg });
        return msg;
      }
      return handleReview(e, status);
    },
    [momentEvents, handleReview, momentsSaveError, sessionId]
  );
  const answeredCount = reviewListEvents.filter((e) => reviewStatusOf(e) !== "suggested").length;

  // ── COMMON ONSETS (account-level onset-letter data) ───────────────────
  // The SAME saved records that drive the manual-annotation review — loaded
  // for the personalized-exercise entry point. Nothing is re-detected.
  const [onsetHistory, setOnsetHistory] = useState<
    { letter: string; count: number }[]
  >([]);
  useEffect(() => {
    if (!account) return;
    let alive = true;
    getOnsetLetterHistory(account)
      .then((rows) => {
        if (alive) setOnsetHistory(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [account, reviewVersion]);

  // Originating mode — free (default, Free Speech doesn't set a mode field),
  // "script" or "closer". Carried to the training system so completions are
  // attributed to the session that produced them.
  const sessionMode: string = data?.mode ?? "free";

  const TAG_STYLES: Record<string, string> = {
    filler: "text-amber-300/90 bg-amber-300/10",
    block: "text-orange-300/90 bg-orange-400/10",
    repetition: "text-red-300/90 bg-red-400/10",
    prolongation: "text-pink-300/90 bg-pink-400/10",
    stutter: "text-red-300/90 bg-red-500/10",
    stammer: "text-[#BD8CFF]/90 bg-[#BD8CFF]/10",
  };

  const PAUSE_LABELS: Record<string, string> = {
    natural: "·",
    thinking: "…",
    awkward: "|",
    severe: "||",
    hesitation_sequence: "||",
  };

  const TAG_LABELS: Record<string, string> = {
    filler: "Filler",
    block: "Block",
    repetition: "Repetition",
    prolongation: "Prolongation",
    stutter: "Stutter",
    stammer: "Stammer",
  };

  // Pause events sorted by start time
  const sortedPauses = [...pauseEvents].sort((a, b) => a.startTime - b.startTime);

  // ── Evidence Fusion Layer (review) ─────────────────────────────────
  // Recomputed from the raw acoustic events carried on the session with
  // the SAME engine every mode uses, so review verdicts always agree with
  // what the live view gated. The Evidence Review Panel below shows ALL
  // evidence: visible annotations + hidden suppressed candidates.
  const { weights } = useEvidenceTuning();
  const rawFusionEvents = useMemo(() => {
    const a: unknown = data?.acousticEvents ?? [];
    const s: unknown = data?.sensorEvents ?? [];
    // SAME shared merge the live view used — the review recomputes the
    // identical deduped pool, so verdicts always agree with the live view.
    return mergeAcousticEvents(
      Array.isArray(a) ? (a as any[]) : [],
      Array.isArray(s) ? (s as any[]) : []
    ) as any[];
  }, [data]);
  const scored: ScoredEvent[] = useMemo(() => {
    if (rawFusionEvents.length === 0) return [];
    const words = taggedWords.map((w) => ({
      text: w.word,
      startTime: w.startTime,
      endTime: w.endTime,
    }));
    return scoreAcousticEvents(
      rawFusionEvents as any[],
      { words, pauses: sortedPauses },
      weights
    );
  }, [rawFusionEvents, taggedWords, sortedPauses, weights]);

  // Word list for attribution-aware review gating (pre-onset first-word rule).
  const reviewWords = useMemo(
    () =>
      taggedWords.map((w) => ({
        text: w.word,
        startTime: w.startTime,
        endTime: w.endTime,
      })),
    [taggedWords]
  );

  // Reconstruct the annotated transcript by merging tagged words with
  // scoreable pause badges (same approach as the live view) + recovery
  // annotations (Stage 3).
  const annotatedItems = useMemo(() => {
    const items: Array<
      | {
          kind: "word";
          word: string;
          tag: string | null;
          startTime: number;
          endTime: number;
          events?: FeedEvent[];
          recovered?: RecoveredAnnotation | null;
        }
      | { kind: "pause"; event: PauseEvent }
      | { kind: "recovered"; rec: RecoveredAnnotation }
    > = taggedWords.map((w) => ({
      kind: "word" as const,
      word: w.word,
      tag: w.tag,
      startTime: w.startTime,
      endTime: w.endTime,
    }));

    // Attach existing detector events to their overlapping words by timestamp
    const wordSpans = taggedWords.map((w) => ({
      startTime: w.startTime,
      endTime: w.endTime,
    }));
    const assignments = assignEventsToSpans(feedEvents, wordSpans);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === "word") {
        it.events = assignments[i] ?? [];
      }
    }

    // Attach recovery annotations to their overlapping words (Stage 3)
    const recAssignment = buildRecoveredItems(recoveredAnnotations, wordSpans);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === "word") {
        it.recovered = recAssignment.attachedByIndex[i] ?? null;
      }
    }

    for (const p of sortedPauses) {
      if (!p.shouldColor) continue;
      const pauseEndMs = p.endTime * 1000;
      let inserted = false;
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        if (item.kind !== "word") continue;
        const wStartMs = item.startTime * 1000;
        if (wStartMs >= pauseEndMs) {
          items.splice(idx, 0, { kind: "pause", event: p });
          inserted = true;
          break;
        }
      }
      if (!inserted) {
        items.push({ kind: "pause", event: p });
      }
    }

    // Insert standalone recovery annotations inline by timestamp
    for (const rec of recAssignment.standalone) {
      let inserted = false;
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        if (item.kind !== "word") continue;
        if (item.startTime >= rec.startTime) {
          items.splice(idx, 0, { kind: "recovered", rec });
          inserted = true;
          break;
        }
      }
      if (!inserted) items.push({ kind: "recovered", rec });
    }

    return items;
  }, [taggedWords, sortedPauses, feedEvents, recoveredAnnotations]);

  // Count disfluency types from tags for a clean legend
  const tagCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const w of taggedWords) {
      if (!w.tag) continue;
      counts[w.tag] = (counts[w.tag] ?? 0) + 1;
    }
    return counts;
  }, [taggedWords]);

  const hasAnnotatedTranscript = taggedWords.length > 0;

  // Generate a coach's note
  const getCoachNote = () => {
    if (disfluencyRate > 15) {
      return `You used filler words in ${disfluencyRate}% of your speech — that's higher than average. Try pausing silently instead of using "${topFiller}" to give yourself time to think.`;
    }
    if (disfluencyRate > 8) {
      return `Your disfluency rate is ${disfluencyRate}%, which is moderate. Focus on reducing "${topFiller}" — try replacing it with a brief pause.`;
    }
    if (avgWordsPerBurst < 5) {
      return `Your speech bursts are shorter than ideal (avg ${avgWordsPerBurst} words). Try connecting more thoughts between pauses for smoother delivery.`;
    }
    return `Great session! Your clarity is solid with only ${disfluencyRate}% disfluency. To level up, try speaking on more complex topics to stretch your fluency.`;
  };

  // Empty state
  if (!data) {
    return (
      <div className="min-h-screen relative overflow-hidden bg-deep-space">
        <Navbar />
        <div className="relative z-10 pt-28 pb-16 px-4 max-w-lg mx-auto text-center">
          <div className="w-16 h-16 rounded-full bg-gradient-to-br from-soft-gray/20 to-soft-gray/10 flex items-center justify-center mx-auto mb-4">
            <BarChart3 className="w-8 h-8 text-soft-gray/30" />
          </div>
          <h2 className="font-heading text-xl font-bold text-white mb-2">
            No Session Data
          </h2>
          <p className="text-sm text-soft-gray/60 mb-6">
            Complete a recording session first to see your analysis.
          </p>
          <button
            onClick={() => navigate("/session")}
            className="inline-flex items-center gap-1.5 bg-primary hover:bg-primary-hover text-white text-sm font-medium px-6 py-2.5 rounded-xl transition-all duration-200 active:scale-[0.97] cursor-pointer"
          >
            Start a Session
            <Zap className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen relative overflow-hidden bg-deep-space">
      <Navbar />

      {/* Background orbs */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-40 -right-40 w-96 h-96 rounded-full bg-electric-violet/5 blur-[120px]" />
        <div className="absolute -bottom-40 -left-40 w-96 h-96 rounded-full bg-neon-purple/5 blur-[120px]" />
      </div>

      <main className="relative z-10 pt-24 pb-16 px-4 max-w-3xl mx-auto">
        {/* Back button */}
        <button
          onClick={() => navigate("/dashboard")}
          className="inline-flex items-center gap-1.5 text-sm text-soft-gray hover:text-white transition-colors mb-6 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Dashboard
        </button>

        {/* Overall Score Header */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="text-center mb-10"
        >
          <div className="w-20 h-20 rounded-full bg-gradient-to-br from-electric-violet to-neon-purple flex items-center justify-center mx-auto mb-4 shadow-[0_0_40px_rgba(109,86,255,0.3)]">
            <Brain className="w-10 h-10 text-white" />
          </div>
          <h1 className="font-heading text-2xl md:text-3xl font-bold text-white mb-1">
            Session Complete
          </h1>
          <p className="text-sm text-soft-gray/60">Topic: {topic}</p>
        </motion.div>

        {/* ── THE REVIEW, first: what Bolo heard and what you say about it.
            The verbatim pass status, the script (Script Mode), the transcript
            with answerable markers, then the full list. Scores follow. */}
        <div data-testid="review-block">
        {/* The verbatim pass after Stop: asked once, then remembered; its
            state is always in words (asking, running, done, failed). */}
        {(transcriptTokens.length > 0 || reviewWordList.length > 0 || canVerbatim) && (
          <div
            className="mb-4 rounded-tile bg-white/5 border border-white/10 px-4 py-3 text-xs text-soft-gray"
            data-testid="verbatim-status"
            data-state={passResult ? "done" : verbatimBusy ? "running" : verbatimError ? "failed" : !signedIn ? "signed-out" : !verbatimAudio ? "no-audio" : verbatimDeclined ? "declined" : autoVerbatim ? "starting" : "asking"}
          >
            {passResult ? (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Check className="w-4 h-4 text-emerald-300 shrink-0" aria-hidden />
                <span className="text-white font-medium">Verbatim pass done</span>
                <span>
                  {passResult.debug
                    ? "· saved words from this recording (dev replay, nothing sent)"
                    : `· ${passResult.provider === "elevenlabs" ? "ElevenLabs" : "AssemblyAI"} · ${reviewWordList.length} words. The markers below come from it.`}
                </span>
                {!passResult.debug && autoVerbatim && (
                  <button type="button" className={`underline hover:text-white min-h-9 ${focusRing}`} onClick={() => setVerbatimConsent(false)}>
                    Ask me first next time
                  </button>
                )}
              </p>
            ) : verbatimBusy ? (
              <p className="flex items-center gap-2" role="status">
                <Loader2 className="w-4 h-4 motion-safe:animate-spin shrink-0" aria-hidden />
                <span>
                  <span className="text-white font-medium">Verbatim pass running.</span> ElevenLabs is listening closely to your recording for stammers…
                </span>
              </p>
            ) : verbatimError ? (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-red-300" role="alert">
                  <span className="font-medium">Verbatim pass failed:</span> {verbatimError}
                </p>
                {verbatimAudio && signedIn && (
                  <Button variant="glass" size="sm" className="min-h-11" onClick={() => void startVerbatim(true)}>
                    Try again
                  </Button>
                )}
              </div>
            ) : !signedIn ? (
              <p>Sign in to get a verbatim pass for stammers. The markers below come from the live transcript.</p>
            ) : !verbatimAudio ? (
              <p>No verbatim pass for this review: the recording is only kept until you leave this page. The markers below come from the live transcript.</p>
            ) : verbatimDeclined ? (
              <p className="flex flex-wrap items-center gap-x-2">
                No verbatim pass this time. The markers below come from the live transcript.
                <button type="button" className={`underline hover:text-white min-h-9 ${focusRing}`} onClick={() => setVerbatimDeclined(false)}>
                  Find stammers after all
                </button>
              </p>
            ) : autoVerbatim ? (
              <p role="status">Starting the verbatim pass…</p>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="min-w-0">
                  <span className="text-white font-medium">{VERBATIM_NOTICE}</span> Bolo asks once and remembers your answer.
                </p>
                <div className="flex items-center gap-2">
                  <Button variant="glass" size="sm" className="min-h-11" onClick={() => void startVerbatim(true)}>
                    Find stammers
                  </Button>
                  <Button variant="ghost" size="sm" className="min-h-11" onClick={() => setVerbatimDeclined(true)}>
                    Not now
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* An answer that didn't save stays on screen until one saves. */}
        {reviewSaveError && (
          <p className="mb-4 rounded-tile border border-red-400/20 bg-red-500/10 px-4 py-3 text-xs text-red-300" role="alert" data-testid="review-save-error">
            <span className="font-medium">Your last answer wasn't saved:</span> {reviewSaveError}. It isn't stored in your account; try again.
          </p>
        )}

        {/* ── SCRIPT MODE review — the intact script with its purple
               disfluency annotations (same classification as the live
               pager). The script text is preserved EXACTLY. ──────────── */}
        {isScriptMode && scriptReview && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.31 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <div className="flex items-center gap-2 mb-3">
              <BookOpen className="w-4 h-4 text-neon-purple" />
              <h3 className="font-heading text-sm font-semibold text-white">
                Script Review — {scriptReview.title}
              </h3>
              <span className="ml-auto text-[10px] text-soft-gray/50">
                original script · purple = detected on this word
              </span>
            </div>

            {/* Legend: every state has a shape or a word, not only a colour */}
            <div className="flex flex-wrap gap-1.5 mb-3">
              <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full text-[#BD8CFF]/90 bg-[#BD8CFF]/10">
                <span className="w-2 h-2 rounded-sm bg-[#BD8CFF]/70" />
                stammer on this word (solid = likely, dashed = possible)
              </span>
              <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full text-emerald-300/80 bg-emerald-400/10">
                <span className="w-2 h-2 rounded-sm bg-emerald-300/70" />
                read
              </span>
              {scriptFinal && (
                <>
                  <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full text-amber-400/80 bg-white/5">
                    <span className="underline decoration-wavy decoration-amber-400/40">word</span> read differently
                  </span>
                  <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full text-red-400/45 bg-white/5">
                    <span className="line-through">word</span> skipped
                  </span>
                </>
              )}
            </div>

            {/* The ORIGINAL script — every word rendered as-is; annotations
                are applied per script-token index and NEVER modify the
                text. */}
            <div className="bg-white/5 rounded-xl p-4 max-h-72 overflow-y-auto leading-[2.2] text-base font-light">
              {scriptReview.tokens.map((word, i) => {
                if (scriptFinal) {
                  const r = scriptFinal.alignment.script[i];
                  const ms = scriptFinal.onWord[i];
                  const likely = ms.some((m) => m.certainty === "likely");
                  const kinds = [...new Set(ms.map((m) => m.category.replace("_", " ")))].join(", ");
                  const heard = r.spoken != null ? scriptFinal.alignment.spokenSorted[r.spoken]?.text : undefined;
                  const cls = ms.length
                    ? `underline decoration-2 ${likely ? "" : "decoration-dashed"} decoration-purple-400 underline-offset-4 bg-[#BD8CFF]/10 text-[#BD8CFF]/90`
                    : r.state === "read"
                      ? "text-[#4ADE80]/85"
                      : r.state === "substituted"
                        ? "text-amber-400/80 underline decoration-wavy decoration-amber-400/40 underline-offset-4"
                        : r.state === "skipped"
                          ? "text-red-400/45 line-through"
                          : r.state === "uncertain"
                            ? "text-soft-gray/45 underline decoration-dotted decoration-white/30 underline-offset-4"
                            : "text-white/75";
                  const title = [
                    ms.length ? `${likely ? "Likely" : "Possible"} ${kinds} on this word` : "",
                    r.state === "read" ? (ms.length ? "" : "Read") : r.state === "substituted" ? `Read as “${heard}”` : r.state === "skipped" ? "Skipped" : r.state === "uncertain" ? "Not heard" : "Not reached",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <span key={`${i}-${word}`} className={`inline-block rounded px-0.5 transition-colors duration-200 cursor-help ${cls}`} title={title}>
                      {word}
                    </span>
                  );
                }
                const detail = scriptReview.details[i];
                const isDisfluent =
                  detail?.disfluency && detail.disfluency !== "filler";
                const isMatched = detail?.state === "matched";
                const cls = isDisfluent
                  ? "underline decoration-2 decoration-purple-400 underline-offset-4 bg-[#BD8CFF]/10 text-[#BD8CFF]/90"
                  : isMatched
                    ? "text-[#4ADE80]/85"
                    : "text-white/75";
                return (
                  <span
                    key={`${i}-${word}`}
                    className={`inline-block rounded px-0.5 transition-colors duration-200 cursor-help ${cls}`}
                    title={
                      isDisfluent
                        ? `Detected disfluency · ${detail.disfluency} (on this script word)`
                        : isMatched
                          ? "Well said ✓"
                          : "Not read or skipped"
                    }
                  >
                    {word}
                  </span>
                );
              })}
            </div>

            {scriptFinal && (
              <p className="text-xs text-soft-gray mt-3" data-testid="script-deviations">
                Reading: {scriptFinal.alignment.deviations.skipped} skipped · {scriptFinal.alignment.deviations.substituted} read differently ·{" "}
                {scriptFinal.alignment.deviations.inserted} extra words. Stammers on script words:{" "}
                {scriptFinal.onWord.filter((x) => x.length).length}. Laid onto the script from{" "}
                {scriptFinal.fromPass ? "the verbatim pass" : "the live transcript"}.
              </p>
            )}

            <p className="text-caption text-soft-gray mt-2">
              The script is shown exactly as written. A purple word has a stammer Bolo noticed on it. Press its marker in Your Transcript below to say whether it happened.
            </p>
          </motion.div>
        )}

        {/* ── AFTER-SESSION TRANSCRIPT: one marker per moment ───────────
            The verbatim pass's verbatim words when there are any, else the
            SAVED live transcript; every moment (lib/sessionMoments) is one
            marker on its word or in its gap. */}
        {(transcriptTokens.length > 0 || reviewWordList.length > 0) && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.31 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <div className="flex items-center gap-2 mb-3">
              <MessageSquare className="w-4 h-4 text-neon-purple" />
              <h3 className="font-heading text-sm font-semibold text-white">
                Your Transcript
              </h3>
              <span className="ml-auto text-[10px] text-soft-gray/50">
                {passResult
                  ? `verbatim pass (${passResult.provider === "elevenlabs" ? "ElevenLabs" : "AssemblyAI"}) · ${reviewWordList.length} words`
                  : `${transcriptTokens.length} tokens · same as live`}
                {reviewListEvents.length > 0 && (
                  <span className="text-soft-gray" data-testid="answered-count">
                    {" "}· {answeredCount} of {reviewListEvents.length} answered
                  </span>
                )}
              </span>
            </div>


            {/* Legend: state in text and line style, never colour alone */}
            <div className="flex flex-wrap gap-1.5 mb-3 text-[10px] text-soft-gray/70">
              <span className="px-2 py-0.5 rounded-full bg-white/5">one marker per moment, named in text</span>
              <span className="px-2 py-0.5 rounded-full bg-white/5"><span className="border-b-2 border-solid border-current">solid</span> = likely</span>
              <span className="px-2 py-0.5 rounded-full bg-white/5"><span className="border-b-2 border-dashed border-current">dashed</span> "possible" = one signal only</span>
              <span className="px-2 py-0.5 rounded-full bg-white/5">✓ = you confirmed</span>
              <span className="px-2 py-0.5 rounded-full bg-white/5">blocks and pauses sit between words</span>
            </div>

            <div className="bg-white/5 rounded-xl p-4 max-h-80 overflow-y-auto">
              <MomentTranscript
                words={reviewWordList}
                moments={reviewMoments}
                statusOf={momentStatus}
                onAnswer={answerMoment}
                answerBlocked={!account ? "Sign in to save your answers." : null}
              />
            </div>

            {/* Structured disfluency data — saved, never lost */}
            {sessionDisfluencies.length > 0 && (
              <div className="mt-3 pt-3 border-t border-white/5">
                <p className="text-[10px] text-soft-gray/40 mb-2">
                  {sessionDisfluencies.length} disfluencies saved as structured
                  data (full word · first letter for stutter-like · full filler
                  word · type · timestamp · sentence).
                </p>
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                  {sessionDisfluencies.map((d: any, i: number) => (
                    <span
                      key={d.tokenId ?? i}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-mono"
                      style={{
                        color: d.type === "filler" ? "#FCD34D" : "#BD8CFF",
                        backgroundColor:
                          d.type === "filler"
                            ? "rgba(252,211,77,0.08)"
                            : "rgba(189,140,255,0.08)",
                        border: `1px solid ${
                          d.type === "filler"
                            ? "rgba(252,211,77,0.25)"
                            : "rgba(189,140,255,0.25)"
                        }`,
                      }}
                      title={`${d.type} · ${d.source} · ${d.timeMs}ms · sentence ${d.utterance}: ${d.sentence}`}
                    >
                      <span className="opacity-70">{d.type}</span>
                      <span className="font-semibold">"{d.word}"</span>
                      {d.firstLetter != null && (
                        <span className="opacity-50">/{d.firstLetter}/</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </motion.div>
        )}

        {/* ── Saving this session to the account failed (non-blocking) ─── */}
        {saveState?.status === "failed" && (
          <p
            role="status"
            className="text-xs text-amber-200 bg-amber-500/10 border border-amber-400/30 rounded-tile px-4 py-3 mb-8"
          >
            This session wasn't fully saved to your account ({saveState.error}).
            You can still review it here, but it may be gone after a reload and
            won't count toward your onsets or exercises.
          </p>
        )}

        {/* ── What Bolo noticed: confirm / dismiss each suggestion ─────── */}
        {reviewListEvents.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
            className="mb-8"
          >
            <EventReviewList
              events={reviewListEvents}
              onReview={handleReview}
              canSave={!!account}
              certaintyOf={certaintyOfEvent}
            />
          </motion.div>
        )}

        </div>

        {/* ── Sensor Data Section (Phase 1) ───────────────────── */}
        {isSensorOnly && sensorStats && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/20"
          >
            <div className="flex items-center gap-2 mb-4">
              <Radio className="w-4 h-4 text-neon-purple" />
              <h3 className="font-heading text-sm font-semibold text-white">
                Raw Sensor Data
              </h3>
              <span className="ml-auto text-[10px] text-soft-gray/50 font-mono">
                {sensorFrameCount.toLocaleString()} frames
              </span>
            </div>

            {/* Summary stats */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
              <div className="bg-white/5 rounded-xl p-3 text-center">
                <p className="text-lg font-bold font-mono text-emerald-300">
                  {sensorStats.avgRms.toFixed(4)}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Avg RMS
                </p>
              </div>
              <div className="bg-white/5 rounded-xl p-3 text-center">
                <p className="text-lg font-bold font-mono text-blue-300">
                  {sensorStats.avgZcr.toFixed(4)}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Avg ZCR
                </p>
              </div>
              <div className="bg-white/5 rounded-xl p-3 text-center">
                <p className="text-lg font-bold font-mono text-red-300">
                  {sensorStats.peakRms.toFixed(4)}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Peak RMS
                </p>
              </div>
              <div className="bg-white/5 rounded-xl p-3 text-center">
                <p className="text-lg font-bold font-mono text-amber-300">
                  {sensorStats.peakDeltaEnergy.toFixed(4)}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Peak Δ Energy
                </p>
              </div>
            </div>

            {/* Duration */}
            <div className="flex items-center gap-4 text-[10px] text-soft-gray/60">
              <span className="flex items-center gap-1">
                <Activity className="w-3 h-3" />
                Duration: {sensorDuration.toFixed(1)}s
              </span>
              <span className="w-px h-3 bg-white/10" />
              <span>Frame rate: ~{(sensorFrameCount / Math.max(1, sensorDuration)).toFixed(0)} fps</span>
              <span className="w-px h-3 bg-white/10" />
              <span>Session: {sensorSession?.sessionId ?? "—"}</span>
            </div>

            {/* Note for Prompt 2 */}
            <div className="mt-4 pt-3 border-t border-white/5">
              <p className="text-[10px] text-soft-gray/40 italic">
                Sensor buffer ready for Prompt 2 analysis pipeline.
                Contains {sensorFrameCount.toLocaleString()} ordered frames
                from {sensorSession?.frames[0]?.timestamp.toFixed(1) ?? "0"}s
                to {sensorDuration.toFixed(1)}s.
              </p>
            </div>
          </motion.div>
        )}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="flex items-center justify-center gap-8 md:gap-12 mb-10"
        >
          {scorable ? (
            <>
              <ScoreRing value={overallScore} label="Overall" radius={40} strokeWidth={5} />
              <ScoreRing value={clarityScore} label="Clarity" radius={32} strokeWidth={4} />
              <ScoreRing value={fluencyScore} label="Fluency" radius={32} strokeWidth={4} />
            </>
          ) : (
            <div
              className="glass rounded-2xl px-6 py-5 max-w-md text-center"
              role="status"
              data-testid="no-score"
            >
              <p className="font-heading text-3xl font-bold text-white/80 mb-1" aria-hidden>
                —
              </p>
              <p className="text-sm text-white font-medium mb-1">No score for this session</p>
              <p className="text-xs text-soft-gray/70 leading-relaxed">
                {totalWords === 0
                  ? "Bolo didn't receive any transcribed words, so there is nothing fair to score. If you were speaking, the transcription service may not have connected."
                  : `Bolo heard only ${totalWords} word${totalWords === 1 ? "" : "s"} — speak a little longer for a score.`}
              </p>
            </div>
          )}
        </motion.div>

        {/* Stats Grid */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-8"
        >
          <StatCard
            label="Total Words"
            value={totalWords.toLocaleString()}
            icon={MessageSquare}
            color="#BD8CFF"
          />
          <StatCard
            label="Disfluencies"
            value={disfluentWords}
            icon={BarChart3}
            color="#FF6B6B"
          />
          <StatCard
            label="Disfluency Rate"
            value={`${disfluencyRate}%`}
            icon={Brain}
            color="#FBBF24"
          />
          <StatCard
            label="Longest Phrase"
            value={`${longestPhrase} words`}
            icon={Lightbulb}
            color="#22D3EE"
          />
        </motion.div>

        {/* Additional Stats */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.25 }}
          className="grid grid-cols-2 gap-3 mb-8"
        >
          <StatCard
            label="Stutters"
            value={stutters}
            icon={Zap}
            color="#F87171"
          />
          <StatCard
            label="Stammers"
            value={stammers}
            icon={Zap}
            color="#BD8CFF"
          />
          <StatCard
            label="Avg Words per Burst"
            value={avgWordsPerBurst}
            icon={Zap}
            color="#6D56FF"
          />
          <StatCard
            label="Top Filler Word"
            value={topFiller === "none" ? "None — great!" : `"${topFiller}"`}
            icon={MessageSquare}
            color={topFiller === "none" ? "#34D399" : "#FBBF24"}
          />
        </motion.div>

        {/* Pause Summary */}
        {pauseStats.total > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.27 }}
            className="glass rounded-2xl p-5 mb-8"
          >
            <h3 className="font-heading text-sm font-semibold text-white mb-3 flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-soft-gray" />
              Pause Analysis
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="text-center">
                <p className="text-lg font-bold font-mono text-white">
                  {pauseStats.total}
                </p>
                <p className="text-[10px] text-soft-gray/50">Total Pauses</p>
              </div>
              <div className="text-center">
                <p className="text-lg font-bold font-mono text-blue-400">
                  {pauseStats.thinking}
                </p>
                <p className="text-[10px] text-soft-gray/50">Thinking</p>
              </div>
              <div className="text-center">
                <p className="text-lg font-bold font-mono text-amber-400">
                  {pauseStats.awkward}
                </p>
                <p className="text-[10px] text-soft-gray/50">Awkward</p>
              </div>
              <div className="text-center">
                <p className="text-lg font-bold font-mono text-orange-400">
                  {pauseStats.severe}
                </p>
                <p className="text-[10px] text-soft-gray/50">Severe</p>
              </div>
            </div>
            <div className="flex items-center justify-center gap-4 mt-3 text-[10px] text-soft-gray/60">
              <span>Avg {(pauseStats.avgMs / 1000).toFixed(1)}s</span>
              <span className="w-px h-3 bg-white/10" />
              <span>Longest {(pauseStats.longestMs / 1000).toFixed(1)}s</span>
              <span className="w-px h-3 bg-white/10" />
              <span>Total {(pauseStats.totalMs / 1000).toFixed(1)}s hesitation</span>
            </div>
          </motion.div>
        )}

        {/* Speaking Pace */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.28 }}
          className="glass rounded-2xl p-5 mb-8"
        >
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-heading text-sm font-semibold text-white flex items-center gap-2">
              <Gauge className="w-4 h-4 text-soft-gray" />
              Speaking Pace
            </h3>
            <span
              className="text-lg font-bold font-mono"
              style={{ color: PACE_COLORS[paceZone] }}
            >
              {wpm > 0 ? `${wpm} WPM` : "—"}
            </span>
          </div>

          {/* Pace axis: red → orange → yellow → green(120–160) → … */}
          <div className="relative h-2.5 rounded-full overflow-hidden bg-white/5 mb-2">
            <div className="absolute inset-0 flex">
              {PACE_SEGMENTS.map((seg, i) => {
                const widthPct = ((seg.max - seg.min) / 300) * 100;
                return (
                  <div
                    key={i}
                    className="h-full opacity-60"
                    style={{
                      width: `${widthPct}%`,
                      backgroundColor: seg.color,
                      marginLeft: i === 0 ? 0 : undefined,
                    }}
                  />
                );
              })}
            </div>
            {/* Marker for the 120–160 target band */}
            <div
              className="absolute inset-y-0 w-0.5 bg-white/70"
              style={{ left: `${(120 / 300) * 100}%` }}
            />
            <div
              className="absolute inset-y-0 w-0.5 bg-white/70"
              style={{ left: `${(160 / 300) * 100}%` }}
            />
            {/* Current WPM marker */}
            {wpm > 0 && (
              <div
                className="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 shadow-lg transition-all duration-500"
                style={{
                  borderColor: PACE_COLORS[paceZone],
                  left: `calc(${pacePositionPct}% - 7px)`,
                }}
              />
            )}
          </div>
          <p className="text-xs text-soft-gray/70 leading-relaxed">
            {paceLabel ||
              (wpm >= 120 && wpm <= 160
                ? "Great pace — inside the 120–160 WPM target band."
                : "Keep talking — pace updates as you go.")}
          </p>
        </motion.div>

        {/* Pace Engine Report (shared engine — same in every mode) */}
        {paceReport && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.29 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <h3 className="font-heading text-sm font-semibold text-white mb-4 flex items-center gap-2">
              <Gauge className="w-4 h-4 text-neon-purple" />
              Pacing Analysis
            </h3>

            {/* Clarity + Consistency */}
            <div className="grid grid-cols-2 gap-3 mb-4">
              <div className="glass-subtle rounded-xl p-3 text-center">
                <p className="text-2xl font-heading font-bold text-emerald-300">
                  {paceReportClarity}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Pace Clarity
                </p>
              </div>
              <div className="glass-subtle rounded-xl p-3 text-center">
                <p className="text-2xl font-heading font-bold text-electric-violet">
                  {paceReportConsistency}
                </p>
                <p className="text-[9px] text-soft-gray/50 mt-0.5 uppercase tracking-wide">
                  Consistency
                </p>
              </div>
            </div>

            {/* Pause summary chips */}
            {paceReportPauseSummary && (
              <div className="flex flex-wrap gap-1.5 mb-4">
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-400/10 text-amber-300/80">
                  {paceReportPauseSummary.totalAwkward} awkward
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-orange-400/10 text-orange-300/80">
                  {paceReportPauseSummary.totalSevere} severe
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-[#F59E0B]/10 text-[#F59E0B]/80">
                  {paceReportPauseSummary.totalHesitationSequences} hesitation clusters
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/5 text-soft-gray/70">
                  longest {(paceReportPauseSummary.longestHesitationMs / 1000).toFixed(1)}s
                </span>
              </div>
            )}

            {/* Labels */}
            {paceReportLabels && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-4">
                <div className="glass-subtle rounded-lg px-3 py-2">
                  <p className="text-[9px] text-soft-gray/50 uppercase tracking-wide">Pace</p>
                  <p className="text-xs text-white font-medium mt-0.5">{paceReportLabels.pace}</p>
                </div>
                <div className="glass-subtle rounded-lg px-3 py-2">
                  <p className="text-[9px] text-soft-gray/50 uppercase tracking-wide">Pauses</p>
                  <p className="text-xs text-white font-medium mt-0.5">{paceReportLabels.pause}</p>
                </div>
                <div className="glass-subtle rounded-lg px-3 py-2">
                  <p className="text-[9px] text-soft-gray/50 uppercase tracking-wide">Trend</p>
                  <p className="text-xs text-white font-medium mt-0.5">{paceReportLabels.trend}</p>
                </div>
              </div>
            )}

            {/* Human explanation */}
            {paceReportExplanation && (
              <p className="text-xs text-soft-gray/70 leading-relaxed">
                {paceReportExplanation}
              </p>
            )}
          </motion.div>
        )}

        {/* Why the score moved */}
        {reasons.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.32 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <h3 className="font-heading text-sm font-semibold text-white mb-3 flex items-center gap-2">
              <Brain className="w-4 h-4 text-neon-purple" />
              Why These Scores
            </h3>
            <ul className="space-y-2">
              {reasons.map((r, i) => (
                <li
                  key={i}
                  className="flex items-start gap-2 text-sm text-soft-gray leading-relaxed"
                >
                  <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-neon-purple/70 shrink-0" />
                  {r}
                </li>
              ))}
            </ul>
          </motion.div>
        )}

        {/* Filler Word Breakdown */}
        {Object.keys(fillerWords).length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
            className="glass rounded-2xl p-5 mb-8"
          >
            <h3 className="font-heading text-sm font-semibold text-white mb-3 flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-soft-gray" />
              Filler Word Breakdown
            </h3>
            <div className="space-y-2">
              {Object.entries(fillerWords)
                .sort(([, a], [, b]) => b - a)
                .slice(0, 6)
                .map(([word, count]) => {
                  const maxCount = Math.max(
                    ...Object.values(fillerWords),
                    1
                  );
                  const pct = (count / maxCount) * 100;
                  return (
                    <div
                      key={word}
                      className="flex items-center gap-3 text-sm"
                    >
                      <span className="w-16 text-right text-soft-gray/60 font-mono text-xs">
                        x{count}
                      </span>
                      <span className="w-20 text-white/80 font-medium">
                        "{word}"
                      </span>
                      <div className="flex-1 h-2 rounded-full bg-white/5 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-neon-purple to-electric-violet transition-all duration-500"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
            </div>
          </motion.div>
        )}

        {/* ── COMMON ONSETS → PERSONALIZED EXERCISES ──────────────────
               Built from the user's EXISTING saved onset-letter data (the
               same records as the manual-annotation review). The button
               opens the universal training system — available after Free
               Speech, Script Mode AND Closer Mode. */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
        >
          <div className="flex items-center gap-2 mb-3">
            <Type className="w-4 h-4 text-neon-purple" />
            <h3 className="font-heading text-sm font-semibold text-white">
              Common Onsets
            </h3>
            <span className="ml-auto text-[10px] text-soft-gray/50">
              from your saved sessions
            </span>
          </div>

          {onsetHistory.length > 0 ? (
            <div className="flex flex-wrap gap-2 mb-5">
              {onsetHistory.slice(0, 6).map((o) => (
                <span
                  key={o.letter}
                  className="inline-flex items-center gap-2 rounded-xl px-3 py-2 bg-white/5 border border-neon-purple/20"
                >
                  <span className="font-heading text-lg font-bold text-neon-purple">
                    {o.letter.toUpperCase()}
                  </span>
                  <span className="text-[10px] text-soft-gray/60">
                    {o.count} occurrence{o.count === 1 ? "" : "s"}
                  </span>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-soft-gray/60 mb-5">
              BOLO builds your onset profile as you complete speech sessions —
              your most frequent starting sounds will appear here.
            </p>
          )}

          <button
            onClick={() =>
              navigate("/training", {
                state: {
                  mode: sessionMode,
                  sessionId,
                  wpm,
                  paceZone,
                  paceConsistency: paceReport?.pacingConsistency ?? null,
                  pauses: pauseStats,
                  onsets: onsetHistory,
                  fillers: fillerWords,
                },
              })
            }
            className="w-full inline-flex items-center justify-center gap-2 font-heading font-semibold text-white bg-gradient-to-r from-electric-violet to-neon-purple hover:brightness-110 px-6 py-4 rounded-2xl transition-all duration-200 active:scale-[0.97] neon-glow cursor-pointer"
          >
            GET PERSONALIZED EXERCISES
            <Sparkles className="w-4 h-4" />
          </button>
          <p className="text-center text-[10px] text-soft-gray/50 mt-2.5">
            BOLO matches your recorded onsets, fillers and pace to a curated
            exercise library — no AI-generated drills, just targeted practice.
          </p>
        </motion.div>

        {/* ── Manual Marker Review + Annotation (post-session) ────────── */}
        {/* The user reviews every MARKER dropped during the session and
            selects the actual word(s) to confirm as OFFICIAL disfluencies
            (source "manual") — the same event model as automatic detection,
            persisted to the authenticated user's account. */}
        {(markers.length > 0 || officialEvents.length > 0) && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.31 }}
            className="mb-8"
          >
            <ManualAnnotationPanel
              tokens={transcriptTokens}
              markers={markers}
              sessionId={sessionId ?? ""}
              account={account}
              existingEvents={officialEvents}
              onAnnotated={handleAnnotated}
            />
          </motion.div>
        )}

        {/* ── Annotated Transcript (review) ─────────────────── */}
        {hasAnnotatedTranscript && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.32 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <div className="flex items-center gap-2 mb-3">
              <MessageSquare className="w-4 h-4 text-neon-purple" />
              <h3 className="font-heading text-sm font-semibold text-white">
                Annotated Transcript
              </h3>
              <span className="ml-auto text-[10px] text-soft-gray/50">
                {taggedWords.length} words
              </span>
            </div>

            {/* Legend */}
            {Object.keys(tagCounts).length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-3">
                {Object.entries(tagCounts).map(([tag, count]) => (
                  <span
                    key={tag}
                    className={`text-[10px] px-2 py-0.5 rounded-full ${TAG_STYLES[tag] ?? "text-soft-gray/60 bg-white/5"}`}
                  >
                    {TAG_LABELS[tag] ?? tag}: {count}
                  </span>
                ))}
              </div>
            )}

            {/* Reconstructed annotated transcript */}
            <div className="bg-white/5 rounded-xl p-4 max-h-64 overflow-y-auto leading-relaxed text-sm">
              {annotatedItems.length === 0 ? (
                <p className="text-xs text-soft-gray/50">
                  No annotated words yet — complete a session to see your
                  color-coded transcript.
                </p>
              ) : (
                <p className="text-white/80 leading-relaxed">
                  {annotatedItems.map((item, i) =>
                    item.kind === "pause" ? (
                      <span
                        key={`p-${i}`}
                        className="inline-flex items-center gap-1 mx-1 rounded px-1.5 py-0.5 text-[10px] font-mono align-middle"
                        style={{
                          color: item.event.colorToken,
                          backgroundColor: `${item.event.colorToken}18`,
                          border: `1px solid ${item.event.colorToken}30`,
                        }}
                        title={item.event.reason.join(" ")}
                      >
                        {PAUSE_LABELS[item.event.type] ?? "·"}
                        {(item.event.durationMs / 1000).toFixed(1)}s
                      </span>
                    ) : item.kind === "recovered" ? (
                      <StutterSpan key={`r-${item.rec.id}`} annotation={item.rec} />
                    ) : (
                      <span
                        key={`w-${i}`}
                        className="inline-flex items-center gap-1 align-middle mr-1"
                      >
                        {item.recovered && (
                          <StutterSpan annotation={item.recovered} className="mr-0.5" />
                        )}
                        <span
                          className={`inline-block rounded px-1 transition-colors ${
                            item.tag && visibleTagForWord(item, scored, reviewWords)
                              ? `${TAG_STYLES[item.tag] ?? ""} underline decoration-dotted underline-offset-2`
                              : ""
                          }`}
                          title={item.tag ? TAG_LABELS[item.tag] : undefined}
                        >
                          {item.word}
                        </span>
                        {item.events && item.events.length > 0 && (
                          <span className="inline-flex items-center gap-0.5">
                            {item.events.map((evt) => (
                              <FeedChip key={evt.id} event={evt} />
                            ))}
                          </span>
                        )}
                      </span>
                    )
                  )}
                </p>
              )}
            </div>

            <p className="text-[10px] text-soft-gray/40 mt-3">
              Colored words = detected disfluency (filler, block, repetition,
              prolongation, stutter, stammer). Badges = pauses with duration.
            </p>
          </motion.div>
        )}

        {/* ── Confidence Timeline ─────────────────────────── */}
        {confidenceTimeline.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.34 }}
            className="glass rounded-2xl p-5 mb-8 border border-neon-purple/10"
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-heading text-sm font-semibold text-white flex items-center gap-2">
                <Activity className="w-4 h-4 text-neon-purple" />
                Confidence Timeline
              </h3>
              <span className="text-xs text-soft-gray/50">
                Avg{" "}
                <span className="font-mono font-semibold text-white">
                  {Math.round(avgConfidence * 100)}%
                </span>
              </span>
            </div>

            <div className="flex items-end gap-1 h-24 mb-2">
              {confidenceTimeline.map((point, i) => {
                const heightPct = point.value === null ? 4 : Math.max(6, point.value);
                const color =
                  point.value === null
                    ? "rgba(255,255,255,0.08)"
                    : point.value >= 80
                      ? "#34D399"
                      : point.value >= 60
                        ? "#FBBF24"
                        : "#F87171";
                return (
                  <div
                    key={i}
                    className="flex-1 flex flex-col items-center justify-end gap-1 min-w-0"
                    title={point.value === null ? "No speech" : `${point.value}% confidence`}
                  >
                    <div
                      className="w-full rounded-t transition-all duration-500"
                      style={{
                        height: `${heightPct}%`,
                        backgroundColor: color,
                        opacity: 0.9,
                      }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="flex justify-between text-[9px] text-soft-gray/40">
              <span>0s</span>
              <span>Speech confidence over time (2s buckets)</span>
              <span>~{Math.max(...confidenceTimeline.map((p) => p.t + 2))}s</span>
            </div>
          </motion.div>
        )}

        {/* ── Evidence Fusion Review ─────────────────────────── */}
        <EvidenceReviewPanel scored={scored} />

        {/* Coach's Note */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.35 }}
          className="glass-strong rounded-2xl p-5 mb-8 border border-neon-purple/10"
        >
          <div className="flex items-center gap-2 mb-3">
            <Lightbulb className="w-4 h-4 text-amber-400" />
            <h3 className="font-heading text-sm font-semibold text-white">
              Coach's Note
            </h3>
          </div>
          <p className="text-sm text-soft-gray leading-relaxed">
            {getCoachNote()}
          </p>
        </motion.div>

        {/* Action buttons */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
          className="flex flex-col sm:flex-row gap-3 justify-center"
        >
          <button
            onClick={() => navigate("/session")}
            className="flex items-center justify-center gap-1.5 bg-primary hover:bg-primary-hover text-white text-sm font-medium px-6 py-3 rounded-xl transition-all duration-200 active:scale-[0.97] cursor-pointer"
          >
            Practice Again
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => navigate("/dashboard")}
            className="flex items-center justify-center gap-1.5 glass text-soft-gray hover:text-white text-sm font-medium px-6 py-3 rounded-xl transition-all duration-200 active:scale-[0.97] cursor-pointer"
          >
            Go to Dashboard
          </button>
        </motion.div>
      </main>
    </div>
  );
}