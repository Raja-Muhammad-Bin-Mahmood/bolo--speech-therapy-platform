/**
 * BOLO — RecordingSession (Free Practice)
 *
 * The full Practice Screen + Review flow:
 *   1. Pick a topic → recording starts immediately
 *   2. Mic → AudioWorklet DSP lane (frame classification) + Speechmatics live transcription
 *   3. Live rendering:
 *      - rolling neon countdown (Apple-clock style digits) in the center
 *      - a voice-reactive pill-bar waveform just above the timer
 *      - a live Pace rating on the left
 *      - glowing mic button at the bottom center (tap to stop)
 *      - color-coded live transcript (stutters / stammers / blocks / repetitions /
 *        prolongations / fillers) with inline pause badges
 *      - a live detection feed (each stutter, stammer, block, pause as it fires)
 *      - live score, pace (WPM) and counters
 *   4. Stop → Analyzing overlay → full annotated review on /analysis
 */

import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  Sparkles,
  AlertTriangle,
  RotateCcw,
  BarChart3,
  Flag,
} from "lucide-react";
import Navbar from "../components/Navbar";
import TopicDrum from "../components/TopicDrum";
import TranscriptionChunks from "../components/TranscriptionChunks";
import PillBarsWaveform from "../components/PillBarsWaveform";
import NeonTimer from "../components/NeonTimer";
import PaceMeter from "../components/PaceMeter";
import RecordButton from "../components/RecordButton";
import SensorSidebar from "../components/SensorSidebar";
import TelemetryPanel from "../components/TelemetryPanel";
import ReplayBar from "../components/debug/ReplayBar";
import { isDebugUI } from "../lib/debugFlags";
import { useAudioCapture } from "../hooks/useAudioCapture";
import { useAnalyserSensor } from "../hooks/useAnalyserSensor";
import { useSpeechmaticsWS } from "../hooks/useSpeechmaticsWS";
import type { TranscriptChunk } from "../hooks/useSpeechmaticsWS";
import { useDeepgramWS } from "../hooks/useDeepgramWS";
import { useTranscriptReconciler } from "../hooks/useTranscriptReconciler";
import { useSessionDisfluencies } from "../hooks/useSessionDisfluencies";
import type { TranscriptToken } from "../lib/transcriptTokens";
import {
  useAcousticAnalysis,
  type AcousticEventType,
} from "../hooks/useAcousticAnalysis";
import {
  useSessionAnalysis,
  buildTimeline,
  finalizeSessionScore,
} from "../hooks/useSessionAnalysis";
import { usePaceEngine, usePaceSnapshot } from "../hooks/usePaceEngine";
import { useEventEngine } from "../hooks/useEventEngine";
import { useLiveEvidenceFusion } from "../hooks/useEvidenceFusion";
import { useAuth } from "../context/AuthContext";
import { toFeedEvents } from "../lib/feedEvents";
import { mergeAcousticEvents } from "../lib/mergeAcousticEvents";
import { diagBanner } from "../lib/diagnosticLog";
import {
  persistSessionDisfluencies,
  type SessionDisfluencySnapshot,
} from "../lib/sessionDisfluencies";
import {
  makeMarkerId,
  persistMarkers,
  persistEvents,
  type OfficialDisfluencyEvent,
  type SessionMarker,
  type UserAccount,
} from "../lib/manualAnnotations";
import { trackSessionSave } from "../lib/sessionSaveStatus";
import * as rec from "../lib/debug/recorder";
import * as sessionAudio from "../lib/sessionAudio";
import { transcriptionStatusText, waitForFinals } from "../lib/finishLanes";
import { momentsFromSession } from "../lib/sessionMoments";
import { useRecPipelineTaps } from "../lib/debug/useRecorderTaps";

type Phase = "topic" | "recording" | "processing";

// ─── Acoustic event display vocabulary (shared with TranscriptionChunks) ──

const ACOUSTIC_LABELS: Record<AcousticEventType, string> = {
  block: "Block",
  repetition: "Repeat",
  prolongation: "Prolong",
  stutter: "Stutter",
  stammer: "Stammer",
  fragment: "Fragment",
};

const ACOUSTIC_COLORS: Record<AcousticEventType, string> = {
  block: "#FDBA74",
  repetition: "#FCA5A5",
  prolongation: "#F9A8D4",
  stutter: "#F87171",
  stammer: "#BD8CFF",
  fragment: "#A3A3B5",
};

interface TickerItem {
  key: string;
  t: number;
  label: string;
  durMs: number;
  color: string;
  /** Structured token state — the feed renders CONFIRMED events immediately
   *  (even before the transcript resolves); candidates stay diagnostic. */
  confirmed?: boolean;
  resolving?: boolean;
  source?: string;
}

export default function RecordingSession() {
  const navigate = useNavigate();
  const { user, isLocal, saveSessionData } = useAuth();
  // Raw sensor telemetry is a developer tool (?debug=1), not user feedback.
  const [debugUI] = useState(() => isDebugUI());

  const [phase, setPhase] = useState<Phase>("topic");
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [micFailed, setMicFailed] = useState(false);
  const finishLockRef = useRef(false);
  /** Stop pressed: waiting for the last finals (Phase 2). */
  const stoppingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const resultRef = useRef<{
    score: number;
    stutters: number;
    stammers: number;
    pauses: number;
  } | null>(null);

  // ── Manual markers (SPACE / MARKER button) ──────────────────────────
  // Markers are timestamped placeholders ("come back and annotate this"),
  // NOT disfluencies. They live in state during the session and are
  // persisted to the authenticated user's account at session end.
  const [markers, setMarkers] = useState<SessionMarker[]>([]);
  const markersRef = useRef<SessionMarker[]>([]);
  const sessionIdRef = useRef<string>(`session-${Date.now().toString(36)}`);
  const userRef = useRef<UserAccount | null>(null);
  useEffect(() => {
    if (!user) return;
    userRef.current = { id: user.id, isLocal };
  }, [user, isLocal]);

  // ── Detection pipeline ──────────────────────────────────────────────
  const audio = useAudioCapture();
  const ws = useSpeechmaticsWS();
  const acoustic = useAcousticAnalysis(audio.getAnalyser, isRecording);
  // RMS / ZCR / ΔEnergy lane — same shared analyser, drives stutter/stammer
  const sensor = useAnalyserSensor(audio.getAnalyser, isRecording);

  // ── Combined acoustic lane (worklet DSP + RMS/ZCR sensor) ──────────
  // ONE shared event pool — merged, deduped, corroboration-tagged by the
  // shared helper. EVERY surface below (live metrics, feed, transcript,
  // review) reads from this single pool so they always agree.
  const allAcoustic = useMemo(
    () => mergeAcousticEvents(acoustic.events, sensor.events),
    [acoustic.events, sensor.events]
  );

  // Deepgram is the PRIMARY live transcription engine. It consumes the SAME
  // PCM as Speechmatics (no second mic stream) and gets the shared analyser
  // so its block detection can use the BOLO RMS isSpeaking gate. It also
  // receives the shared acoustic/DSP event pool for corroboration when
  // Deepgram already normalized a phonetic stutter away ("ssssslap"→"slap").
  const dg = useDeepgramWS({
    getAnalyser: audio.getAnalyser,
    getSampleRate: audio.getSampleRate,
    acousticEvents: allAcoustic,
  });

  // ── Analysis over the PRIMARY (Deepgram) transcript ────────────────
  // Deepgram FINAL words are the source of truth for scoring/pacing; if
  // Deepgram is silent, Speechmatics finals fill the gaps (fallback).
  const dgFinalChunks = useMemo(() => {
    const finals: TranscriptChunk[] = [];
    const dgSorted = [...dg.finals].sort((a, b) => a.startTimeMs - b.startTimeMs);
    let curUtterance = 0;
    dgSorted.forEach((w: (typeof dg.finals)[number], i) => {
      const startSec = w.startTimeMs / 1000;
      const endSec = w.endTimeMs / 1000;
      // New utterance when there's a >1.5s gap from the previous word end.
      if (i > 0 && startSec - dgSorted[i - 1].endTimeMs / 1000 > 1.5) {
        curUtterance += 1;
      }
      finals.push({
        text: w.word,
        isFinal: true,
        isPartial: false,
        words: [
          {
            word: w.word,
            startTime: startSec,
            endTime: endSec,
            confidence: w.confidence,
          },
        ],
        utterance: curUtterance,
        startTime: startSec,
        endTime: endSec,
      });
    });
    return finals;
  }, [dg.finals]);

  // Merge SM finals into the SAME timeline when they DON'T collide with a
  // Deepgram word (fallback only — Deepgram wins overlapping slots).
  const mergedFinalChunks = useMemo(() => {
    const smFinals = ws.transcripts.filter((c) => c.isFinal);
    if (dgFinalChunks.length === 0) return smFinals;
    const dgSpans = dgFinalChunks.flatMap((c) =>
      c.words.map((w) => [w.startTime, w.endTime] as [number, number])
    );
    const merged = [...dgFinalChunks];
    for (const chunk of smFinals) {
      const words = chunk.words.filter((w) => {
        const s = w.startTime ?? 0;
        const e = w.endTime ?? s;
        const collides = dgSpans.some(
          ([ds, de]) => Math.min(e, de) - Math.max(s, ds) > 0.05
        );
        return !collides;
      });
      if (words.length > 0) {
        merged.push({ ...chunk, words });
      }
    }
    return merged.sort(
      (a, b) => (a.words[0]?.startTime ?? 0) - (b.words[0]?.startTime ?? 0)
    );
  }, [dgFinalChunks, ws.transcripts]);

  const analysis = useSessionAnalysis(mergedFinalChunks, allAcoustic);
  const pace = usePaceEngine();
  const paceSnapshot = usePaceSnapshot(pace.engine);

  // ── Stage 3: Event-centric recovery (OPEN event → hold → fallback worker).
  // Speechmatics stays the primary transcript; the engine ONLY recovers words
  // that Speechmatics normalized away (slap → sssssslap, boy → b-b-boy) and
  // stitches them in once with a badge — never raw phonetic text, never dupes.
  const recovery = useEventEngine({
    active: isRecording && ws.status === "connected",
    getStreamTime: audio.getStreamTime,
    setOnPcm: audio.setOnPcm,
    transcripts: ws.transcripts,
    events: allAcoustic,
  });
  // Speechmatics word keys the engine recovered locally first (hidden in the
  // transcript so a word never renders twice). Unioned with the Deepgram
  // reconciler's hidden keys below.
  const recoveryDuplicateKeys = useMemo(
    () => recovery.duplicateKeys,
    [recovery.duplicateKeys]
  );

  // ── Primary real-time transcription engine (Deepgram) ───────────────
  // Consumes the SAME PCM the Speechmatics socket consumes (no second mic
  // stream). EVERY final word (fluent + disfluent) fast-tracks into the
  // ONE live transcript via the temporal reconciler; disfluent ones are
  // locked and render with the purple underline immediately.
  // ALWAYS-ON (user rule): Deepgram connects + listens whenever recording
  // is active — it NEVER waits for Speechmatics to connect (or to fail),
  // and its tokens enter the ONE live transcript independently.
  // The reconciler therefore keys off `isRecording` alone (not ws.status):
  // Speechmatics words join the same token array as secondary/fallback
  // whenever they arrive and are evicted by a Deepgram token when they
  // collide. Gating this on Speechmatics would both delay Deepgram's
  // underlined word until SM connects AND wipe injected tokens if SM
  // dropped mid-session.
  const reconciler = useTranscriptReconciler({
    active: isRecording,
    transcripts: ws.transcripts,
    deepgramFinals: dg.finals,
  });
  // Speechmatics word keys the Deepgram lane replaced — unioned with the
  // recovery engine's keys so nothing renders twice.
  const mergedDuplicateKeys = useMemo(() => {
    const merged = new Set(recoveryDuplicateKeys);
    for (const k of reconciler.hiddenSpeechmaticsKeys) merged.add(k);
    return merged;
  }, [recoveryDuplicateKeys, reconciler.hiddenSpeechmaticsKeys]);

  // ── FINAL LIVE TRANSCRIPT SNAPSHOT (single source of truth) ──────────
  // Mirrors the reconciled token array into a ref while recording so
  // `finishSession` can capture the EXACT array that powered the live
  // transcript the moment the session ends — BEFORE the reconciler clears
  // it (it resets the moment `active` flips false). The after-session
  // screen is a RENDERING of this saved array, never a new transcript.
  const finalTokensRef = useRef<TranscriptToken[]>([]);
  const finalHiddenKeysRef = useRef<string[]>([]);
  useEffect(() => {
    if (isRecording) {
      finalTokensRef.current = reconciler.tokens;
      finalHiddenKeysRef.current = Array.from(mergedDuplicateKeys);
    }
  }, [isRecording, reconciler.tokens, mergedDuplicateKeys]);

  // Existing detector events in the Detection Feed vocabulary — the same
  // list the Detection Feed renders, mapped onto finalized transcript words.
  const feedEvents = useMemo(
    () => toFeedEvents(allAcoustic),
    [allAcoustic]
  );

  // ── Evidence Fusion Layer ────────────────────────────────────────────
  // Kept RUNNING for its side effects (dev-panel report + structured fusion
  // log), but the LIVE TRANSCRIPT no longer consumes its visibility gates.
  useLiveEvidenceFusion(ws.transcripts, allAcoustic, analysis.pauseEvents);

  // RAW word-tags for the live transcript (free-speech rule): ALWAYS SHOW
  // ALL TEXT — the tag map from session analysis passes straight through
  // with NO fusion visibility floor (no minVisibleScore /
  // minSingleSourceScore / 2-run-0.80 gating, no confidence-band/zHR/A
  // suppression). Every detector-tagged word renders with its tag.
  const rawWordTags = useMemo(() => analysis.wordTags, [analysis.wordTags]);

  // ── Structured session disfluency data (AFTER-SESSION DATA contract) ──
  // Grows DURING the live session from the SAME reconciled token array that
  // powers the live transcript (single source of truth). Every disfluency
  // the live view showed is saved here with its complete word + firstLetter
  // (stutter-like) or the ENTIRE filler word (fillers are NEVER reduced to
  // a first letter). `snapshot()` captures the final collection at session
  // end — BEFORE the reconciler clears — so nothing is lost.
  const disfluencyCollector = useSessionDisfluencies(
    reconciler.tokens,
    rawWordTags
  );

  // Debug recorder (dev + ?debug=1 only): every live list, diffed.
  useRecPipelineTaps({
    acoustic: acoustic.events,
    sensor: sensor.events,
    merged: allAcoustic,
    tokens: reconciler.tokens,
    wordTags: rawWordTags,
    pauses: analysis.pauseEvents,
    recovered: recovery.annotations,
  });

  // ── Insert marker at the current session time (SPACE / MARKER button) ──
  const insertMarker = useCallback(() => {
    if (!isRecording || finishLockRef.current) return;
    const nowSec = audio.getStreamTime();
    if (nowSec == null) return;
    const timeMs = Math.max(0, Math.round(nowSec * 1000));
    // Attach the nearest transcript token (position, not a word) when one
    // exists around the marker time — the after-session review anchor.
    const sorted = [...reconciler.tokens].sort(
      (a, b) => a.startTimeMs - b.startTimeMs
    );
    let nearest: TranscriptToken | null = null;
    let bestDist = Infinity;
    for (const t of sorted) {
      const dist = Math.abs(t.startTimeMs - timeMs);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = t;
      }
    }
    const marker: SessionMarker = {
      id: makeMarkerId(),
      sessionId: sessionIdRef.current,
      timeMs,
      tokenId: nearest && bestDist <= 4000 ? nearest.id : null,
      createdAt: new Date().toISOString(),
    };
    setMarkers((prev) => {
      const next = [...prev, marker];
      markersRef.current = next;
      return next;
    });
  }, [isRecording, audio, reconciler.tokens]);

  // ── Spacebar → insert marker (during the ACTIVE recording session only;
  //    never interferes with typing outside the session) ───────────────
  useEffect(() => {
    if (!isRecording) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      // Ignore when the user is typing in an input / textarea / contenteditable
      const el = e.target as HTMLElement | null;
      if (el) {
        const tag = el.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          el.isContentEditable ||
          el.closest("[contenteditable='true']")
        ) {
          return;
        }
      }
      e.preventDefault();
      insertMarker();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRecording, insertMarker]);

  // ── Fused event feed (stutter/stammer from A + B, deduped) ─────────
  const tickerItems = useMemo<TickerItem[]>(() => {
    const items: TickerItem[] = [];
    // The Detection Feed renders the SHARED merged pool (deduped, so a
    // single disfluency detected by both lanes shows once, not twice).
    // Feed and transcript are SEPARATE outputs: the feed shows a
    // confirmed event the moment the detector knows it is real, even
    // while its transcript word is still resolving (Speechmatics /
    // fallback). The transcript badge attaches later — never the reverse.
    for (const e of allAcoustic) {
      items.push({
        key: `a-${e.startTime}-${e.type}`,
        t: e.startTime,
        label: ACOUSTIC_LABELS[e.type] ?? e.type,
        durMs: e.durationMs,
        color: ACOUSTIC_COLORS[e.type] ?? "#8B93A7",
        // Detector-level confirmation: emission floor cleared. Preserved
        // candidates (fragment) stay unconfirmed — feed-only evidence.
        confirmed: e.type !== "fragment" && e.confidence >= 0.55,
        resolving: true,
        source: e.source,
      });
    }
    for (const p of analysis.pauseEvents) {
      if (!p.shouldColor) continue;
      items.push({
        key: `p-${p.id}`,
        t: p.startTime,
        label: p.type === "hesitation_sequence" ? "Hesitation" : "Pause",
        durMs: p.durationMs,
        color: p.colorToken,
        confirmed: true,
      });
    }
    return items.sort((a, b) => a.t - b.t).slice(-16).reverse();
  }, [allAcoustic, analysis.pauseEvents]);

  // Wire PCM → Speechmatics (+ the SAME audio → Deepgram; both lanes share
  // the one microphone stream and the one session clock).
  // Each chunk carries its sample position on the session audio clock; the
  // lanes keep audio until their socket is ready (lib/providerStream), and
  // the clock pins itself on the first captured sample.
  useEffect(() => {
    audio.setOnAudioData((buf, startSample) => {
      ws.sendAudio(buf, startSample);
      dg.sendAudio(buf, startSample);
      // kept in memory for the after-Stop closer listen (lib/sessionAudio)
      sessionAudio.push(buf, startSample, audio.getSampleRate());
    });
  }, [audio, ws.sendAudio, dg.sendAudio]);

  // Feed the shared pace engine live (words + pauses) — PRIMARY transcript
  useEffect(() => {
    pace.feedTranscripts(mergedFinalChunks);
  }, [mergedFinalChunks, pace]);
  useEffect(() => {
    pace.feedPauses(analysis.pauseEvents);
  }, [analysis.pauseEvents, pace]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      audio.stop();
      ws.disconnect();
      dg.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mic-denied detection: if the mic hasn't come up ~2.5s after start, surface it
  useEffect(() => {
    if (phase !== "recording") {
      setMicFailed(false);
      return;
    }
    const t = setTimeout(() => {
      if (!audio.isActive) setMicFailed(true);
    }, 2500);
    return () => clearTimeout(t);
  }, [phase, audio.isActive]);

  // ── Start: topic selected → mic + Speechmatics immediately ──────────
  const handleTopicSelect = useCallback(
    (topic: string) => {
      setSelectedTopic(topic);
      finishLockRef.current = false;
      // Fresh session: new session id, no markers carried over.
      sessionIdRef.current = `session-${Date.now().toString(36)}`;
      setMarkers([]);
      markersRef.current = [];
      pace.reset();
      setPhase("recording");
      setIsRecording(true);
      stoppingRef.current = false;
      setFinishing(false);
      rec.begin("free", sessionIdRef.current, { topic });
      audio.start();
      ws.connect();
      dg.connect();
      diagBanner("SESSION START — recording", {
        topic,
        ts: new Date().toISOString(),
        diag: "feature-level trace enabled (see [BOLO·diag] lines below)",
      });
    },
    [audio, ws, pace]
  );

  // ── Finish: capture everything, navigate to /analysis with the report ──
  const finishSession = useCallback(() => {
    if (finishLockRef.current) return;
    finishLockRef.current = true;
    setIsRecording(false);

    // Capture final data BEFORE the pipeline resets (acoustic events live in
    // a ref that clears when `active` flips false).
    // PRIMARY transcript = Deepgram finals (with SM fallback merged in).
    const smSnapshot = ws.snapshotTranscripts();
    const finalTranscripts =
      mergedFinalChunks.length > 0 ? mergedFinalChunks : smSnapshot;
    const finalAcoustic = acoustic.getEvents();
    // ── Fuse in the RMS/ZCR/ΔEnergy sensor events (stutter/stammer) ──
    // via the SAME shared merge the live view uses — the review payload
    // carries the identical deduped pool the feed/transcript showed.
    const sensorEvents = sensor.getEvents();
    const allAcoustic = mergeAcousticEvents(finalAcoustic, sensorEvents);
    const finalScore = finalizeSessionScore(finalTranscripts, allAcoustic);
    const paceReport = pace.finalize();
    const { taggedWords, segments, pauseEvents, wordTags } = buildTimeline(
      finalTranscripts,
      allAcoustic
    );

    // Confidence timeline — average word confidence per 2s bucket
    const lastEnd = taggedWords.length > 0
      ? Math.max(...taggedWords.map((w) => w.endTime))
      : 0;
    const bucket = 2;
    const buckets = Math.max(1, Math.ceil(lastEnd / bucket));
    const series = Array.from({ length: buckets }, () => ({ sum: 0, count: 0 }));
    for (const w of taggedWords) {
      const idx = Math.max(0, Math.min(buckets - 1, Math.floor(w.startTime / bucket)));
      series[idx].sum += w.confidence;
      series[idx].count++;
    }
    const confidenceTimeline = series.map((b, i) => ({
      t: i * bucket,
      value: b.count > 0 ? Math.round((b.sum / b.count) * 100) : null,
    }));

    // Filler breakdown
    const fillerCounts: Record<string, number> = {};
    for (const w of taggedWords) {
      if (w.tag !== "filler") continue;
      const key = w.word.toLowerCase().replace(/[^a-z]/g, "");
      if (!key) continue;
      fillerCounts[key] = (fillerCounts[key] ?? 0) + 1;
    }
    const topFiller =
      Object.entries(fillerCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ??
      "none";

    // Phrase bursts — split the word stream at flagged (scoreable) pauses
    const flaggedEnds = pauseEvents
      .filter((p) => p.shouldColor)
      .map((p) => p.endTime);
    let maxBurst = 0;
    let curBurst = 0;
    let pIdx = 0;
    for (const w of taggedWords) {
      while (
        pIdx < flaggedEnds.length &&
        w.startTime >= flaggedEnds[pIdx] - 0.005
      ) {
        maxBurst = Math.max(maxBurst, curBurst);
        curBurst = 0;
        pIdx++;
      }
      curBurst++;
    }
    maxBurst = Math.max(maxBurst, curBurst);
    const burstCount = flaggedEnds.length + (taggedWords.length > 0 ? 1 : 0);
    const avgWordsPerBurst =
      burstCount > 0
        ? Math.round((taggedWords.length / burstCount) * 10) / 10
        : 0;

    // ── Final recovery snapshot: carry annotations to the review screen ──
    const recoverySnapshot = recovery.annotations;

    // ── FINAL LIVE TRANSCRIPT + DISFLUENCY SNAPSHOT (single source of truth) ──
    // The after-session transcript is a RENDERING of this SAVED token array —
    // the EXACT array that powered the live transcript (same words, ordering,
    // disfluency tags, firstLetter metadata, timestamps, sentence grouping).
    // Captured BEFORE the reconciler clears so nothing is lost.
    const finalTokens = finalTokensRef.current;
    const finalHiddenKeys = finalHiddenKeysRef.current;
    // Structured session disfluency data: every disfluency the live view
    // showed — complete word + firstLetter (stutter-like) or the ENTIRE
    // filler word (fillers are NEVER reduced to a first letter).
    const finalDisfluencies = disfluencyCollector.snapshot();

    const stutters = finalScore.stutters;
    const stammers = finalScore.stammers;
    const disfluentWords = taggedWords.filter((w) => w.tag).length;

    resultRef.current = {
      score: finalScore.score,
      stutters,
      stammers,
      pauses: finalScore.pauses.total,
    };

    diagBanner("SESSION END — summary", {
      topic: selectedTopic,
      ts: new Date().toISOString(),
      words: finalTranscripts.reduce((n, c) => n + (c.isFinal ? c.words.length : 0), 0),
      detectorAEvents: finalAcoustic.map((e) => `${e.type}:${e.durationMs}ms@${e.startTime.toFixed(2)}`),
      sensorEvents: sensorEvents.map((e) => `${e.type}:${e.durationMs}ms@${e.startTime.toFixed(2)}`),
      mergedEvents: allAcoustic.map((e) => `${e.type}${e.corroborated ? "*" : ""}@${e.startTime.toFixed(2)}`),
      pauseEvents: pauseEvents.map((p) => `${p.type} ${p.durationMs}ms@${p.startTime.toFixed(2)}`),
      recoveryAnnotations: recoverySnapshot.map((r) => `${r.type}:"${r.recoveredText}"@${r.startTime.toFixed(2)}`),
      savedTranscriptTokens: finalTokens.length,
      savedDisfluencies: finalDisfluencies.map(
        (d) => `${d.type}:"${d.word}"(firstLetter=${d.firstLetter ?? "—"})@${d.timeMs}ms`
      ),
      stutters,
      stammers,
      score: finalScore.score,
    });

    // ── AFTER-SESSION DATA: persist the structured disfluency collection ──
    // Survives the live session end (localStorage) so later features (the
    // exercise system) can consume it — nothing is lost. The session id is
    // shared with the marker + manual-annotation persistence so everything
    // for one session keys on the SAME id.
    const sessionId = sessionIdRef.current;
    try {
      persistSessionDisfluencies({
        sessionId,
        topic: selectedTopic,
        recordedAt: new Date().toISOString(),
        items: finalDisfluencies,
      } satisfies SessionDisfluencySnapshot);
    } catch {
      // non-critical — history persistence is best-effort
    }

    // ── USER-LEVEL PERSISTENCE (markers + official disfluency events) ──
    // Markers and every official disfluency event (automatic from the live
    // session, manual from post-session annotation) are stored on the
    // authenticated user's account — never only in React state.
    // Markers: the session's own markers, persisted to the user account.
    const finalMarkers = markersRef.current.filter(
      (m) => m.sessionId === sessionId
    );
    const account = userRef.current;
    if (account) {
      const markersSaved = persistMarkers(account, finalMarkers);
      // OFFICIAL DISFLUENCY EVENTS — source "automatic": the live-detected
      // disfluencies from the structured collection. Manual annotations
      // (source "manual") are added later on the analysis screen with the
      // SAME event model and SAME persistence path.
      const automaticEvents: OfficialDisfluencyEvent[] = finalDisfluencies.map(
        (d) => ({
          id: d.tokenId ? `evt_${sessionId}_${d.tokenId}` : makeMarkerId(),
          sessionId,
          tokenId: d.tokenId,
          word: d.word,
          firstLetter: d.firstLetter,
          type: d.type,
          timeMs: d.timeMs,
          source: "automatic" as const,
          reviewStatus: "suggested" as const,
          utterance: d.utterance,
          sentence: d.sentence,
          createdAt: new Date().toISOString(),
        })
      );
      // Not awaited: the review screen shows the result (and reloads the
      // session's events once they are saved). See sessionSaveStatus.ts.
      void trackSessionSave(sessionId, [
        { label: "markers", result: markersSaved },
        { label: "detected moments", result: persistEvents(account, automaticEvents) },
      ]);
    }

    try {
      // A session with no transcribed speech isn't a practice result — it
      // must not drag down the average or extend the streak.
      if (finalScore.scorable) saveSessionData(finalScore.score);
    } catch {
      // non-critical — history persistence is best-effort
    }

    setPhase("processing");

    setTimeout(() => {
      const reviewState = {
          topic: selectedTopic,
          scorable: finalScore.scorable,
          clarityScore: Math.max(0, Math.round(100 - finalScore.clarityPenalty)),
          fluencyScore: Math.max(0, Math.round(100 - finalScore.fluencyPenalty)),
          overallScore: finalScore.score,
          totalWords: finalScore.totalWords,
          disfluentWords,
          disfluencyRate: finalScore.disfluencyRate,
          longestPhrase: maxBurst,
          avgWordsPerBurst,
          topFiller,
          fillerWords: fillerCounts,
          stutters,
          stammers,
          pauses: finalScore.pauses,
          wpm: finalScore.wpm,
          paceZone: finalScore.pace.zone,
          paceLabel: finalScore.pace.label,
          reasons: finalScore.reasons,
          paceReport,
          // ── Annotated review payload ──
          taggedWords,
          segments,
          wordTags: Array.from(wordTags.entries()),
          pauseEvents,
          confidenceTimeline,
          avgConfidence: finalScore.avgConfidence,
          // ── Existing detector events (feed + transcript must agree) ──
          acousticEvents: finalAcoustic,
          sensorEvents,
          // ── Recovery annotations (Stage 3) for the annotated review ──
          recoveredAnnotations: recoverySnapshot,
          // ── ONE MOMENT = ONE EVENT (Phase 2): every lane's report merged
          // per word or per gap, ids matching the live view (sessionMoments) ──
          moments: momentsFromSession({
            tokens: finalTokens,
            hiddenKeys: finalHiddenKeys,
            wordTags: wordTags.entries(),
            dspEvents: allAcoustic,
            pauseEvents,
          }),
          // ── AFTER-SESSION TRANSCRIPT (single source of truth) ──
          // The SAVED live transcript token array — the after-session screen
          // renders THIS, never a newly generated transcript.
          transcriptTokens: finalTokens,
          transcriptHiddenKeys: finalHiddenKeys,
          // ── AFTER-SESSION DISFLUENCY DATA ──
          // Structured session disfluencies (complete word + firstLetter /
          // full filler word + type + timestamp + source + sentence).
          sessionDisfluencies: finalDisfluencies,
          // ── MANUAL MARKERS (SPACE / MARKER button) ──
          // The session's own markers, carried to the after-session screen
          // where the user reviews them and annotates the transcript.
          sessionId,
          markers: finalMarkers,
      };
      rec.review(reviewState);
      void rec.end("stop");
      sessionAudio.seal(sessionId);
      navigate("/analysis", { state: reviewState });
    }, 900);
  }, [ws, acoustic, sensor, pace, selectedTopic, navigate, saveSessionData, recovery.annotations, mergedFinalChunks, disfluencyCollector]);

  // Stop: stop the mic, let both lanes send end-of-stream and deliver their
  // last finals (lib/finishLanes), THEN build the review from the newest
  // state. The live view stays up meanwhile with "Finishing…".
  const finishRef = useRef(finishSession);
  finishRef.current = finishSession;
  const wsFinish = ws.finish;
  const dgFinish = dg.finish;
  const stopAndFinish = useCallback(async () => {
    if (stoppingRef.current || finishLockRef.current) return;
    stoppingRef.current = true;
    rec.snapshotDom("live-at-stop");
    setFinishing(true);
    audio.stop();
    const t0 = performance.now();
    await waitForFinals([{ finish: wsFinish }, { finish: dgFinish }]);
    rec.log("finals.waited", { ms: Math.round(performance.now() - t0) });
    setFinishing(false);
    finishRef.current();
  }, [audio, wsFinish, dgFinish]);

  const handleStopRecording = stopAndFinish;
  const handleTimerComplete = stopAndFinish;

  const handleRetry = useCallback(() => {
    setMicFailed(false);
    finishLockRef.current = false;
    stoppingRef.current = false;
    setFinishing(false);
    audio.stop();
    ws.disconnect();
    dg.disconnect();
    setPhase("topic");
    setIsRecording(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audio.stop, ws.disconnect, dg.disconnect]);

  const score = analysis.score;
  const scoreablePauses = analysis.pauseEvents.filter(
    (p) => p.shouldColor
  ).length;

  // ── Render ──────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen relative overflow-hidden bg-deep-space">
      <Navbar />
      <ReplayBar
        onStart={(r) => handleTopicSelect(String(r.info.topic ?? "Replay"))}
        onStop={handleStopRecording}
      />

      {/* ─── Ambient Background ─────────────────────────── */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute inset-0 bg-gradient-to-b from-deep-space via-dark-lavender/[0.08] to-deep-space" />
        <div className="absolute top-1/3 left-1/4 w-[500px] h-[500px] rounded-full bg-neon-purple/[0.04] blur-[120px]" />
        <div className="absolute bottom-1/4 right-1/4 w-[400px] h-[400px] rounded-full bg-electric-violet/[0.03] blur-[100px]" />
      </div>

      {/* ─── Topic Selection Phase ──────────────────────── */}
      <AnimatePresence>
        {phase === "topic" && (
          <motion.main
            key="topic-phase"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="relative z-10 pt-28 pb-16 px-4 max-w-2xl mx-auto"
          >
            <div className="text-center mb-8">
              <button
                onClick={() => navigate("/dashboard")}
                className="inline-flex items-center gap-1.5 text-sm text-soft-gray hover:text-white transition-colors mb-6 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                Back to Dashboard
              </button>
              <h1 className="font-heading text-2xl md:text-3xl font-bold text-white mb-2">
                Free Practice
              </h1>
              <p className="text-sm text-soft-gray/60 max-w-md mx-auto">
                Pick a topic, then speak naturally for 60 seconds. BOLO
                transcribes live and flags moments you may want to review. You decide what counts.
              </p>
            </div>
            <TopicDrum onSelect={handleTopicSelect} />
          </motion.main>
        )}
      </AnimatePresence>

      {/* ─── Recording Phase ────────────────────────────── */}
      <AnimatePresence>
        {phase === "recording" && (
          <motion.div
            key="recording-phase"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-20 overflow-y-auto"
          >
            {/* Glass overlay */}
            <div className="fixed inset-0 bg-deep-space/40 backdrop-blur-[2px]" />

            {/* Developer telemetry rail — LEFT edge: live ΔE / ZCR / RMS
                meters + detection counters. Same physics that drive the
                stutter/stammer detector. Coexists with the main UI. */}
            {debugUI && <TelemetryPanel sensor={sensor} isRecording={isRecording} />}

            <div className="relative z-10 flex flex-col min-h-full pt-16 pb-8 px-4 md:px-8 max-w-3xl mx-auto">
              {/* ── Header ─────────────────────────────────── */}
              <div className="text-center mb-4">
                <div className="inline-flex items-center gap-2 glass rounded-full px-4 py-1.5 mb-3">
                  <Sparkles className="w-3 h-3 text-neon-purple" />
                  <span className="text-xs text-white/80 truncate max-w-[220px]">
                    {selectedTopic}
                  </span>
                </div>
                <h2 className="font-heading text-lg font-semibold text-white">
                  Speaking Live
                </h2>
                <p
                  className="text-xs text-soft-gray/50 mt-1"
                  aria-live="polite"
                >
                  {transcriptionStatusText([ws.health, dg.health], {
                    finishing,
                    micReady: audio.isActive,
                  })}
                  {debugUI &&
                    (dg.status === "connected"
                      ? " · Deepgram live"
                      : dg.status === "connecting"
                        ? " · Deepgram connecting…"
                        : dg.status === "error"
                          ? " · Deepgram error"
                          : "")}
                </p>
              </div>

              {/* ── Error / mic banners ───────────────────── */}
              {ws.error && (
                <div className="flex items-start gap-2.5 glass rounded-xl px-4 py-3 mb-3 border border-red-400/20">
                  <AlertTriangle className="w-4 h-4 text-red-300 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-red-200 font-medium">
                      Transcription error
                    </p>
                    <p className="text-[10px] text-soft-gray/70 mt-0.5 break-words">
                      {ws.error}
                    </p>
                  </div>
                  <button
                    onClick={handleRetry}
                    className="shrink-0 flex items-center gap-1 text-[10px] px-2.5 py-1.5 glass rounded-full text-soft-gray hover:text-white transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Retry
                  </button>
                </div>
              )}

              {micFailed && !ws.error && (
                <div className="flex items-start gap-2.5 glass rounded-xl px-4 py-3 mb-3 border border-amber-400/20">
                  <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-amber-200 font-medium">
                      Microphone not detected
                    </p>
                    <p className="text-[10px] text-soft-gray/70 mt-0.5">
                      Allow microphone access, then retry.
                    </p>
                  </div>
                  <button
                    onClick={handleRetry}
                    className="shrink-0 flex items-center gap-1 text-[10px] px-2.5 py-1.5 glass rounded-full text-soft-gray hover:text-white transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Retry
                  </button>
                </div>
              )}

              {/* ── Practice card ─────────────────────────── */}
              <div className="glass rounded-3xl p-5 md:p-8 relative overflow-hidden">
                <div className="absolute inset-0 bg-gradient-to-b from-neon-purple/[0.04] to-transparent pointer-events-none" />

                {/* Live metric strip */}
                <div className="grid grid-cols-3 md:grid-cols-6 gap-2 mb-6">
                  <MetricChip
                    label="Score"
                    value={score.scorable ? score.score : "—"}
                    color="#BD8CFF"
                    accent
                  />
                  <MetricChip
                    label="Stutters"
                    value={score.stutters}
                    color="#F87171"
                  />
                  <MetricChip
                    label="Stammers"
                    value={score.stammers}
                    color="#BD8CFF"
                  />
                  <MetricChip
                    label="Fillers"
                    value={score.fillers}
                    color="#FCD34D"
                  />
                  <MetricChip
                    label="Pauses"
                    value={scoreablePauses}
                    color="#60A5FA"
                  />
                  <MetricChip
                    label="WPM"
                    value={score.wpm > 0 ? score.wpm : "—"}
                    color="#34D399"
                  />
                </div>

                  {/* Center stage — sensor left, pace right, timer + waveform center */}
                  <div className="flex items-start justify-center gap-5 md:gap-8">
                    {/* Sensor meters — LEFT: RMS / ZCR / ΔEnergy drive detection */}
                    {debugUI ? (
                      <div className="hidden sm:flex flex-col items-center justify-center w-40 shrink-0 pt-3 glass-subtle rounded-2xl py-4">
                        <SensorSidebar sensor={sensor} isRecording={isRecording} />
                      </div>
                    ) : (
                      // Keeps the timer centred opposite the pace card.
                      <div className="hidden sm:block w-40 shrink-0" aria-hidden />
                    )}

                    {/* Timer — center, unboxed, rolls down like an Apple clock */}
                    <div className="flex flex-col items-center gap-4 flex-1 min-w-0">
                      {/* Waveform — above the timer, breathes with the voice */}
                      <div className="w-full max-w-md h-14">
                        <PillBarsWaveform
                          getAnalyser={audio.getAnalyser}
                          isActive={audio.isActive}
                          className="w-full h-full"
                        />
                      </div>

                      <NeonTimer
                        duration={60}
                        isRunning={isRecording}
                        onComplete={handleTimerComplete}
                      />

                      {/* Glowing mic button — bottom center */}
                      <RecordButton
                        size="lg"
                        recording={isRecording}
                        onStop={handleStopRecording}
                      />

                      <p className="text-xs text-soft-gray/50 text-center">
                        {finishing
                          ? "Finishing…"
                          : isRecording
                            ? "Tap to stop — BOLO is analyzing your speech"
                            : "Starting microphone…"}
                      </p>
                    </div>

                    {/* Pace rating — right */}
                    <div className="hidden sm:block w-40 shrink-0 pt-3">
                      <PaceMeter snapshot={paceSnapshot} variant="session" />
                    </div>
                  </div>
              </div>

              {/* ── Live transcription (color-coded) ─────── */}
              <div className="glass rounded-2xl p-3 mt-4 relative overflow-hidden">
                <div className="flex items-center justify-between px-1 pb-1.5">
                  <span className="text-[10px] uppercase tracking-wider text-soft-gray/50 font-medium">
                    Live Transcript
                  </span>
                  <div className="flex items-center gap-2">
                    {/* MARKER control — insert a marker at the current
                        timestamp (also SPACE during recording). A marker is
                        a placeholder to annotate later, NOT a disfluency. */}
                    <span className="inline-flex items-center gap-1.5 text-[10px] text-cyan-300/80">
                      <Flag className="w-3 h-3" />
                      {markers.length} marker{markers.length === 1 ? "" : "s"}
                    </span>
                    <button
                      onClick={insertMarker}
                      disabled={!isRecording}
                      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[10px] font-mono text-cyan-300 bg-cyan-300/10 border border-cyan-300/35 transition-all duration-200 hover:brightness-125 active:scale-[0.97] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      title="Insert a marker at the current point (or press SPACE)"
                    >
                      <Flag className="w-3 h-3" />
                      MARKER
                      <kbd className="hidden sm:inline-flex items-center rounded bg-cyan-300/15 px-1 py-px text-[9px] text-cyan-200/90">
                        SPACE
                      </kbd>
                    </button>
                  </div>
                  {tickerItems.length > 0 && (
                    <span className="text-[10px] text-soft-gray/40">
                      colored = detected disfluency
                    </span>
                  )}
                </div>
                {/* ALWAYS SHOW ALL TEXT (free-speech rule): the live
                    transcript renders every word with NO filters. No fusion
                    visibility floor (minVisibleScore / minSingleSourceScore /
                    2-run 0.80), no confidence-band/zHR/A suppression, no
                    lexical-veto hiding — raw word tags, ALL acoustic feed
                    events, ALL recovery annotations pass straight through.
                    The Detection Feed below is unchanged. */}
                <div data-rec-transcript="free">
                <TranscriptionChunks
                  transcripts={ws.transcripts}
                  wordTags={rawWordTags}
                  pauseEvents={analysis.pauseEvents}
                  events={feedEvents}
                  recovered={recovery.annotations}
                  duplicateKeys={mergedDuplicateKeys}
                  deepgramTokens={reconciler.tokens}
                  pending={recovery.pending}
                  markers={markers}
                />
                </div>
              </div>

              {/* ── Live detection feed ───────────────────── */}
              <div className="glass-subtle rounded-xl px-3 py-2.5 mt-3">
                <p className="text-[10px] uppercase tracking-wider text-soft-gray/50 font-medium mb-1.5">
                  Detection Feed
                </p>
                {tickerItems.length === 0 ? (
                  <p className="text-[11px] text-soft-gray/40">
                    No disfluencies yet — keep speaking. Each stutter, stammer,
                    block and pause shows up here with its duration.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {tickerItems.map((item) => (
                      <span
                        key={item.key}
                        className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-mono select-none transition-colors duration-200"
                        style={{
                          color: item.color,
                          backgroundColor: `${item.color}18`,
                          border: `1px solid ${item.color}30`,
                          // Confirmed events render solid; candidates stay
                          // dashed — diagnostic evidence, never promoted.
                          borderStyle:
                            item.confirmed === false ? "dashed" : undefined,
                        }}
                        title={`${item.label} · ${(item.durMs / 1000).toFixed(1)}s${
                          item.confirmed === false
                            ? " · candidate (not yet confirmed)"
                            : ""
                        }${item.source ? ` · ${item.source}` : ""}`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            item.resolving ? "animate-pulse" : ""
                          }`}
                          style={{ backgroundColor: item.color }}
                        />
                        {item.label}
                        <span className="opacity-80">
                          {(item.durMs / 1000).toFixed(1)}s
                        </span>
                        {item.resolving && (
                          <span className="opacity-60 text-[9px] uppercase tracking-wide">
                            resolving
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ─── Processing (Analyzing) Phase ─────────────────── */}
      <AnimatePresence>
        {phase === "processing" && (
          <motion.div
            key="processing-phase"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-30 flex items-center justify-center overflow-hidden"
          >
            {/* Ambient background */}
            <div className="absolute inset-0 bg-deep-space/90 backdrop-blur-md" />
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[600px] h-[600px] rounded-full bg-gradient-to-br from-electric-violet/[0.08] to-neon-purple/[0.05] blur-[120px] animate-pulse-glow" />

            <div className="relative z-10 text-center px-4">
              {/* Animated orb */}
              <motion.div
                className="relative w-24 h-24 mx-auto mb-6"
                animate={{
                  scale: [1, 1.08, 1],
                  rotate: [0, 5, -5, 0],
                }}
                transition={{
                  duration: 3,
                  ease: "easeInOut",
                  repeat: Infinity,
                }}
              >
                <div className="absolute inset-0 rounded-full bg-gradient-to-br from-electric-violet to-neon-purple opacity-30 blur-xl animate-pulse" />
                <div className="absolute inset-2 rounded-full bg-gradient-to-br from-electric-violet to-neon-purple flex items-center justify-center">
                  <BarChart3 className="w-10 h-10 text-white" />
                </div>
              </motion.div>

              <h2 className="font-heading text-xl font-bold text-white mb-2">
                Analyzing Your Speech
              </h2>
              <p
                className="text-sm text-soft-gray/60 max-w-xs mx-auto"
                aria-live="polite"
              >
                {resultRef.current
                  ? `${resultRef.current.stutters} stutters · ${resultRef.current.stammers} stammers · ${resultRef.current.pauses} pauses detected — scoring fluency, pace and clarity…`
                  : "Scoring fluency, pace and clarity…"}
              </p>

              {/* Progress bar */}
              <div className="flex justify-center mt-6">
                <div className="w-48 h-1.5 rounded-full bg-white/5 overflow-hidden">
                  <motion.div
                    className="h-full rounded-full bg-gradient-to-r from-electric-violet to-neon-purple"
                    initial={{ width: "0%" }}
                    animate={{ width: "100%" }}
                    transition={{ duration: 0.85, ease: "easeOut" }}
                  />
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ─── Live metric chip ──────────────────────────────────────────────────

function MetricChip({
  label,
  value,
  color,
  accent = false,
}: {
  label: string;
  value: string | number;
  color: string;
  accent?: boolean;
}) {
  return (
    <div
      className="glass-subtle rounded-xl px-2 py-2 text-center"
      style={
        accent
          ? { border: `1px solid ${color}30`, background: `${color}0d` }
          : undefined
      }
    >
      <p
        className="text-base font-heading font-bold leading-none tabular-nums"
        style={{ color }}
      >
        {value}
      </p>
      <p className="text-[9px] text-soft-gray/50 mt-1 uppercase tracking-wide">
        {label}
      </p>
    </div>
  );
}
