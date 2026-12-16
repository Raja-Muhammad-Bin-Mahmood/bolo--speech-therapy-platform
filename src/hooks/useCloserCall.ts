import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAudioCapture } from "./useAudioCapture";
import * as rec from "../lib/debug/recorder";
import { useRecPipelineTaps, useRecTap } from "../lib/debug/useRecorderTaps";
import { useSpeechmaticsWS } from "./useSpeechmaticsWS";
import { useAcousticAnalysis } from "./useAcousticAnalysis";
import { useAnalyserSensor } from "./useAnalyserSensor";
import { useDeepgramWS } from "./useDeepgramWS";
import { useTranscriptReconciler } from "./useTranscriptReconciler";
import { useSessionAnalysis } from "./useSessionAnalysis";
import { useSessionDisfluencies } from "./useSessionDisfluencies";
import { useEventEngine } from "./useEventEngine";
import { usePaceEngine } from "./usePaceEngine";
import { useGeminiLive, type ReplyLatency } from "./useGeminiLive";
import { appendWords, mergePiece, tidyTurn } from "../lib/closerTurns";
import {
  DEFAULT_CALL_TYPE,
  DEFAULT_INTENSITY,
  INTENSITIES,
  isCallType,
  isIntensity,
  pickAttitude,
  pickServiceScenario,
  type CallType,
  type Intensity,
} from "../data/closerPersonas";
import { pickMood, pickName, pickPersona } from "../data/closerCatalog";
import { playHangupTone } from "../lib/closerAudio";
import { buildCallPrompt } from "../lib/closerPrompts";
import { fallbackReport, normalizeReport } from "../lib/salesReport";
import { mergeAcousticEvents } from "../lib/mergeAcousticEvents";
import { buildDgFinalChunks, mergeFinalChunks } from "../lib/finalChunks";
import { buildAnalysisPayload } from "../lib/analysisPayload";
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
import { callProviderFunction } from "../lib/providerAccess";
import {
  capTranscript,
  encodeScenarioId,
  toReportOutcome,
  validateCloserReportInput,
} from "../../supabase/functions/_shared/closerReport.ts";
import { useAuth } from "../context/AuthContext";
import type { TranscriptToken } from "../lib/transcriptTokens";
import { diagBanner } from "../lib/diagnosticLog";
import type {
  CallContext,
  CallOutcome,
  CallPhase,
  LiveCallState,
  SalesReport,
  TranscriptLine,
} from "../lib/closerTypes";

/** Soft cap on a call — the model is told to wrap up before this too. */
const MAX_CALL_SECONDS = 120;

/**
 * FINAL goodbye signals — a customer line matching this (as their complete
 * turn) is treated as an unambiguous, final hang-up. Short soft phrases like
 * "I've got to go" / "I'm busy" are deliberately NOT here: per the customer
 * system prompt (§9) those are *attempts to leave* that the salesperson gets
 * a chance to recover from, so they must not hard-end the call.
 */
const FINAL_HANGUP_RE =
  /\b(goodbye|bye)\b|hanging up|hang up now|i'?m (hanging up|leaving now)|(that'?s|this is) all for me/i;

/**
 * Soft "I might leave" signals — the customer is trying to end the call but
 * the prompt guarantees the salesperson a recovery window. If they repeat
 * this intent across multiple turns (and never get a reason to stay), we
 * treat it as a real hang-up.
 */
const SOFT_HANGUP_RE =
  /(got to go|gotta go|have to go|need to leave|i'?m (going|leaving)|don'?t call me|really busy|in the middle of something|not interested|not for me|send me an email|email me)/i;

const INTENSITY_KEY = "bolo.closer.intensity";
const PATIENT_KEY = "bolo.closer.patient";
const CALL_TYPE_KEY = "bolo.closer.callType";

function readCallType(): CallType {
  try {
    const v = localStorage.getItem(CALL_TYPE_KEY);
    return isCallType(v) ? v : DEFAULT_CALL_TYPE;
  } catch {
    return DEFAULT_CALL_TYPE;
  }
}

function readIntensity(): Intensity {
  try {
    const v = localStorage.getItem(INTENSITY_KEY);
    return isIntensity(v) ? v : DEFAULT_INTENSITY;
  } catch {
    return DEFAULT_INTENSITY;
  }
}
function readPatient(): boolean {
  try {
    return localStorage.getItem(PATIENT_KEY) !== "0";
  } catch {
    return true;
  }
}

/** Server end-of-speech silence (ms): how long a pause may last before the
 *  caller's turn is over. A patient listener waits through blocks. */
export function turnSilenceMs(intensity: Intensity, patient: boolean): number {
  if (patient) return 2000;
  return intensity === "patient" ? 1600 : intensity === "realistic" ? 1100 : 800;
}

/** Mic chunk RMS above which the caller counts as making sound. */
const VOICE_RMS = 0.02;

/**
 * The whole Closer Mode state machine: roulette → ringing → live call →
 * ended + report. Owns mic, Speechmatics STT (user's side) and the Gemini
 * Live customer (audio + transcriptions).
 *
 * HIDDEN FREE-SPEECH DETECTION: while the call is live, the SAME detection
 * pipeline Free Speech runs is ALSO running invisibly in the background —
 * Deepgram transcription, disfluency/stutter/filler detection, timing/audio
 * evidence, the same purple disfluency logic and the same saved
 * event/token structure. The call UI stays clean (no purple markings, no
 * detection feed, no disfluency counters). When the call ends, the
 * collected detection data produces the SAME Free Speech-style /analysis
 * experience (scores, tagged words, purple annotations, transcript,
 * manual-review workflow) — nothing was shown during the call, everything
 * is analyzed after.
 */
export function useCloserCall() {
  const mic = useAudioCapture();
  const stt = useSpeechmaticsWS();
  const live = useGeminiLive();
  const { user, isLocal, saveSessionData } = useAuth();

  // ── HIDDEN FREE-SPEECH DETECTION PIPELINE (same as Free Speech) ────────
  // Runs whenever the call is live. The UI NEVER renders any of it — the
  // data is collected silently and handed to the after-session analysis.
  const [isLive, setIsLive] = useState(false);
  const acoustic = useAcousticAnalysis(mic.getAnalyser, isLive);
  const sensor = useAnalyserSensor(mic.getAnalyser, isLive);
  const allAcoustic = mergeAcousticEvents(acoustic.events, sensor.events);
  const dg = useDeepgramWS({
    getAnalyser: mic.getAnalyser,
    getSampleRate: mic.getSampleRate,
    acousticEvents: allAcoustic,
  });
  const dgFinalChunks = buildDgFinalChunks(dg.finals);
  const mergedFinalChunks = mergeFinalChunks(dgFinalChunks, stt.transcripts);
  const analysis = useSessionAnalysis(mergedFinalChunks, allAcoustic);
  const reconciler = useTranscriptReconciler({
    active: isLive,
    transcripts: stt.transcripts,
    deepgramFinals: dg.finals,
  });
  const recovery = useEventEngine({
    active: isLive && stt.status === "connected",
    getStreamTime: mic.getStreamTime,
    setOnPcm: mic.setOnPcm,
    transcripts: stt.transcripts,
    events: allAcoustic,
  });
  const disfluencyCollector = useSessionDisfluencies(reconciler.tokens, analysis.wordTags);
  const pace = usePaceEngine();

  // Debug recorder (dev + ?debug=1 only).
  useRecPipelineTaps({
    acoustic: acoustic.events,
    sensor: sensor.events,
    tokens: reconciler.tokens,
    wordTags: analysis.wordTags,
    pauses: analysis.pauseEvents,
  });

  // ── Live call state ────────────────────────────────────────────────────
  const [phase, setPhase] = useState<CallPhase>("idle");
  const [liveState, setLiveState] = useState<LiveCallState>("idle");
  const [context, setContext] = useState<CallContext | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [customerPartial, setCustomerPartial] = useState("");
  const [userPartial, setUserPartial] = useState("");
  const [customerSpeaking, setCustomerSpeaking] = useState(false);
  const [interruptedAt, setInterruptedAt] = useState(0);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [micMissing, setMicMissing] = useState(false);
  const [sttNote, setSttNote] = useState(false);
  const [outcome, setOutcome] = useState<CallOutcome | null>(null);
  const [report, setReport] = useState<SalesReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [intensity, setIntensityState] = useState<Intensity>(readIntensity);
  const [patientListener, setPatientState] = useState<boolean>(readPatient);
  const [callType, setCallTypeState] = useState<CallType>(readCallType);
  const callTypeRef = useRef(callType);
  callTypeRef.current = callType;
  const setCallType = useCallback((v: CallType) => {
    setCallTypeState(v);
    try {
      localStorage.setItem(CALL_TYPE_KEY, v);
    } catch {
      /* private mode */
    }
  }, []);
  /** Technical status (never acted out by the customer). */
  const [techNote, setTechNote] = useState<"mic-silent" | null>(null);
  const [lastLatency, setLastLatency] = useState<ReplyLatency | null>(null);
  const intensityRef = useRef(intensity);
  intensityRef.current = intensity;
  const patientRef = useRef(patientListener);
  patientRef.current = patientListener;
  const setIntensity = useCallback((v: Intensity) => {
    setIntensityState(v);
    try {
      localStorage.setItem(INTENSITY_KEY, v);
    } catch {
      /* private mode */
    }
  }, []);
  const setPatientListener = useCallback((v: boolean) => {
    setPatientState(v);
    try {
      localStorage.setItem(PATIENT_KEY, v ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, []);
  useRecTap("closer.transcript", transcript, (_l, i) => String(i));

  // ── Refs (escape hatch for callbacks/timers) ──────────────────────────
  const phaseRef = useRef<CallPhase>("idle");
  const liveStateRef = useRef<LiveCallState>("idle");
  const contextRef = useRef<CallContext | null>(null);
  const transcriptRef = useRef<TranscriptLine[]>([]);
  const elapsedRef = useRef(0);
  const endedRef = useRef(false);
  const customerTurnRef = useRef("");
  const seenFinalsRef = useRef<Set<object>>(new Set());
  const seenUserTranscriptRef = useRef<Set<string>>(new Set());
  const userPartialRef = useRef("");
  const customerPartialRef = useRef("");
  const lastCustomerTextRef = useRef("");
  const lastUserTextRef = useRef("");
  const micActiveRef = useRef(false);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const softHangupCountRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  // One user turn = everything the caller says between two customer turns.
  // Speechmatics finals are the single source; Gemini's own transcription of
  // the caller is used only when Speechmatics gave nothing for that turn.
  const userTurnRef = useRef("");
  const userTurnAtRef = useRef<number | null>(null);
  const geminiUserTurnRef = useRef("");
  /** Session time (s) where the current user turn's window starts (the end
   *  of the previous one). */
  const turnBoundaryRef = useRef<number | null>(null);
  /** Committed user lines and their time windows: a late Speechmatics final
   *  goes to the line whose window it starts in, replacing a Gemini fallback. */
  const userLineWindowsRef = useRef<{ idx: number; from: number; to: number; smText: string }[]>([]);
  // Silence / mic health
  const lastChunkAtRef = useRef(0);
  const lastVoiceAtRef = useRef(0);
  const lastSoundAtRef = useRef(0);
  const customerDoneAtRef = useRef(0);
  const nudgedRef = useRef(false);
  const silenceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Hidden pipeline refs — captured at call end BEFORE the reconciler clears.
  const finalTokensRef = useRef<TranscriptToken[]>([]);
  const finalHiddenKeysRef = useRef<string[]>([]);
  const sessionIdRef = useRef<string>(`closer-${Date.now().toString(36)}`);
  const markersRef = useRef<SessionMarker[]>([]);
  const userRef = useRef<UserAccount | null>(null);
  useEffect(() => {
    if (!user) return;
    userRef.current = { id: user.id, isLocal };
  }, [user, isLocal]);

  // Keep the hidden pipeline's final token array mirrored while live.
  const mergedDuplicateKeys = useMemo(
    () => new Set([...recovery.duplicateKeys, ...reconciler.hiddenSpeechmaticsKeys]),
    [recovery.duplicateKeys, reconciler.hiddenSpeechmaticsKeys]
  );
  useEffect(() => {
    if (isLive) {
      finalTokensRef.current = reconciler.tokens;
      finalHiddenKeysRef.current = Array.from(mergedDuplicateKeys);
    }
  }, [isLive, reconciler.tokens, mergedDuplicateKeys]);

  const setPhaseBoth = useCallback((p: CallPhase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const setLiveStateBoth = useCallback((s: LiveCallState) => {
    liveStateRef.current = s;
    setLiveState(s);
  }, []);

  /** Whitespace-normalise a transcript line (for fuzzy duplicate detection). */
  const norm = useCallback((s: string) => s.replace(/\s+/g, " ").trim(), []);

  /** True when two transcript lines are the same words (case-insensitive). */
  const normCompare = useCallback(
    (a: string, b: string) => norm(a.toLowerCase()) === norm(b.toLowerCase()),
    [norm]
  );

  const pushLine = useCallback((role: "user" | "customer", text: string) => {
    const line: TranscriptLine = {
      role,
      text,
      atSec: Math.round(elapsedRef.current),
    };
    transcriptRef.current = [...transcriptRef.current, line];
    setTranscript(transcriptRef.current);
  }, []);

  useEffect(() => {
    micActiveRef.current = mic.isActive;
  }, [mic.isActive]);

  /** Show the caller's turn so far (finals + the trailing partial). */
  const showUserPartial = useCallback((extra = "") => {
    const t = tidyTurn(appendWords(userTurnRef.current, extra)).replace(/\.$/, "");
    userPartialRef.current = t;
    setUserPartial(t);
  }, []);

  /** Close the caller's turn: ONE transcript line, as a proper sentence. */
  const commitUserTurn = useCallback(() => {
    const smText = userTurnRef.current;
    const text = tidyTurn(smText) || tidyTurn(geminiUserTurnRef.current);
    const at = userTurnAtRef.current;
    const from = turnBoundaryRef.current ?? 0;
    const to = mic.getStreamTime() ?? from;
    userTurnRef.current = "";
    geminiUserTurnRef.current = "";
    userTurnAtRef.current = null;
    turnBoundaryRef.current = to;
    userPartialRef.current = "";
    setUserPartial("");
    if (!text || phaseRef.current !== "live") return;
    if (normCompare(text, lastUserTextRef.current)) return;
    lastUserTextRef.current = text;
    const line: TranscriptLine = { role: "user", text, atSec: Math.round(at ?? elapsedRef.current) };
    userLineWindowsRef.current.push({ idx: transcriptRef.current.length, from, to, smText });
    transcriptRef.current = [...transcriptRef.current, line];
    setTranscript(transcriptRef.current);
  }, [mic, normCompare]);

  // ── Speechmatics finals → the caller's current turn ────────────────
  useEffect(() => {
    let partial = "";
    for (const chunk of stt.transcripts) {
      if (!chunk.isFinal) {
        partial = chunk.text;
        continue;
      }
      if (seenFinalsRef.current.has(chunk)) continue;
      seenFinalsRef.current.add(chunk);
      const text = chunk.text.trim();
      if (!text || phaseRef.current !== "live") continue;
      const boundary = turnBoundaryRef.current;
      if (boundary != null && chunk.startTime < boundary - 0.2) {
        // A late final from a turn already shown: it belongs to the line
        // whose window it starts in (Speechmatics text replaces a fallback).
        const w = [...userLineWindowsRef.current].reverse().find((x) => chunk.startTime >= x.from - 0.2);
        const line = w ? transcriptRef.current[w.idx] : undefined;
        if (w && line) {
          w.smText = appendWords(w.smText, text);
          const amended = { ...line, text: tidyTurn(w.smText) || line.text };
          transcriptRef.current = transcriptRef.current.map((l, i) => (i === w.idx ? amended : l));
          setTranscript(transcriptRef.current);
          continue;
        }
      }
      if (userTurnAtRef.current == null) userTurnAtRef.current = elapsedRef.current;
      userTurnRef.current = appendWords(userTurnRef.current, text);
    }
    if (phaseRef.current === "live" && (userTurnRef.current || partial)) {
      if (userTurnAtRef.current == null && partial) userTurnAtRef.current = elapsedRef.current;
      showUserPartial(partial);
    }
  }, [stt.transcripts, showUserPartial]);

  // ── Gemini's transcription of the caller: fallback only ─────────────
  const onUserFinalTranscript = useCallback((text: string) => {
    const t = text.trim();
    if (!t || phaseRef.current !== "live") return;
    geminiUserTurnRef.current = mergePiece(geminiUserTurnRef.current, t);
    if (userTurnAtRef.current == null) userTurnAtRef.current = elapsedRef.current;
  }, []);

  // ── Report generation (server-side Gemini, fallback to instant stats) ─
  const generateReport = useCallback(async (reason: CallOutcome) => {
    const ctx = contextRef.current;
    if (!ctx) return;
    // "You're the customer" calls have no sales report: the call screen's
    // summary shows the goal and the transcript (the report function only
    // knows sales calls; scoring these needs a redeploy).
    if (ctx.callType === "customer") {
      setReport(null);
      setReportLoading(false);
      return;
    }
    setReportLoading(true);
    setReportError(null);
    try {
      // The function owns the prompt and schema; we send only the scenario
      // id, the (capped) transcript, the duration and how the call ended
      // (the server tells the model not to blame the caller for a dropped
      // line). Check locally first so
      // a call with nothing to report doesn't spend a daily grant.
      const scenarioId = encodeScenarioId(ctx);
      if (!scenarioId) throw new Error("this call's scenario isn't in the catalog");
      const payload = {
        scenarioId,
        transcript: capTranscript(transcriptRef.current),
        durationSeconds: Math.max(0, Math.min(3600, Math.round(elapsedRef.current))),
        ...(toReportOutcome(reason) ? { outcome: toReportOutcome(reason)! } : {}),
      };
      const check = validateCloserReportInput(payload);
      if (!check.ok) throw new Error(`no AI report: ${check.error}`);
      const raw = await callProviderFunction("closer-report", "report", payload);
      const parsed = normalizeReport(raw);
      if (!parsed) throw new Error("report was not parseable");
      setReport(parsed);
    } catch (err: any) {
      setReportError(String(err?.message || err));
      setReport(
        fallbackReport(ctx, transcriptRef.current, elapsedRef.current, reason)
      );
    } finally {
      setReportLoading(false);
    }
  }, []);

  // ── End call + stop everything ───────────────────────────────────────
  const endCall = useCallback(
    (reason: CallOutcome) => {
      if (endedRef.current) return;
      endedRef.current = true;
      if (tickRef.current) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (silenceTimerRef.current) {
        clearInterval(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      commitUserTurn();
      setOutcome(reason);
      setCustomerSpeaking(false);
      setCustomerPartial("");
      setUserPartial("");
      mic.stop();
      stt.disconnect();
      dg.disconnect();
      live.close();
      playHangupTone();
      setLiveStateBoth("ended");
      setPhaseBoth("ended");
      void generateReport(reason);

      // ── HIDDEN FREE-SPEECH DATA → after-session analysis ─────────────
      // The SAME data Free Speech collects is captured BEFORE the pipeline
      // resets, persisted the same way, and the same /analysis experience
      // is produced after the call ends.
      const ctx = contextRef.current;
      if (ctx) {
        captureSpeechData(ctx);
      }
    },
    [mic, stt, dg, live, generateReport, setPhaseBoth, setLiveStateBoth, commitUserTurn]
  );

  const endCallRef = useRef(endCall);
  endCallRef.current = endCall;

  // ── Capture the hidden speech data → persist → store the analysis
  //    payload in a ref so CloserMode can route to /analysis. ────────────
  const speechPayloadRef = useRef<any>(null);
  const captureSpeechData = useCallback(
    (ctx: CallContext) => {
      try {
        const smSnapshot = stt.snapshotTranscripts();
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
        const finalMarkers = markersRef.current;

        const payload = buildAnalysisPayload({
          sessionId,
          topic: `Closer Call — ${ctx.product} (${ctx.customerName})`,
          mode: "closer",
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
        });
        speechPayloadRef.current = payload;
        rec.review({ speech: payload, transcript: transcriptRef.current });
        void rec.end("call-end");

        diagBanner("CLOSER SESSION END — hidden speech analysis", {
          product: ctx.product,
          ts: new Date().toISOString(),
          words: finalTranscripts.reduce((n, c) => n + (c.isFinal ? c.words.length : 0), 0),
          mergedEvents: all.map((e) => `${e.type}@${e.startTime.toFixed(2)}`),
          savedTranscriptTokens: finalTokens.length,
          savedDisfluencies: finalDisfluencies.map((d) => `${d.type}:"${d.word}"@${d.timeMs}ms`),
          score: payload.overallScore,
        });

        try {
          persistSessionDisfluencies({
            sessionId,
            topic: `Closer Call — ${ctx.product} (${ctx.customerName})`,
            recordedAt: new Date().toISOString(),
            items: finalDisfluencies,
          } satisfies SessionDisfluencySnapshot);
        } catch {
          // non-critical — history persistence is best-effort
        }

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
      } catch {
        // Speech analysis is best-effort — the sales report still shows.
      }
    },
    [stt, mergedFinalChunks, acoustic, sensor, pace, disfluencyCollector, recovery.annotations, saveSessionData]
  );

  // ── Hang-up decision (final intent only, with a recovery window) ──────
  const scheduleHangup = useCallback((delayMs = 700) => {
    window.setTimeout(() => endCallRef.current("customer-hung-up"), delayMs);
  }, []);

  // ── Reconnect after a transient socket drop (NOT a hang-up) ────────────
  const handleReconnect = useCallback(async () => {
    if (endedRef.current) return;
    setLiveStateBoth("reconnecting");
    if (reconnectAttemptRef.current >= 3) {
      // Give up after a few clean attempts — the connection is truly gone.
      endCallRef.current("connection-lost");
      return;
    }
    reconnectAttemptRef.current += 1;
    const ok = await live.reconnect();
    if (endedRef.current) return;
    if (ok) {
      reconnectAttemptRef.current = 0;
      setLiveStateBoth("connected");
      return;
    }
    // Retry with backoff: 1.5s, 3s, 6s…
    const delay = 1500 * 2 ** (reconnectAttemptRef.current - 1);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = window.setTimeout(
      () => void handleReconnect(),
      Math.min(delay, 8000)
    );
  }, [live, setLiveStateBoth]);

  // ── Connect the live call (after the ringing phase) ──────────────────
  const connectCall = useCallback(async () => {
    const ctx = contextRef.current;
    if (!ctx || endedRef.current) return;
    setPhaseBoth("connecting");
    setLiveStateBoth("connecting");
    rec.begin("closer", sessionIdRef.current, { ...ctx });

    // One mic stream feeds ALL lanes: Speechmatics (user transcript),
    // Deepgram (hidden disfluency detection) and Gemini Live (customer
    // hears the user + barge-in VAD).
    mic.setOnAudioData((chunk, startSample) => {
      let e = 0;
      let peak = 0;
      for (let i = 0; i < chunk.length; i++) {
        const v = chunk[i];
        e += v * v;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      const now = Date.now();
      lastChunkAtRef.current = now;
      if (peak > 1e-4) lastSoundAtRef.current = now; // not digital silence (muted / dead mic)
      if (Math.sqrt(e / Math.max(1, chunk.length)) > VOICE_RMS) {
        lastVoiceAtRef.current = now;
        nudgedRef.current = false;
      }
      stt.sendAudio(chunk, startSample);
      dg.sendAudio(chunk, startSample);
      live.sendPcm(chunk);
    });

    await mic.start();
    window.setTimeout(() => setMicMissing(!micActiveRef.current), 450);

    stt.connect();
    dg.connect();
    setIsLive(true);

    const level = INTENSITIES[ctx.intensity ?? DEFAULT_INTENSITY];
    live.start(buildCallPrompt(ctx), {
      onOpen: () => {
        setPhaseBoth("live");
        setLiveStateBoth("connected");
        if (tickRef.current) clearInterval(tickRef.current);
        tickRef.current = setInterval(() => {
          elapsedRef.current += 0.25;
          setElapsed(elapsedRef.current);
          if (elapsedRef.current >= MAX_CALL_SECONDS) {
            endCallRef.current("timeout");
          }
        }, 250);
        // Silence and mic health, checked twice a second.
        if (silenceTimerRef.current) clearInterval(silenceTimerRef.current);
        customerDoneAtRef.current = 0;
        silenceTimerRef.current = setInterval(() => {
          if (phaseRef.current !== "live" || endedRef.current) return;
          const now = Date.now();
          // Technical: no audio at all, or digital silence, for 3 s → status
          // line for the caller; the customer is NOT told (not acted out).
          const micDead = now - lastChunkAtRef.current > 3000 || now - lastSoundAtRef.current > 3000;
          setTechNote(micDead ? "mic-silent" : null);
          if (micDead || level.silenceNudgeSec == null) return;
          const done = customerDoneAtRef.current;
          if (!done || customerTurnRef.current || nudgedRef.current) return;
          const quietSince = Math.max(done, lastVoiceAtRef.current);
          const quietSec = (now - quietSince) / 1000;
          const wait = level.silenceNudgeSec + (patientRef.current ? 4 : 0);
          if (quietSec >= wait) {
            nudgedRef.current = true;
            live.sendNote(`[the caller has been quiet for ${Math.round(quietSec)} seconds]`);
          }
        }, 500);
      },
      onAiText: (piece) => {
        // Output transcription arrives in pieces: build ONE customer line.
        if (!customerTurnRef.current) commitUserTurn(); // the caller's turn is over
        customerTurnRef.current = mergePiece(customerTurnRef.current, piece);
        customerPartialRef.current = customerTurnRef.current.trim();
        setCustomerPartial(customerPartialRef.current);
        setCustomerSpeaking(true);
        setLiveStateBoth("customer_speaking");
      },
      onLatency: (l) => setLastLatency(l),
      onTurnComplete: () => {
        customerDoneAtRef.current = Date.now();
        nudgedRef.current = false;
        const text = tidyTurn(customerTurnRef.current);
        customerTurnRef.current = "";
        customerPartialRef.current = "";
        setCustomerPartial("");
        setCustomerSpeaking(false);
        setLiveStateBoth("connected");
        if (!text) return;
        if (normCompare(text, lastCustomerTextRef.current)) return;
        lastCustomerTextRef.current = text;
        pushLine("customer", text);

        // The customer's final goodbye — unambiguous, no recovery.
        if (FINAL_HANGUP_RE.test(text)) {
          scheduleHangup();
          return;
        }

        // Soft leave-attempt — give the salesperson a chance to recover.
        if (SOFT_HANGUP_RE.test(text)) {
          softHangupCountRef.current += 1;
          if (softHangupCountRef.current >= 3) {
            scheduleHangup();
          }
        } else {
          softHangupCountRef.current = 0;
        }
      },
      onInterrupted: () => {
        // The customer was cut off: keep what they did say, marked as cut
        // off, so the NEXT turn doesn't merge with it.
        const cut = tidyTurn(customerTurnRef.current).replace(/[.!?]$/, "");
        if (cut && !normCompare(cut, lastCustomerTextRef.current)) {
          lastCustomerTextRef.current = cut;
          pushLine("customer", `${cut}—`);
        }
        customerTurnRef.current = "";
        customerPartialRef.current = "";
        setCustomerPartial("");
        setInterruptedAt(Date.now());
        setLiveStateBoth("interrupted");
        window.setTimeout(() => {
          if (phaseRef.current === "live" && !endedRef.current) {
            setLiveStateBoth("connected");
          }
        }, 1200);
      },
      onBargeIn: () => {
        // Client-side VAD cut the customer's audio locally (Gemini 3.1 edge
        // case: server may not emit `interrupted` when the user is already
        // speaking as the model's turn begins). The customer's line stays
        // one line: the server's `interrupted` (or turnComplete) closes it.
        setInterruptedAt(Date.now());
      },
      onUserTranscript: (text) => {
        // Speechmatics drives the visible partial; Gemini's is shown only
        // while Speechmatics has nothing for this turn.
        if (!userTurnRef.current && text) {
          const t = tidyTurn(text).replace(/\.$/, "");
          userPartialRef.current = t;
          setUserPartial(t);
        }
        setLiveStateBoth("user_speaking");
      },
      onUserFinalTranscript: onUserFinalTranscript,
      onError: (err) => {
        setLiveError(err);
        setLiveStateBoth("error");
        setPhaseBoth("error");
      },
      onClose: () => {
        // Unexpected socket close mid-call is almost always a transient
        // network blip — NOT the customer hanging up.
        if (phaseRef.current === "live" && !endedRef.current) {
          void handleReconnect();
        }
      },
      // Snapshot the conversation so far — used to re-hydrate the customer's
      // memory if the Live socket drops and reconnects mid-call.
      getHistory: () =>
        transcriptRef.current.map((l) => ({ role: l.role, text: l.text })),
    }, { silenceDurationMs: turnSilenceMs(ctx.intensity ?? DEFAULT_INTENSITY, patientRef.current), greet: true });
  }, [mic, stt, dg, live, pushLine, setPhaseBoth, setLiveStateBoth, onUserFinalTranscript, handleReconnect, commitUserTurn]);

  // ── Flow actions ──────────────────────────────────────────────────────
  /** The call is set up: show its role card before dialling. */
  const brief = useCallback(
    (ctx: CallContext) => {
      contextRef.current = ctx;
      setContext(ctx);
      setPhaseBoth("brief");
    },
    [setPhaseBoth]
  );

  const pickServiceCall = useCallback(() => {
    const level = intensityRef.current;
    const prev = contextRef.current?.scenarioId;
    let s = pickServiceScenario();
    for (let i = 0; i < 5 && s.id === prev; i++) s = pickServiceScenario();
    brief({
      callType: "customer",
      scenarioId: s.id,
      product: s.business.split(",")[0],
      customerName: s.staff.name,
      persona: s.staff.who,
      mood: s.staff.mood,
      attitude: pickAttitude(level),
      intensity: level,
    });
  }, [brief]);

  const beginRoulette = useCallback(() => {
    if (callTypeRef.current === "customer") pickServiceCall();
    else setPhaseBoth("roulette");
  }, [setPhaseBoth, pickServiceCall]);

  const onRouletteLand = useCallback(
    (product: string) => {
      const level = intensityRef.current;
      brief({
        callType: "sell",
        product,
        customerName: pickName(),
        persona: pickPersona(),
        mood: pickMood(),
        attitude: pickAttitude(level),
        intensity: level,
      });
    },
    [brief]
  );

  /** From the role card: dial. */
  const placeCall = useCallback(() => {
    if (!contextRef.current || phaseRef.current !== "brief") return;
    sessionIdRef.current = `closer-${Date.now().toString(36)}`;
    markersRef.current = [];
    finalTokensRef.current = [];
    finalHiddenKeysRef.current = [];
    setPhaseBoth("ringing");
    setLiveStateBoth("ringing");
    // Random 2–5s of ringing before they answer.
    const delay = 2000 + Math.random() * 3000;
    window.setTimeout(() => void connectCall(), delay);
  }, [connectCall, setPhaseBoth, setLiveStateBoth]);

  /** From the role card: a different call of the same type. */
  const anotherCall = useCallback(() => {
    if (callTypeRef.current === "customer") pickServiceCall();
    else setPhaseBoth("roulette");
  }, [pickServiceCall, setPhaseBoth]);

  const endCallByUser = useCallback(() => endCall("user-ended"), [endCall]);

  /** "I'm done": the caller ends their own turn (no waiting for silence). */
  const finishMyTurn = useCallback(() => {
    if (phaseRef.current !== "live") return;
    live.endUserTurn();
  }, [live]);

  const reset = useCallback(() => {
    endedRef.current = false;
    seenFinalsRef.current = new Set();
    seenUserTranscriptRef.current = new Set();
    customerTurnRef.current = "";
    customerPartialRef.current = "";
    lastCustomerTextRef.current = "";
    lastUserTextRef.current = "";
    userPartialRef.current = "";
    elapsedRef.current = 0;
    softHangupCountRef.current = 0;
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    transcriptRef.current = [];
    userTurnRef.current = "";
    geminiUserTurnRef.current = "";
    userTurnAtRef.current = null;
    turnBoundaryRef.current = null;
    userLineWindowsRef.current = [];
    customerDoneAtRef.current = 0;
    nudgedRef.current = false;
    if (silenceTimerRef.current) {
      clearInterval(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    setTechNote(null);
    setLastLatency(null);
    setTranscript([]);
    setElapsed(0);
    setContext(null);
    setOutcome(null);
    setReport(null);
    setReportError(null);
    setLiveError(null);
    setMicMissing(false);
    setSttNote(false);
    setInterruptedAt(0);
    setCustomerPartial("");
    setUserPartial("");
    setCustomerSpeaking(false);
    speechPayloadRef.current = null;
    setLiveStateBoth("idle");
    setPhaseBoth("idle");
  }, [setPhaseBoth, setLiveStateBoth]);

  useEffect(() => {
    if (stt.status === "error") setSttNote(true);
  }, [stt.status]);

  useEffect(
    () => () => {
      if (tickRef.current) clearInterval(tickRef.current);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (silenceTimerRef.current) clearInterval(silenceTimerRef.current);
    },
    []
  );

  return {
    phase,
    liveState,
    context,
    elapsed,
    transcript,
    customerPartial,
    userPartial,
    customerSpeaking,
    interruptedAt,
    liveError,
    micMissing,
    sttNote,
    liveStatus: live.status,
    sttStatus: stt.status,
    speakingLevel: mic.level,
    outcome,
    report,
    reportLoading,
    reportError,
    speechPayload: speechPayloadRef.current,
    beginRoulette,
    onRouletteLand,
    placeCall,
    anotherCall,
    callType,
    setCallType,
    endCallByUser,
    finishMyTurn,
    reset,
    intensity,
    setIntensity,
    patientListener,
    setPatientListener,
    techNote,
    lastLatency,
  };
}
