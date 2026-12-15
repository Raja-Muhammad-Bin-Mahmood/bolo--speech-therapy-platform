/**
 * BOLO — SessionScript (Script Mode)
 *
 * Script Mode runs the SAME live speech/disfluency detection pipeline as
 * Free Speech (the reference implementation) — it reuses its existing
 * detection/data logic unchanged:
 *
 *   • Deepgram transcription (PRIMARY, same config)
 *   • Speechmatics fallback transcription
 *   • worklet DSP + RMS/ZCR/ΔEnergy sensor lanes → ONE merged event pool
 *   • the same purple disfluency logic (structured Deepgram tags + fusion)
 *   • the same reconciler token array (single source of truth)
 *   • the same session analysis, structured disfluency data, recovery
 *     engine, pace engine, markers and persistence
 *
 * Only the PRESENTATION changes:
 *   • the script is displayed as continuous PAGES (~6 lines) that advance
 *     automatically as the user approaches the end of the visible section
 *   • a detected stutter/disfluency marks the CORRESPONDING script word
 *     with the existing purple disfluency styling — the script text is
 *     preserved exactly, never replaced, never overwritten with raw
 *     Deepgram stutter spelling (correlation is sequence/timing based)
 *   • fillers surface through a small unobtrusive "+1 FILLER" indicator
 *   • at session end the SAME Free Speech-style /analysis experience is
 *     produced from the SAME event/token model.
 */
import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  BookOpen,
  Sparkles,
  Flag,
} from "lucide-react";
import LiquidBackground from "../components/LiquidBackground";
import Navbar from "../components/Navbar";
import RecordButton from "../components/RecordButton";
import { Button } from "../components/ui/Button";
import { LiveTranscriptLine } from "../components/TranscriptionChunks";
import { toFeedEvents } from "../lib/feedEvents";
import SessionTimer from "../components/SessionTimer";
import ScriptPager from "../components/ScriptPager";
import ReplayBar from "../components/debug/ReplayBar";
import PaceMeter from "../components/PaceMeter";
import { SLP_PASSAGES, getRandomPassage, type SLPPassage } from "../data/slpPassages";
import { cleanScript, testScript } from "../lib/debug/testScripts";
import { useAudioCapture } from "../hooks/useAudioCapture";
import { useSpeechmaticsWS } from "../hooks/useSpeechmaticsWS";
import { useAcousticAnalysis } from "../hooks/useAcousticAnalysis";
import { useAnalyserSensor } from "../hooks/useAnalyserSensor";
import { useDeepgramWS } from "../hooks/useDeepgramWS";
import { useTranscriptReconciler } from "../hooks/useTranscriptReconciler";
import { useSessionAnalysis } from "../hooks/useSessionAnalysis";
import { useSessionDisfluencies } from "../hooks/useSessionDisfluencies";
import { useScriptMatcher, type ScriptMetrics } from "../hooks/useScriptMatcher";
import { useEventEngine } from "../hooks/useEventEngine";
import { useLiveEvidenceFusion } from "../hooks/useEvidenceFusion";
import { usePaceEngine, usePaceSnapshot } from "../hooks/usePaceEngine";
import { useAuth } from "../context/AuthContext";
import type { TranscriptToken as TranscriptTokenLike } from "../lib/transcriptTokens";
import { mergeAcousticEvents } from "../lib/mergeAcousticEvents";
import { buildDgFinalChunks, mergeFinalChunks } from "../lib/finalChunks";
import { buildAnalysisPayload } from "../lib/analysisPayload";
import { correlateScriptTokens, type ScriptTokenAnnotation } from "../lib/scriptCorrelation";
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
import { useRecPipelineTaps, useRecTap } from "../lib/debug/useRecorderTaps";
import { diagBanner } from "../lib/diagnosticLog";

type Phase = "ready" | "recording" | "processing";

export default function SessionScript() {
  const navigate = useNavigate();
  const { user, isLocal, saveSessionData } = useAuth();

  // ── Passage (randomize/select with the existing library animation) ──
  // Dev: ?script=T5 reads a test's clean script, ?passage=<id> picks a
  // library passage (the end-to-end test and screenshots use these).
  const [passage, setPassage] = useState<SLPPassage>(() => devPassageFromUrl() ?? getRandomPassage());
  const [selectedPassage, setSelectedPassage] = useState<string | null>(null);
  const [showLibrary, setShowLibrary] = useState(false);
  const [phase, setPhase] = useState<Phase>("ready");
  const [isRecording, setIsRecording] = useState(false);
  const finishLockRef = useRef(false);
  /** Stop pressed: waiting for the last finals (Phase 2). */
  const stoppingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);

  // ── Manual markers (SPACE / MARKER button) — same model as Free Speech ──
  const [markers, setMarkers] = useState<SessionMarker[]>([]);
  const markersRef = useRef<SessionMarker[]>([]);
  const sessionIdRef = useRef<string>(`script-${Date.now().toString(36)}`);
  const userRef = useRef<UserAccount | null>(null);
  useEffect(() => {
    if (!user) return;
    userRef.current = { id: user.id, isLocal };
  }, [user, isLocal]);

  // ══ SAME DETECTION PIPELINE AS FREE SPEECH (reference implementation) ══
  const audio = useAudioCapture();
  const ws = useSpeechmaticsWS();
  const acoustic = useAcousticAnalysis(audio.getAnalyser, isRecording);
  const sensor = useAnalyserSensor(audio.getAnalyser, isRecording);

  // ONE shared merged event pool (worklet DSP + RMS/ZCR sensor) — the same
  // pool every surface reads in Free Speech.
  const allAcoustic = useMemo(
    () => mergeAcousticEvents(acoustic.events, sensor.events),
    [acoustic.events, sensor.events]
  );

  // Deepgram PRIMARY live transcription (same config as Free Speech).
  const dg = useDeepgramWS({
    getAnalyser: audio.getAnalyser,
    getSampleRate: audio.getSampleRate,
    acousticEvents: allAcoustic,
  });

  // Same final-word timeline builders (Deepgram primary + SM fallback).
  const dgFinalChunks = useMemo(() => buildDgFinalChunks(dg.finals), [dg.finals]);
  const mergedFinalChunks = useMemo(
    () => mergeFinalChunks(dgFinalChunks, ws.transcripts),
    [dgFinalChunks, ws.transcripts]
  );

  // Same session analysis (purple disfluency logic + scoring + pauses).
  const analysis = useSessionAnalysis(mergedFinalChunks, allAcoustic);

  // Same live transcript token array (single source of truth).
  const reconciler = useTranscriptReconciler({
    active: isRecording,
    transcripts: ws.transcripts,
    deepgramFinals: dg.finals,
  });

  // ── SCRIPT-SPECIFIC CORRELATION ────────────────────────────────────────
  // The matcher aligns the SAME final-word timeline to the script token
  // sequence (exact + tolerant lookahead + time stamps). correlateScriptTokens
  // merges the Free Speech tag map onto each matched script token by
  // temporal overlap so the CORRECT script word receives the annotation.
  const matcher = useScriptMatcher(passage.text, mergedFinalChunks, allAcoustic);
  const scriptAnnotations = useMemo(
    () => correlateScriptTokens(matcher.metrics.tokenDetails, analysis.taggedWords),
    [matcher.metrics.tokenDetails, analysis.taggedWords]
  );
  const scriptAnnotationsRef = useRef<ScriptTokenAnnotation[]>([]);
  useEffect(() => {
    scriptAnnotationsRef.current = scriptAnnotations;
  }, [scriptAnnotations]);

  // Live ref of matcher metrics (used by the recovery scriptWord memo).
  const scriptMetricsRef = useRef<ScriptMetrics>(matcher.metrics);
  useEffect(() => {
    scriptMetricsRef.current = matcher.metrics;
  }, [matcher.metrics]);

  // Same Stage-3 event-centric recovery (with the script anchor).
  const recovery = useEventEngine({
    active: isRecording && ws.status === "connected",
    getStreamTime: audio.getStreamTime,
    setOnPcm: audio.setOnPcm,
    transcripts: ws.transcripts,
    events: allAcoustic,
    scriptWord: useMemo(() => {
      const idx = scriptMetricsRef.current.activeTokenIndex;
      const detail = scriptMetricsRef.current.tokenDetails?.[idx];
      if (
        idx < 0 ||
        !detail ||
        detail.state === "matched" ||
        detail.state === "skipped" ||
        detail.disfluency
      ) {
        return null;
      }
      return passage.text.split(/\s+/)[idx] ?? null;
    }, [passage.text]),
  });

  // The detector events in feed form, placed inside the live line.
  const feedEvents = useMemo(() => toFeedEvents(allAcoustic), [allAcoustic]);

  // Same evidence-fusion layer (side effects + dev panel parity).
  useLiveEvidenceFusion(ws.transcripts, allAcoustic, analysis.pauseEvents);

  // Same structured session-disfluency collector (full word + firstLetter /
  // full filler word + type + timestamp + sentence).
  const disfluencyCollector = useSessionDisfluencies(reconciler.tokens, analysis.wordTags);

  // Debug recorder (dev + ?debug=1 only): every live list, diffed, plus the
  // script matcher's per-word state and the annotations it hands the pager.
  useRecPipelineTaps({
    acoustic: acoustic.events,
    sensor: sensor.events,
    merged: allAcoustic,
    tokens: reconciler.tokens,
    wordTags: analysis.wordTags,
    pauses: analysis.pauseEvents,
    recovered: recovery.annotations,
  });
  useRecTap("script.details", matcher.metrics.tokenDetails, (_d, i) => String(i));
  useRecTap("script.annotations", scriptAnnotations, (_a, i) => String(i));

  // Same shared pace engine.
  const pace = usePaceEngine();
  const paceSnapshot = usePaceSnapshot(isRecording ? pace.engine : null);

  // ── FINAL LIVE TRANSCRIPT SNAPSHOT (single source of truth) ──────────
  const finalTokensRef = useRef<TranscriptTokenLike[]>([]);
  const finalHiddenKeysRef = useRef<string[]>([]);
  const mergedDuplicateKeys = useMemo(() => {
    const merged = new Set(recovery.duplicateKeys);
    for (const k of reconciler.hiddenSpeechmaticsKeys) merged.add(k);
    return merged;
  }, [recovery.duplicateKeys, reconciler.hiddenSpeechmaticsKeys]);
  useEffect(() => {
    if (isRecording) {
      finalTokensRef.current = reconciler.tokens as unknown as TranscriptTokenLike[];
      finalHiddenKeysRef.current = Array.from(mergedDuplicateKeys);
    }
  }, [isRecording, reconciler.tokens, mergedDuplicateKeys]);

  // Wire PCM → Speechmatics + Deepgram (one shared mic stream).
  // Each chunk carries its sample position on the session audio clock; the
  // lanes keep audio until their socket is ready (lib/providerStream), and
  // the clock pins itself on the first captured sample.
  useEffect(() => {
    audio.setOnAudioData((buf, startSample) => {
      ws.sendAudio(buf, startSample);
      dg.sendAudio(buf, startSample);
      // kept in memory for the after-Stop verbatim pass (lib/sessionAudio)
      sessionAudio.push(buf, startSample, audio.getSampleRate());
    });
  }, [audio, ws.sendAudio, dg.sendAudio]);

  // Feed the shared pace engine live (words + pauses).
  useEffect(() => {
    if (!isRecording) return;
    pace.feedTranscripts(mergedFinalChunks);
  }, [mergedFinalChunks, isRecording, pace]);
  useEffect(() => {
    if (!isRecording) return;
    pace.feedPauses(analysis.pauseEvents);
  }, [analysis.pauseEvents, isRecording, pace]);

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      audio.stop();
      ws.disconnect();
      dg.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Filler indicator ("+1 FILLER" pops) — same filler classification as
  // Free Speech (the session analysis tag map). ───────────────────────────
  const fillerCount = analysis.score.fillers;
  const [fillerPops, setFillerPops] = useState<{ id: number }[]>([]);
  const prevFillerRef = useRef(0);
  useEffect(() => {
    if (fillerCount <= prevFillerRef.current) {
      prevFillerRef.current = Math.max(prevFillerRef.current, fillerCount);
      return;
    }
    prevFillerRef.current = fillerCount;
    const id = Date.now();
    setFillerPops((p) => [...p.slice(-3), { id }]);
    const t = setTimeout(() => {
      setFillerPops((p) => p.filter((x) => x.id !== id));
    }, 1500);
    return () => clearTimeout(t);
  }, [fillerCount]);

  // ── Insert marker (SPACE / MARKER button) — same as Free Speech ────────
  const insertMarker = useCallback(() => {
    if (!isRecording || finishLockRef.current) return;
    const nowSec = audio.getStreamTime();
    if (nowSec == null) return;
    const timeMs = Math.max(0, Math.round(nowSec * 1000));
    const sorted = [...reconciler.tokens].sort((a, b) => a.startTimeMs - b.startTimeMs);
    let nearest: TranscriptTokenLike | null = null;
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

  useEffect(() => {
    if (!isRecording) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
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

  // ── Start: passage selected → mic + Speechmatics + Deepgram immediately ──
  const handleStart = useCallback(() => {
    finishLockRef.current = false;
    sessionIdRef.current = `script-${Date.now().toString(36)}`;
    setMarkers([]);
    markersRef.current = [];
    prevFillerRef.current = 0;
    setFillerPops([]);
    pace.reset();
    matcher.reset();
    setIsRecording(true);
    setPhase("recording");
    stoppingRef.current = false;
    setFinishing(false);
    rec.begin("script", sessionIdRef.current, { passageId: passage.id, passageTitle: passage.title, passageText: passage.text });
    audio.start();
    ws.connect();
    dg.connect();
    diagBanner("SCRIPT SESSION START — recording", {
      passage: passage.title,
      ts: new Date().toISOString(),
      diag: "same pipeline as Free Speech (Deepgram primary + DSP/sensor lanes)",
    });
  }, [audio, ws, dg, pace, matcher, passage]);

  // ── Finish: capture everything → persist → SAME /analysis experience ──
  const finishSession = useCallback(() => {
    if (finishLockRef.current) return;
    finishLockRef.current = true;
    setIsRecording(false);

    // Capture final data BEFORE the pipeline resets.
    const smSnapshot = ws.snapshotTranscripts();
    const finalTranscripts =
      mergedFinalChunks.length > 0 ? mergedFinalChunks : smSnapshot;
    const finalAcoustic = acoustic.getEvents();
    const sensorEvents = sensor.getEvents();
    const all = mergeAcousticEvents(finalAcoustic, sensorEvents);
    const paceReport = pace.finalize();
    const finalTokens = finalTokensRef.current;
    const finalHiddenKeys = finalHiddenKeysRef.current;
    const finalDisfluencies = disfluencyCollector.snapshot();
    const recoverySnapshot = recovery.annotations;
    const sessionId = sessionIdRef.current;
    const finalMarkers = markersRef.current.filter((m) => m.sessionId === sessionId);

    // SAME payload structure as Free Speech (shared builder) + the script
    // review payload (intact script + per-word purple annotations).
    const payload = buildAnalysisPayload({
      sessionId,
      topic: passage.title,
      mode: "script",
      finalTranscripts,
      acousticEvents: finalAcoustic,
      sensorEvents,
      allAcoustic: all,
      recoveryAnnotations: recoverySnapshot,
      finalTokens: finalTokens as any[],
      finalHiddenKeys,
      finalDisfluencies,
      markers: finalMarkers,
      paceReport,
      script: {
        title: passage.title,
        text: passage.text,
        tokens: passage.text.split(/\s+/).filter(Boolean),
        details: scriptAnnotationsRef.current.map((a) => ({
          state: a.state,
          disfluency: a.disfluency ?? null,
        })),
      },
    });

    diagBanner("SCRIPT SESSION END — summary", {
      passage: passage.title,
      ts: new Date().toISOString(),
      words: finalTranscripts.reduce((n, c) => n + (c.isFinal ? c.words.length : 0), 0),
      mergedEvents: all.map((e) => `${e.type}@${e.startTime.toFixed(2)}`),
      savedTranscriptTokens: finalTokens.length,
      savedDisfluencies: finalDisfluencies.map((d) => `${d.type}:"${d.word}"@${d.timeMs}ms`),
      score: payload.overallScore,
    });

    // ── AFTER-SESSION DATA: persist the structured disfluency collection ──
    try {
      persistSessionDisfluencies({
        sessionId,
        topic: passage.title,
        recordedAt: new Date().toISOString(),
        items: finalDisfluencies,
      } satisfies SessionDisfluencySnapshot);
    } catch {
      // non-critical — history persistence is best-effort
    }

    // ── USER-LEVEL PERSISTENCE (markers + official disfluency events) ──
    const account = userRef.current;
    if (account) {
      const markersSaved = persistMarkers(account, finalMarkers);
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
      if (payload.scorable) saveSessionData(payload.overallScore);
    } catch {
      // non-critical — history persistence is best-effort
    }

    setPhase("processing");
    rec.review(payload);
    void rec.end("stop");
    sessionAudio.seal(sessionId);
    setTimeout(() => {
      navigate("/analysis", { state: payload });
    }, 900);
  }, [
    ws, acoustic, sensor, pace, passage, navigate, saveSessionData,
    recovery.annotations, mergedFinalChunks, disfluencyCollector,
  ]);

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

  const handleStop = stopAndFinish;
  const handleTimerComplete = stopAndFinish;

  const handleSelectPassage = (id: string) => {
    const found = SLP_PASSAGES.find((p) => p.id === id);
    if (found) {
      setPassage(found);
      setSelectedPassage(id);
      setShowLibrary(false);
    }
  };

  // Dev replay: select the recorded passage, then start once it has rendered.
  const handleStartRef = useRef(handleStart);
  handleStartRef.current = handleStart;
  const startReplay = useCallback((info: { info: Record<string, any> }) => {
    // ?script=T5 (dev): read a Free Practice test recording as Script Mode,
    // with that test's script as the passage (Phase 4 checks, screenshots)
    const testId = import.meta.env.DEV ? new URLSearchParams(window.location.search).get("script") : null;
    const fromTest = testId ? replayPassageFromTest(testId) : null;
    const found = fromTest ?? SLP_PASSAGES.find((p) => p.id === info.info.passageId);
    if (found) setPassage(found);
    window.setTimeout(() => handleStartRef.current(), 100);
  }, []);

  // ── Render ──────────────────────────────────────────────────────────
  const allTargets = passage.targets.map((t) => t.grapheme);
  const scoreablePauses = analysis.pauseEvents.filter((p) => p.shouldColor).length;

  return (
    <div className="min-h-screen relative overflow-hidden">
      <LiquidBackground />
      <div className="relative z-10">
        <Navbar />
        <ReplayBar onStart={startReplay} onStop={handleStop} />

        <main className="pt-24 pb-16 px-4 max-w-3xl mx-auto">
          {/* Back */}
          <button
            onClick={() => navigate("/dashboard")}
            className="flex items-center gap-1.5 text-sm text-soft-gray hover:text-white transition-colors mb-6 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Dashboard
          </button>

          {/* Passage header: what you're reading, and (before you start) a way to change it */}
          <header className="mb-5 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-caption text-soft-gray inline-flex items-center gap-1.5">
                <BookOpen className="w-3.5 h-3.5" aria-hidden />
                Script Mode
              </p>
              <h1 className="font-heading text-xl sm:text-2xl font-semibold text-white mt-1">{passage.title}</h1>
              {passage.description && <p className="text-sm text-soft-gray mt-1">{passage.description}</p>}
              {passage.targets.length > 0 && (
                <ul className="flex flex-wrap gap-1.5 mt-2" aria-label="Target sounds">
                  {passage.targets.map((t, i) => (
                    <li
                      key={`${t.grapheme}-${i}`}
                      className="text-caption px-2 py-0.5 rounded-control bg-neon-purple/10 text-neon-purple/70"
                    >
                      {t.grapheme} ({t.ipa})
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {!isRecording && phase === "ready" && (
              <Button variant="glass" size="sm" onClick={() => setShowLibrary(true)} className="shrink-0">
                Change passage
              </Button>
            )}
          </header>

          {/* Passage Library */}
          <AnimatePresence>
            {showLibrary && (
              <motion.div
                initial={{ opacity: 0, y: -10, height: 0 }}
                animate={{ opacity: 1, y: 0, height: "auto" }}
                exit={{ opacity: 0, y: -10, height: 0 }}
                className="glass rounded-2xl p-4 mb-4 overflow-hidden"
              >
                <div className="flex items-center justify-between mb-3">
                  <h3 className="font-heading text-sm font-semibold text-white flex items-center gap-1.5">
                    <BookOpen className="w-3.5 h-3.5 text-neon-purple" />
                    Passage Library
                  </h3>
                  <button
                    onClick={() => setShowLibrary(false)}
                    className="text-[10px] text-soft-gray/40 hover:text-white cursor-pointer"
                  >
                    Close
                  </button>
                </div>
                <div className="grid gap-2 max-h-60 overflow-y-auto">
                  {SLP_PASSAGES.map((p) => (
                    <button
                      key={p.id}
                      onClick={() => handleSelectPassage(p.id)}
                      className={`w-full text-left px-3 py-2.5 rounded-xl transition-all cursor-pointer ${
                        selectedPassage === p.id
                          ? "bg-neon-purple/10 border border-neon-purple/20"
                          : "bg-white/5 border border-white/5 hover:bg-white/10"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm text-white font-medium">{p.title}</p>
                          <p className="text-[10px] text-soft-gray/50 mt-0.5">
                            {p.duration}s • {p.difficulty}
                          </p>
                        </div>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-neon-purple/10 text-neon-purple/70">
                          {p.targets.length} targets
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => handleSelectPassage(getRandomPassage().id)}
                  className="mt-3 flex items-center gap-1.5 text-xs text-neon-purple/60 hover:text-neon-purple transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  Surprise me
                </button>
              </motion.div>
            )}
          </AnimatePresence>

          {/* The script is the page: reading content on a quiet surface */}
          <div className="flex flex-col gap-4 min-w-0">
            <div data-rec-transcript="script">
              <ScriptPager
                text={passage.text}
                isActive={isRecording}
                annotations={scriptAnnotations}
                activeIndex={matcher.metrics.activeTokenIndex}
                targets={allTargets}
                resetKey={passage.id}
              />
            </div>

            {/* Controls: one bar under the script */}
            <div className="glass rounded-card px-4 py-4 sm:px-6 flex flex-wrap sm:flex-nowrap items-center gap-x-6 gap-y-3">
              {phase !== "processing" ? (
                <>
                  <div className="order-1">
                    <SessionTimer duration={passage.duration} isRunning={isRecording} onComplete={handleTimerComplete} />
                  </div>
                  <div className="order-3 sm:order-2 basis-full sm:basis-auto flex-1 min-w-0">
                    <p className="text-sm text-white/80">
                      {isRecording
                        ? "Read at your own pace. The script follows you."
                        : "Read the passage aloud. The pages turn as you read."}
                    </p>
                    <p className="text-caption text-soft-gray mt-1" aria-live="polite">
                      {isRecording
                        ? transcriptionStatusText([ws.health, dg.health], { finishing, micReady: audio.isActive })
                        : `About ${passage.duration} s · the same live detection as Free Practice`}
                    </p>
                    {ws.status === "error" && (
                      <p className="text-caption text-destructive/80 mt-1" role="alert">
                        {ws.error || "Transcription unavailable"}
                      </p>
                    )}
                  </div>
                  {isRecording && (
                    <Button variant="ghost" size="sm" onClick={insertMarker} title="Mark this moment to look at later (or press Space)" className="order-4 sm:order-3 min-h-11">
                      <Flag className="w-3.5 h-3.5" aria-hidden />
                      Mark this moment
                      {markers.length > 0 && <span className="text-soft-gray">({markers.length})</span>}
                    </Button>
                  )}
                  <div className="order-2 sm:order-4 ml-auto">
                    <RecordButton size="lg" recording={isRecording} onStart={handleStart} onStop={handleStop} />
                  </div>
                </>
              ) : (
                <div className="w-full flex items-center justify-center gap-3 py-2" role="status">
                  <Sparkles className="w-5 h-5 text-neon-purple animate-pulse" aria-hidden />
                  <p className="text-sm text-white/80">Building your analysis…</p>
                </div>
              )}
            </div>

            {/* What Bolo hears, as you read: one line, markers inside it */}
            {isRecording && (
              <div className="glass-subtle rounded-card px-4 py-4">
                <LiveTranscriptLine
                  transcripts={ws.transcripts}
                  wordTags={analysis.wordTags}
                  pauseEvents={analysis.pauseEvents}
                  events={feedEvents}
                  recovered={recovery.annotations}
                  duplicateKeys={mergedDuplicateKeys}
                  deepgramTokens={reconciler.tokens}
                  pending={recovery.pending}
                  markers={markers}
                  label="What Bolo hears"
                  emptyText="Start reading. The words Bolo hears appear here."
                />
                <div className="flex items-center gap-1.5 min-h-6 mt-1" aria-live="polite">
                  <AnimatePresence>
                    {fillerPops.map((f) => (
                      <motion.span
                        key={f.id}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -6 }}
                        transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                        className="text-caption text-amber-300"
                      >
                        filler heard
                      </motion.span>
                    ))}
                  </AnimatePresence>
                </div>
              </div>
            )}

            {/* The numbers: on request */}
            {isRecording && (
              <details className="group glass-subtle rounded-card">
                <summary className="flex items-center justify-between cursor-pointer list-none px-4 py-3 min-h-12 text-sm text-soft-gray/80 hover:text-white rounded-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40">
                  <span>Session details</span>
                  <span className="text-caption text-soft-gray">
                    <span className="group-open:hidden">Show</span>
                    <span className="hidden group-open:inline">Hide</span>
                  </span>
                </summary>
                <dl className="px-4 pb-4 grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2 text-sm">
                  <div className="flex justify-between gap-2"><dt className="text-soft-gray">Words read</dt><dd className="text-white">{matcher.metrics.accuracyPct}%</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-soft-gray">Fillers</dt><dd className="text-white">{fillerCount}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-soft-gray">Stutters</dt><dd className="text-white">{analysis.score.stutters}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-soft-gray">Stammers</dt><dd className="text-white">{analysis.score.stammers}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-soft-gray">Pauses</dt><dd className="text-white">{scoreablePauses}</dd></div>
                  <div className="flex justify-between gap-2 items-center"><dt className="text-soft-gray">Pace</dt><dd className="text-white"><PaceMeter snapshot={paceSnapshot} variant="compact" /></dd></div>
                </dl>
              </details>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

function devPassageFromUrl(): SLPPassage | null {
  if (!import.meta.env.DEV) return null;
  const q = new URLSearchParams(window.location.search);
  const t = q.get("script");
  if (t) return replayPassageFromTest(t);
  const id = q.get("passage");
  return id ? SLP_PASSAGES.find((p) => p.id === id) ?? null : null;
}

/** Dev replays: a test script as a passage, as a reader would see it. */
function replayPassageFromTest(id: string): SLPPassage | null {
  const t = testScript(id);
  if (!t) return null;
  return { id: `test-${t.id}`, title: `${t.id} · ${t.title}`, text: cleanScript(t).text, description: t.expect, targets: [], duration: 20, difficulty: "beginner" };
}
