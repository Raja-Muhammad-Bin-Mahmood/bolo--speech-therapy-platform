/**
 * BOLO — replay a debug recording through the real pipeline (dev only).
 *
 *   /session?debug=1&replay=<id>[&run=<runId>][&providers=saved|live]
 *
 * • The microphone is replaced by the recording's audio.wav, played into a
 *   MediaStream from the moment the page asks for the mic, so the worklet,
 *   DSP lanes, clock, reconciler, fusion and rendering all run for real.
 * • providers=saved (default): the Speechmatics and Deepgram sockets are
 *   replaced by fakes that replay the recorded provider messages on the
 *   recorded timeline (ms since the session began). No network, no credit.
 *   If the app now starts sending audio at a different sample than it did
 *   live (e.g. after buffering pre-open audio), every provider timestamp is
 *   shifted by the difference, so word times keep pointing at the same audio.
 *   Words spoken before the recorded provider stream began were never
 *   transcribed and stay missing; that needs providers=live.
 * • providers=live: real sockets and real provider calls with the recorded
 *   audio (signed-in account; costs provider credit — ask first).
 *
 * The run is recorded again into recordings/<id>/replays/<runId>/.
 */
import * as rec from "./recorder";
import { decodeWav } from "./wav";

export interface ReplayConfig {
  id: string;
  runId: string;
  providers: "saved" | "live";
}

export interface ReplayInfo {
  config: ReplayConfig;
  mode: string;
  info: Record<string, any>;
  /** Recorded Stop, in ms after the session began. */
  stopAtMs: number;
}

interface Line {
  t: number;
  a: number;
  k: string;
  [key: string]: any;
}

let active: ReplayInfo | null = null;

export function replayConfig(): ReplayConfig | null {
  if (!import.meta.env?.DEV || typeof window === "undefined") return null;
  if (!rec.recorderEnabled()) return null;
  const q = new URLSearchParams(window.location.search);
  const id = q.get("replay");
  if (!id) return null;
  return {
    id,
    runId: q.get("run") || `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`,
    providers: q.get("providers") === "live" ? "live" : "saved",
  };
}

export function replayInfo(): ReplayInfo | null {
  return active;
}

/** True when provider token calls must be answered locally (saved replay). */
export function replayFakesProviders(): boolean {
  return active?.config.providers === "saved";
}

async function fetchFile(id: string, file: string): Promise<Response> {
  const res = await fetch(`/__bolo/recordings/${encodeURIComponent(id)}/${file}`);
  if (!res.ok) throw new Error(`replay: ${file} → ${res.status}`);
  return res;
}

export async function installReplay(config: ReplayConfig): Promise<ReplayInfo> {
  const meta = await (await fetchFile(config.id, "meta.json")).json();
  const text = await (await fetchFile(config.id, "events.jsonl")).text();
  const lines: Line[] = text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const wav = decodeWav(new Uint8Array(await (await fetchFile(config.id, "audio.wav")).arrayBuffer()));

  const endLine = lines.find((l) => l.k === "end");
  active = {
    config,
    mode: meta.mode,
    info: meta.info ?? {},
    stopAtMs: endLine?.t ?? (meta.durationSec ?? 60) * 1000,
  };
  rec.setReplayTarget({ id: config.id, runId: config.runId });

  installFakeMic(wav.samples, wav.sampleRate);
  if (config.providers === "saved") installFakeSockets(lines, meta);
  console.info(`[BOLO·replay] ${config.id} → run ${config.runId} (providers=${config.providers})`);
  return active;
}

// ─── Fake microphone ────────────────────────────────────────────────────

function installFakeMic(samples: Float32Array, sampleRate: number): void {
  const md = navigator.mediaDevices;
  md.getUserMedia = async () => {
    const ctx = new AudioContext();
    try {
      await ctx.resume();
    } catch {
      // the page's own gesture resumes it
    }
    const buf = ctx.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const dest = ctx.createMediaStreamDestination();
    src.connect(dest);
    src.start();
    rec.log("replay.mic-start", { samples: samples.length, sampleRate });
    return dest.stream;
  };
}

// ─── Fake provider sockets ─────────────────────────────────────────────

type Provider = "speechmatics" | "deepgram";

function providerOf(url: string): Provider | null {
  if (url.includes("speechmatics.com")) return "speechmatics";
  if (url.includes("deepgram.com")) return "deepgram";
  return null;
}

/** Shift every provider time field (seconds) in a message by `d` seconds. */
export function shiftProviderTimes(provider: Provider, msg: any, d: number): any {
  if (!d || !msg || typeof msg !== "object") return msg;
  const m = JSON.parse(JSON.stringify(msg));
  const add = (o: any, k: string) => {
    if (o && typeof o[k] === "number") o[k] = +(o[k] + d).toFixed(4);
  };
  if (provider === "speechmatics") {
    add(m.metadata, "start_time");
    add(m.metadata, "end_time");
    for (const r of m.results ?? []) {
      add(r, "start_time");
      add(r, "end_time");
    }
  } else {
    add(m, "start");
    for (const alt of m.channel?.alternatives ?? []) {
      for (const w of alt.words ?? []) {
        add(w, "start");
        add(w, "end");
      }
    }
    add(m, "last_word_end"); // UtteranceEnd
    add(m, "timestamp");
  }
  return m;
}

function installFakeSockets(lines: Line[], meta: any): void {
  const RealWS = window.WebSocket;
  const recordedFirstSent: Record<string, number | null> = meta.firstSentSample ?? {};
  const sr: number = meta.sampleRate ?? 16000;
  const used = new Set<Provider>();

  class ReplaySocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;
    readyState = 0;
    protocol = "";
    binaryType: BinaryType = "blob";
    bufferedAmount = 0;
    extensions = "";
    url: string;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    private timers: number[] = [];
    /** Recorded messages not delivered yet (flushed on end-of-stream). */
    private pending: { done: boolean; fn: () => void }[] = [];
    private provider: Provider;
    private shiftSec: number | null = null;

    constructor(url: string, protocols?: string | string[], silent = false) {
      super();
      this.url = url;
      this.provider = providerOf(url)!;
      const p = Array.isArray(protocols) ? protocols[0] : protocols;
      this.protocol = p ?? "";
      if (silent) {
        // A reconnect during replay: the recording has no messages for a
        // second stream, so this one opens and stays quiet until closed.
        this.schedule(300, () => {
          this.readyState = 1;
          this.dispatch("open", new Event("open"));
        });
        return;
      }
      const pre = `ws.${this.provider}.`;
      const mine = lines.filter((l) => l.k.startsWith(pre));
      const openLine = mine.find((l) => l.k === `${pre}open`);
      const msgs = mine.filter((l) => l.k === `${pre}msg`);
      const disconnectAt = mine.find((l) => l.k === `${pre}disconnect`)?.t ?? Infinity;
      const serverClose = mine.find((l) => l.k === `${pre}close` && l.t < disconnectAt - 50);
      const since = rec.sinceBegin() ?? 0;
      const at = (t: number) => Math.max(0, t - since);
      if (!openLine) {
        this.schedule(at(serverClose?.t ?? 500), () => this.fireClose(1006, "replay: never opened live"));
        return;
      }
      let last = at(openLine.t);
      this.schedule(last, () => {
        this.readyState = 1;
        this.dispatch("open", new Event("open"));
      });
      for (const m of msgs) {
        last = Math.max(last, at(m.t));
        const item = { done: false, fn: () => {} };
        item.fn = () => {
          if (item.done || this.readyState !== 1) return;
          item.done = true;
          const shifted = shiftProviderTimes(this.provider, m.m, this.shiftSec ?? 0);
          this.dispatch("message", new MessageEvent("message", { data: JSON.stringify(shifted) }));
        };
        this.pending.push(item);
        this.schedule(last, item.fn);
      }
      if (serverClose) {
        this.schedule(Math.max(last, at(serverClose.t)), () =>
          this.fireClose(serverClose.code ?? 1006, serverClose.reason ?? "")
        );
      }
    }

    private schedule(ms: number, fn: () => void) {
      this.timers.push(window.setTimeout(fn, ms));
    }

    private dispatch(type: string, ev: Event) {
      const handler = (this as any)[`on${type}`];
      if (typeof handler === "function") handler.call(this, ev);
      this.dispatchEvent(ev);
    }

    private fireClose(code: number, reason: string) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.timers.forEach((t) => clearTimeout(t));
      this.dispatch("close", new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
    }

    send(data: unknown) {
      if (this.readyState !== 1) return;
      if (typeof data === "string") {
        this.control(data);
        return;
      }
      if (this.shiftSec == null) {
        // The transport records the exact sample it is sending (it may be
        // flushing audio captured earlier); fall back to the current chunk.
        const now = rec.lastSentStart(this.provider) ?? rec.currentChunkStart();
        const was = recordedFirstSent[this.provider];
        this.shiftSec = now != null && was != null ? (was - now) / sr : 0;
        rec.log("replay.rebase", { provider: this.provider, recordedFirstSent: was, nowFirstSent: now, shiftSec: this.shiftSec });
      }
    }

    /** End-of-stream from the app: deliver what the recording still holds, then finish like the provider. */
    private control(text: string) {
      let msg: any = null;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      const eos =
        (this.provider === "speechmatics" && msg?.message === "EndOfStream") ||
        (this.provider === "deepgram" && msg?.type === "CloseStream");
      if (!eos) return;
      rec.log("replay.end-of-stream", { provider: this.provider, undelivered: this.pending.filter((p) => !p.done).length });
      window.setTimeout(() => {
        for (const p of this.pending) p.fn();
        if (this.provider === "speechmatics") {
          this.dispatch("message", new MessageEvent("message", { data: JSON.stringify({ message: "EndOfTranscript" }) }));
        }
        this.fireClose(1000, "replay: end of stream");
      }, 150);
    }

    close(code = 1000, reason = "") {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      window.setTimeout(() => this.fireClose(code, reason), 0);
    }
  }

  const Patched = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    const p = providerOf(u);
    if (p) {
      const again = used.has(p);
      if (again) rec.log("replay.second-socket", { provider: p });
      used.add(p);
      return new ReplaySocket(u, protocols, again) as unknown as WebSocket;
    }
    return new RealWS(url, protocols);
  } as unknown as typeof WebSocket;
  Object.assign(Patched, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  (Patched as any).prototype = RealWS.prototype;
  window.WebSocket = Patched;
}
