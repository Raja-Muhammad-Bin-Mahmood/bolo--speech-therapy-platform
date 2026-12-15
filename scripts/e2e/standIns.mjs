/**
 * Shared pieces of the end-to-end tests (reviewFlow.mjs, closerFlow.mjs):
 * the dev server, the saved-recording WAV helpers, and the provider
 * stand-ins that answer like the real services did for a saved recording.
 * No network: nothing here talks to a real provider.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const BASE = "http://localhost:5173";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A made-up local session: the app thinks it is signed in, the real
 *  project never sees it (route its rest/auth calls with smokeSupabase). */
export function smokeSession() {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: "e2e-smoke-not-a-real-token",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: now + 3600,
    refresh_token: "e2e-smoke",
    user: { id: "00000000-0000-4000-8000-0000000e2e00", aud: "authenticated", role: "authenticated", email: "smoke@e2e.test", app_metadata: { provider: "email" }, user_metadata: { display_name: "E2E smoke" }, created_at: new Date().toISOString(), is_anonymous: false },
  };
}

export async function devServer() {
  try {
    await fetch(BASE, { method: "HEAD" });
    return null;
  } catch {
    console.log("starting the dev server …");
    const p = spawn("npm", ["run", "dev"], { shell: true, stdio: "ignore" });
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      try {
        await fetch(BASE, { method: "HEAD" });
        return p;
      } catch {}
    }
    throw new Error("dev server didn't start");
  }
}

export function savedMessages(rec, provider) {
  const lines = readFileSync(join("recordings", rec, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return lines.filter((l) => l.k === `ws.${provider}.msg` && l.m).map((l) => ({ a: l.a, m: l.m }));
}

/** Seconds into 16-bit PCM where speech starts (first 20 ms frame above a
 *  fixed level), or null when there is none yet. */
export function onsetSec(pcm, rate, from = 0) {
  const frame = Math.round(rate * 0.02);
  for (let i = from; i + frame <= pcm.length; i += frame) {
    let e = 0;
    for (let k = i; k < i + frame; k++) e += pcm[k] * pcm[k];
    if (Math.sqrt(e / frame) > 1500) return i / rate;
  }
  return null;
}
export function wavPcm(buf) {
  let off = 12;
  let rate = 16000;
  while (off < buf.length - 8) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") rate = buf.readUInt32LE(off + 12);
    if (id === "data") return { rate, pcm: new Int16Array(buf.buffer.slice(buf.byteOffset + off + 8, buf.byteOffset + off + 8 + size - (size % 2))) };
    off += 8 + size;
  }
  return { rate, pcm: new Int16Array(0) };
}
const TIME_KEYS = new Set(["start_time", "end_time", "start", "end", "timestamp", "last_word_end"]);
/** the same message with every audio time moved by `d` seconds */
export function shifted(m, d) {
  if (!d) return m;
  const walk = (v, k) => (typeof v === "number" && TIME_KEYS.has(k) ? +(v + d).toFixed(3) : Array.isArray(v) ? v.map((x) => walk(x)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, walk(vv, kk)])) : v);
  return walk(m);
}

/**
 * A provider socket that answers like the real service did for this
 * recording: each saved message is released once the app has sent as much
 * audio as had been captured when the real message arrived.
 */
export function standIn(ws, rec, provider, counters, clock) {
  const msgs = savedMessages(rec, provider).filter((x) => !(provider === "speechmatics" && x.m.message === "AudioAdded"));
  let next = 0;
  let sent = 0; // 16 kHz samples received from the app
  let rate = 16000;
  let seq = 0;
  let open = true;
  const send = (m) => open && ws.send(JSON.stringify(m));
  // The fake microphone starts a moment after the session clock: everything
  // the real service said is moved by that delay (clock.delay, measured from
  // where speech starts in the audio the app sends vs. the recording).
  const heard = [];
  let heardLen = 0;
  const release = (all = false) => {
    if (clock.delay == null && !all) return;
    const d = clock.delay ?? 0;
    while (next < msgs.length && (all || msgs[next].a + d * 16000 <= sent)) send(shifted(msgs[next++].m, d));
  };
  if (provider === "deepgram") {
    const q = new URL(ws.url()).searchParams;
    rate = Number(q.get("sample_rate")) || 16000;
  }
  ws.onMessage((data) => {
    if (typeof data === "string") {
      let j = null;
      try {
        j = JSON.parse(data);
      } catch {}
      if (provider === "speechmatics" && j?.message === "StartRecognition") {
        rate = j.audio_format?.sample_rate ?? 16000;
        // the saved RecognitionStarted (and Info) go out first
        while (next < msgs.length && msgs[next].m.message !== "AddPartialTranscript" && msgs[next].m.message !== "AddTranscript") send(msgs[next++].m);
        return;
      }
      if (provider === "speechmatics" && j?.message === "EndOfStream") {
        release(true);
        send({ message: "EndOfTranscript" });
        setTimeout(() => ws.close({ code: 1000 }).catch(() => {}), 50);
        return;
      }
      if (provider === "deepgram" && j?.type === "CloseStream") {
        release(true);
        setTimeout(() => {
          open = false;
          ws.close({ code: 1000 }).catch(() => {});
        }, 50);
        return;
      }
      return; // KeepAlive etc.
    }
    // binary audio: 16-bit PCM at `rate`
    if (clock.delay == null) {
      const chunk = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - (data.length % 2)));
      heard.push(chunk);
      heardLen += chunk.length;
      const all = new Int16Array(heardLen);
      let o = 0;
      for (const c of heard) all.set(c, (o += c.length) - c.length);
      const t = onsetSec(all, rate);
      if (t != null) clock.delay = Math.max(0, +(t - clock.origOnset).toFixed(3));
    }
    sent += (data.length / 2) * (16000 / rate);
    counters[provider] = Math.round(sent);
    if (provider === "speechmatics") send({ message: "AudioAdded", seq_no: ++seq });
    release();
  });
  ws.onClose(() => {
    open = false;
  });
}

export function wavSeconds(file) {
  const b = readFileSync(file);
  const rate = b.readUInt32LE(24);
  const bytesPerSec = b.readUInt32LE(28);
  let off = 12;
  while (off < b.length - 8) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === "data") return size / bytesPerSec;
    off += 8 + size;
  }
  return (b.length - 44) / (rate * 2);
}

