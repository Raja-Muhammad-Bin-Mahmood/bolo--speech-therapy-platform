import { useRef, useCallback, useEffect, useState } from "react";
import { callProviderFunction } from "../lib/providerAccess";
import * as rec from "../lib/debug/recorder";
import {
  AudioBacklog,
  IDLE_HEALTH,
  INTENTIONAL_CLOSE,
  MAX_RECONNECT_ATTEMPTS,
  healthChanged,
  isRetryableConnectError,
  reconnectDelayMs,
  resumeSample,
  socketLagSec,
  streamingState,
  toPcm16,
  type LinkHealth,
} from "../lib/providerStream";

// ─── Types ──────────────────────────────────────────────────────────────

export interface TranscriptWord {
  word: string;
  startTime: number;
  endTime: number;
  confidence?: number;
}

export interface TranscriptChunk {
  text: string;
  /** True for AddPartialTranscript (interim hypothesis), false for AddTranscript (final). */
  isFinal: boolean;
  /** Alias of !isFinal — structured token metadata for the UI. */
  isPartial: boolean;
  words: TranscriptWord[];
  /** Index of the utterance this chunk belongs to (increments on EndOfUtterance) */
  utterance?: number;
  /** Start time (seconds, session audio clock) of the first word in this chunk. */
  startTime: number;
  /** End time (seconds, session audio clock) of the last word in this chunk. */
  endTime: number;
}

export interface SpeechmaticsWSState {
  status: "idle" | "connecting" | "connected" | "disconnected" | "error";
  transcripts: TranscriptChunk[];
  /** Number of EndOfUtterance messages received (line-break signal) */
  utteranceCount: number;
  error: string | null;
  /** Transport health: slow upload, reconnecting, lost (lib/providerStream). */
  health: LinkHealth;
}

// ─── Speechmatics endpoint (eu2 region, language pinned via path) ────────

const WS_URL = "wss://eu2.rt.speechmatics.com/v2/en";
/** Bytes per sample sent: PCM16 (half the upload of the old float32). */
const BYTES_PER_SAMPLE = 2;
/** No message from Speechmatics for this long while streaming → reconnect. */
const SILENCE_TIMEOUT_MS = 15000;

// ─── Hook ───────────────────────────────────────────────────────────────
//
// NOTE — no disfluency/filler filtering exists in this module, on purpose.
// The Speechmatics request disables filtering (remove_disfluencies: false)
// and the parser below stores the returned word text VERBATIM.
//
// Transport (Phase 2): audio is kept from the first captured sample and
// flushed once Speechmatics confirms RecognitionStarted, so nothing said
// while the socket was connecting is lost. Word times are placed on the
// session audio clock: streamStartSample / rate + Speechmatics time. A
// dropped or stalled socket reconnects and resumes from the end of the last
// final word. finish() sends EndOfStream and waits for EndOfTranscript.

export function useSpeechmaticsWS() {
  const [state, setState] = useState<SpeechmaticsWSState>({
    status: "idle",
    transcripts: [],
    utteranceCount: 0,
    error: null,
    health: IDLE_HEALTH,
  });
  const wsRef = useRef<WebSocket | null>(null);
  const transcriptsRef = useRef<TranscriptChunk[]>([]);
  // Strict two-way handshake: Speechmatics must send RecognitionStarted
  // BEFORE any audio is allowed to flow. Sending audio earlier makes
  // Speechmatics permanently drop the connection in silence.
  const isReadyRef = useRef(false);
  const lastActivityRef = useRef(0);
  const watchdogRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const utteranceCountRef = useRef(0);

  const backlogRef = useRef(new AudioBacklog());
  /** A session is running: connect() was called and neither disconnect() nor finish() ended it. */
  const activeRef = useRef(false);
  /** Stop was pressed: EndOfStream is (or will be) sent; no reconnects. */
  const finishingRef = useRef(false);
  const finishDoneRef = useRef<(() => void) | null>(null);
  const attemptsRef = useRef(0);
  const reconnectsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** End (session seconds) of the last final word — where a reconnect resumes. */
  const lastFinalEndRef = useRef<number | null>(null);
  /** Session seconds of the current stream's first sample (its t = 0). */
  const streamStartSecRef = useRef(0);
  /** The previous stream's first sample (resume point if nothing was finalized). */
  const prevStreamStartRef = useRef<number | null>(null);
  const healthRef = useRef<LinkHealth>(IDLE_HEALTH);
  const generationRef = useRef(0);

  const setHealth = useCallback((next: LinkHealth) => {
    if (!healthChanged(healthRef.current, next)) return;
    healthRef.current = next;
    setState((prev) => ({ ...prev, health: next }));
  }, []);

  const stopWatchdog = () => {
    if (watchdogRef.current) {
      clearInterval(watchdogRef.current);
      watchdogRef.current = null;
    }
  };

  const resolveFinish = () => {
    const done = finishDoneRef.current;
    finishDoneRef.current = null;
    done?.();
  };

  /** Send every buffered sample not yet sent on this stream. */
  const drain = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !isReadyRef.current) return;
    const b = backlogRef.current;
    b.drain((data, start) => {
      rec.sent("speechmatics", start, data.length);
      ws.send(toPcm16(data));
    });
    if (b.streamStartSec != null) streamStartSecRef.current = b.streamStartSec;
  }, []);

  const sendEndOfStream = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !isReadyRef.current) return false;
    drain();
    const msg = { message: "EndOfStream", last_seq_no: backlogRef.current.messagesOnStream };
    ws.send(JSON.stringify(msg));
    rec.log("ws.speechmatics.end-of-stream", msg);
    return true;
  }, [drain]);

  // ── Open one socket (first connection or a reconnect) ─────────────────
  const openSocket = useCallback(
    async (isReconnect: boolean) => {
      const generation = ++generationRef.current;
      isReadyRef.current = false;
      try {
        // Short-lived JWT from the signed-in edge function.
        const { token: jwt } = await callProviderFunction<{ token?: string }>(
          "speechmatics-token",
          "transcription"
        );
        if (!jwt) throw new Error("No JWT in response");
        if (generation !== generationRef.current || !activeRef.current) return;

        const ws = new WebSocket(`${WS_URL}?jwt=${encodeURIComponent(jwt)}`);
        wsRef.current = ws;
        rec.log("ws.speechmatics.create", { reconnect: isReconnect });

        ws.onopen = () => {
          rec.log("ws.speechmatics.open");
          if (!isReconnect) setState((prev) => ({ ...prev, status: "connected", error: null }));
          lastActivityRef.current = Date.now();

          // StartRecognition (v2 schema). `transcript_filtering_config` sits
          // INSIDE `transcription_config`; `remove_disfluencies: false` keeps
          // fillers and raw disfluent forms verbatim. Audio is PCM16 (half
          // the upload of float32; Phase 2 — a weak uplink stalled sessions).
          const config = {
            message: "StartRecognition",
            audio_format: {
              type: "raw",
              encoding: "pcm_s16le",
              sample_rate: backlogRef.current.sampleRate,
            },
            transcription_config: {
              language: "en",
              model: "enhanced",
              enable_partials: true,
              max_delay: 0.8,
              conversation_config: {
                end_of_utterance_silence_trigger: 0.7,
              },
              transcript_filtering_config: {
                remove_disfluencies: false,
              },
            },
          };
          ws.send(JSON.stringify(config));
          rec.log("ws.speechmatics.send-config", { config });

          // Watchdog: nothing from Speechmatics for 15 s while streaming
          // (it acks every chunk with AudioAdded) → the link is stalled;
          // close it and reconnect instead of failing silently.
          lastActivityRef.current = Date.now();
          stopWatchdog();
          watchdogRef.current = setInterval(() => {
            if (wsRef.current !== ws) return;
            const idle = Date.now() - lastActivityRef.current;
            if (idle > SILENCE_TIMEOUT_MS && !finishingRef.current) {
              rec.log("ws.speechmatics.stalled", { idleMs: idle });
              stopWatchdog();
              try {
                ws.close(4000, "stalled");
              } catch {
                // already closing
              }
            }
          }, 2000);
        };

        ws.onmessage = (event) => {
          if (wsRef.current !== ws) return;
          rec.providerMessage("speechmatics", event.data);
          let msg: any;
          try {
            msg = JSON.parse(event.data as string);
          } catch {
            return; // non-JSON frames — ignore
          }
          if (!msg || typeof msg !== "object") return;
          lastActivityRef.current = Date.now();

          if (msg.message === "RecognitionStarted") {
            isReadyRef.current = true;
            attemptsRef.current = 0;
            const b = backlogRef.current;
            b.beginStream(
              isReconnect
                ? resumeSample(lastFinalEndRef.current, prevStreamStartRef.current, b.sampleRate)
                : undefined
            );
            drain();
            prevStreamStartRef.current = b.streamStart;
            rec.log("ws.speechmatics.stream", { sample: b.streamStart, reconnect: isReconnect });
            setHealth({ state: "live", lagSec: 0, reconnects: reconnectsRef.current });
            if (finishingRef.current) sendEndOfStream();
            return;
          }

          if (msg.message === "EndOfTranscript") {
            rec.log("ws.speechmatics.end-of-transcript");
            try {
              ws.close(INTENTIONAL_CLOSE, "Session ended");
            } catch {
              // already closing
            }
            resolveFinish();
            return;
          }

          if (msg.message === "Error" || msg.message === "Warning") {
            console.error("SPEECHMATICS SERVER ERROR:", msg);
            setState((prev) => ({
              ...prev,
              status: msg.message === "Error" ? "error" : prev.status,
              error: msg.reason || msg.type || msg.message || "Speechmatics API error",
            }));
            return;
          }

          if (msg.message === "EndOfUtterance") {
            utteranceCountRef.current += 1;
            setState((prev) => ({ ...prev, utteranceCount: utteranceCountRef.current }));
            return;
          }

          if (msg.message === "AudioAdded" || !Array.isArray(msg.results) || msg.results.length === 0) {
            return;
          }

          const isFinal = msg.message === "AddTranscript";
          const t0 = streamStartSecRef.current;
          const after = isFinal ? lastFinalEndRef.current : null;
          let words: TranscriptWord[] = msg.results.map((r: any) => ({
            word: r.alternatives?.[0]?.content || r.content || "",
            startTime: t0 + (r.start_time || 0),
            endTime: t0 + (r.end_time || 0),
            confidence: r.alternatives?.[0]?.confidence ?? 0.9,
          }));
          // After a reconnect the resumed audio overlaps the last final word
          // by up to one word: drop finals that start before it ended.
          if (after != null) words = words.filter((w) => w.startTime >= after - 0.03);
          if (words.length === 0) return;
          if (isFinal) {
            const end = Math.max(...words.map((w) => w.endTime));
            lastFinalEndRef.current = Math.max(lastFinalEndRef.current ?? 0, end);
          }
          // Verbatim join — no cleanup, no normalization, no dedup.
          const text = words.map((w) => w.word).join(" ");

          const chunk: TranscriptChunk = {
            text,
            isFinal,
            isPartial: !isFinal,
            words,
            utterance: utteranceCountRef.current,
            startTime: words[0].startTime,
            endTime: words[words.length - 1].endTime,
          };

          // A final supersedes the trailing partial that previewed it; a
          // partial replaces the previous partial.
          const finals = transcriptsRef.current.filter((t) => t.isFinal);
          transcriptsRef.current = [...finals, chunk];
          setState((prev) => ({ ...prev, transcripts: transcriptsRef.current }));
        };

        ws.onerror = () => {
          rec.log("ws.speechmatics.error");
        };

        ws.onclose = (ev: CloseEvent) => {
          rec.log("ws.speechmatics.close", { code: ev.code, reason: ev.reason, clean: ev.wasClean });
          if (wsRef.current !== ws) return;
          stopWatchdog();
          wsRef.current = null;
          isReadyRef.current = false;
          if (!activeRef.current || finishingRef.current) {
            resolveFinish();
            setState((prev) => ({ ...prev, status: "disconnected" }));
            return;
          }
          scheduleReconnectRef.current(`closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ""}`);
        };
      } catch (err: any) {
        rec.log("ws.speechmatics.connect-failed", { error: String(err?.message || err) });
        if (generation !== generationRef.current || !activeRef.current) return;
        if (finishingRef.current) {
          resolveFinish();
          return;
        }
        if (!isRetryableConnectError(err)) {
          // Sign-in needed or daily limit: say so; retrying won't help.
          activeRef.current = false;
          healthRef.current = IDLE_HEALTH;
          setState((prev) => ({
            ...prev,
            status: "error",
            error: err?.message || "Unknown error",
            health: IDLE_HEALTH,
          }));
          return;
        }
        scheduleReconnectRef.current(String(err?.message || err), err?.message);
      }
    },
    [drain, sendEndOfStream, setHealth]
  );

  // Reconnect after a drop, with backoff; gives up after a few attempts.
  const scheduleReconnectRef = useRef<(why: string, userMessage?: string) => void>(() => {});
  scheduleReconnectRef.current = (why: string, userMessage?: string) => {
    attemptsRef.current += 1;
    if (attemptsRef.current > MAX_RECONNECT_ATTEMPTS) {
      rec.log("ws.speechmatics.gave-up", { why });
      // The session goes on without this lane; a new connect() may start one.
      activeRef.current = false;
      setHealth({ state: "lost", lagSec: backlogRef.current.unsentSec, reconnects: reconnectsRef.current });
      setState((prev) => ({
        ...prev,
        status: "error",
        error: userMessage || "Speechmatics connection lost",
      }));
      return;
    }
    reconnectsRef.current += 1;
    const delay = reconnectDelayMs(attemptsRef.current);
    rec.log("ws.speechmatics.reconnect", { attempt: attemptsRef.current, delayMs: delay, why });
    setHealth({ state: "reconnecting", lagSec: backlogRef.current.unsentSec, reconnects: reconnectsRef.current });
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      if (activeRef.current && !finishingRef.current) void openSocket(true);
    }, delay);
  };

  // ── Connect (guarded: no-op if a session is already running) ──────────
  const connect = useCallback(async () => {
    if (activeRef.current) {
      console.warn("Speechmatics already connected — skipping duplicate session");
      return;
    }
    activeRef.current = true;
    finishingRef.current = false;
    attemptsRef.current = 0;
    reconnectsRef.current = 0;
    lastFinalEndRef.current = null;
    streamStartSecRef.current = 0;
    prevStreamStartRef.current = null;
    utteranceCountRef.current = 0;
    backlogRef.current.reset();
    transcriptsRef.current = [];
    healthRef.current = { state: "connecting", lagSec: 0, reconnects: 0 };
    setState({
      status: "connecting",
      error: null,
      transcripts: [],
      utteranceCount: 0,
      health: healthRef.current,
    });
    rec.log("ws.speechmatics.connect");
    await openSocket(false);
  }, [openSocket]);

  // ── Audio in: keep it, send it once the stream is ready ───────────────
  const sendAudio = useCallback(
    (buffer: Float32Array, startSample?: number) => {
      if (!activeRef.current || finishingRef.current) return;
      backlogRef.current.push(buffer, startSample);
      drain();
      const ws = wsRef.current;
      const b = backlogRef.current;
      const lag = b.unsentSec + (ws ? socketLagSec(ws.bufferedAmount, BYTES_PER_SAMPLE, b.sampleRate) : 0);
      const h = healthRef.current;
      if (h.state === "live" || h.state === "slow") {
        setHealth({ state: streamingState(lag), lagSec: lag, reconnects: reconnectsRef.current });
      } else if (h.state === "connecting" || h.state === "reconnecting") {
        setHealth({ ...h, lagSec: lag });
      }
    },
    [drain, setHealth]
  );

  /**
   * Stop was pressed: send everything still buffered, then EndOfStream, and
   * wait for Speechmatics' last finals (EndOfTranscript). Resolves at the
   * latest after `timeoutMs` (+ up to 8 s while the upload is behind).
   */
  const finish = useCallback(
    (timeoutMs = 4000): Promise<void> => {
      if (!activeRef.current) return Promise.resolve();
      finishingRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const lag = healthRef.current.lagSec;
      setHealth({ state: "finishing", lagSec: lag, reconnects: reconnectsRef.current });
      return new Promise<void>((resolve) => {
        const wait = timeoutMs + Math.min(8000, Math.round(lag * 1000));
        const timer = setTimeout(() => {
          rec.log("ws.speechmatics.finish-timeout", { waitMs: wait });
          finishDoneRef.current = null;
          resolve();
        }, wait);
        finishDoneRef.current = () => {
          clearTimeout(timer);
          resolve();
        };
        const ws = wsRef.current;
        if (!ws) {
          resolveFinish();
          return;
        }
        // Ready now → EndOfStream; still connecting → sent on RecognitionStarted.
        sendEndOfStream();
      }).finally(() => {
        activeRef.current = false;
        const ws = wsRef.current;
        wsRef.current = null;
        stopWatchdog();
        if (ws) {
          try {
            ws.close(INTENTIONAL_CLOSE, "Session ended");
          } catch {
            // already closed
          }
        }
        isReadyRef.current = false;
        healthRef.current = IDLE_HEALTH;
        setState((prev) => ({ ...prev, status: "idle", health: IDLE_HEALTH }));
      });
    },
    [sendEndOfStream, setHealth]
  );

  // ── Disconnect now (keeps transcripts so final scoring can read them) ──
  const disconnect = useCallback(() => {
    rec.log("ws.speechmatics.disconnect");
    activeRef.current = false;
    generationRef.current += 1;
    stopWatchdog();
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close(INTENTIONAL_CLOSE, "Session ended");
      } catch {
        // already closed
      }
    }
    isReadyRef.current = false;
    resolveFinish();
    healthRef.current = IDLE_HEALTH;
    setState((prev) => ({ ...prev, status: "idle", health: IDLE_HEALTH }));
  }, []);

  // ── Snapshot: copy of the current transcript list (for final scoring) ──
  const snapshotTranscripts = useCallback((): TranscriptChunk[] => {
    return transcriptsRef.current.map((c) => ({
      ...c,
      words: c.words.map((w) => ({ ...w })),
    }));
  }, []);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
      stopWatchdog();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close(INTENTIONAL_CLOSE, "Component unmount");
        wsRef.current = null;
      }
    };
  }, []);

  return { ...state, connect, sendAudio, disconnect, finish, snapshotTranscripts };
}
