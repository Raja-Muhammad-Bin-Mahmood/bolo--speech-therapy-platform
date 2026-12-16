/**
 * Closer Mode end-to-end test — no paid calls, no account.
 *
 *   node scripts/e2e/closerFlow.mjs [--label before|after] [--headed]
 *        [--rec <recording id>] [--intensity patient|realistic|tough] [--patient on|off]
 *
 * Chrome's fake microphone plays a saved recording into the real app. The
 * Speechmatics and Deepgram sockets are the saved-message stand-ins from
 * reviewFlow; the Gemini Live socket is a scripted stand-in customer that
 * speaks like the real API does (audio chunks + output transcription pieces,
 * generationComplete, then turnComplete once the audio would have played),
 * listens to the mic audio with a simple level gate, ends the caller's turn
 * after the silence the app asked for (setup.silenceDurationMs) and cuts its
 * own reply off ("interrupted") when the caller talks over it.
 *
 * Writes screenshots to design-snapshots/e2e/closer-<label>-*.png and prints
 * one JSON line with what happened (who spoke first, the caller's lines, how
 * many caller lines were one word or punctuation only, where the customer cut
 * in, the setup the app sent).
 */
import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE, devServer, onsetSec, sleep, smokeSession, standIn, wavPcm, wavSeconds } from "./standIns.mjs";

const SUPABASE_URL = "https://drvjzdxycxgvaeskcbgc.supabase.co";
const STORAGE_KEY = "sb-drvjzdxycxgvaeskcbgc-auth-token";
const OUT = "design-snapshots/e2e";
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const label = arg("--label", "run");
const recId = arg("--rec", "2026-12-15T09-29-23-free");
const intensity = arg("--intensity", null);
const patient = arg("--patient", null); // on | off
const headed = args.includes("--headed");
const callType = arg("--type", "sell"); // sell | customer

const CUSTOMER = {
  greeting: "Hello? Who is this?",
  replies: [
    "Okay. And what are you selling?",
    "Hmm. How much is it?",
    "Look, I'm pretty busy right now.",
    "Fine. Send me an email.",
  ],
  silence: "HELLO?? I can't hear you.",
};
// someone at a business ("you're the customer"): greets with the line the
// prompt gives them
const STAFF = {
  replies: ["Sure. Can I take your name, please?", "Okay, let me check that for you.", "Right. Anything else I can help with?", "Great, that's all done. Bye now."],
  silence: "Hello? Are you still there?",
};

const words = JSON.parse(readFileSync(join("recordings", recId, "verbatim", "elevenlabs.words.json"), "utf8")).filter((w) => w.type !== "spacing");
const wav = join(process.cwd(), "recordings", recId, "audio.wav");
const seconds = wavSeconds(wav);

/**
 * Stand-in Gemini Live customer. `counters.speechmatics` (16 kHz samples the
 * app has sent to Speechmatics) is the session clock; `clock.delay` moves the
 * recording's word times onto it.
 */
function geminiStandIn(ws, { counters, clock, log }) {
  let open = true;
  let silenceMs = 800;
  let replyIdx = 0;
  let speaking = false; // caller, per the level gate
  let speechMs = 0;
  let quietMs = 0;
  let turnFrom = null; // session seconds where the caller's turn began
  let reply = null; // { text, timers, startedAt }
  let who = CUSTOMER; // switched to STAFF + the prompt's greeting at setup
  const send = (m) => open && ws.send(JSON.stringify(m));
  const now = () => counters.speechmatics / 16000;
  const t0 = Date.now();
  const at = () => +((Date.now() - t0) / 1000).toFixed(2);

  const say = (text, why) => {
    if (reply) return;
    const pieces = text.split(/(?<=\s)/); // output transcription arrives in pieces
    const audioSec = Math.max(1, pieces.length * 0.32);
    const timers = [];
    reply = { text, timers, startedAt: Date.now() };
    log.push({ at: at(), customer: text, why });
    // ~24 kHz PCM16, quiet tone, in 0.2 s chunks
    const chunk = (n) => {
      const b = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(900 * Math.sin((2 * Math.PI * 220 * i) / 24000)), i * 2);
      return b.toString("base64");
    };
    const nChunks = Math.ceil(audioSec / 0.2);
    for (let i = 0; i < nChunks; i++) timers.push(setTimeout(() => send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: chunk(4800) } }] } } }), 250 + i * 60));
    pieces.forEach((p, i) => timers.push(setTimeout(() => send({ serverContent: { outputTranscription: { text: p } } }), 300 + i * 120)));
    timers.push(setTimeout(() => send({ serverContent: { generationComplete: true } }), 400 + nChunks * 60));
    // the real service holds turnComplete until playback would be over
    timers.push(
      setTimeout(() => {
        send({ serverContent: { turnComplete: true } });
        reply = null;
      }, 300 + audioSec * 1000)
    );
  };
  const interrupt = () => {
    if (!reply) return;
    for (const t of reply.timers) clearTimeout(t);
    log.push({ at: at(), interrupted: reply.text, afterSec: +((Date.now() - reply.startedAt) / 1000).toFixed(1) });
    reply = null;
    send({ serverContent: { interrupted: true } });
    send({ serverContent: { turnComplete: true } });
  };
  const endCallerTurn = (why) => {
    if (turnFrom == null) return;
    const from = turnFrom - 0.3;
    const to = now() + 0.2;
    const d = clock.delay ?? 0;
    const heard = words.filter((w) => w.start + d >= from && w.start + d < to).map((w) => w.text);
    turnFrom = null;
    speechMs = 0;
    // input transcription in small pieces, like the service
    for (let i = 0; i < heard.length; i += 3) send({ serverContent: { inputTranscription: { text: (i ? " " : "") + heard.slice(i, i + 3).join(" ") } } });
    log.push({ at: at(), callerTurnEnded: why, heard: heard.join(" ") });
    const next = who.replies[replyIdx++ % who.replies.length];
    setTimeout(() => say(next, `after caller turn (${why})`), 500);
  };
  const onText = (text, why) => {
    log.push({ at: at(), clientText: text.slice(0, 160), why });
    if (/quiet|silent|silence|can't hear|cannot hear/i.test(text)) say(who.silence, "caller silent");
    else if (replyIdx === 0 && !reply && !log.some((l) => l.customer)) say(who.greeting, "answers the phone");
  };

  ws.onMessage((data) => {
    let j;
    try {
      j = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    } catch {
      return;
    }
    if (j.setup) {
      log.push({ at: at(), setup: j.setup });
      silenceMs = j.setup?.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs ?? 800;
      const sys = JSON.stringify(j.setup?.systemInstruction ?? "");
      const g = sys.match(/with your usual greeting: \\"([^\\]+)\\"/);
      if (g) who = { ...STAFF, greeting: g[1] };
      send({ setupComplete: {} });
      return;
    }
    if (j.clientContent) {
      const text = (j.clientContent.turns ?? []).flatMap((t) => t.parts ?? []).map((p) => p.text ?? "").join(" ").trim();
      if (text) onText(text, "clientContent");
      else if (j.clientContent.turnComplete) log.push({ at: at(), clientTurnComplete: true });
      return;
    }
    const ri = j.realtimeInput;
    if (!ri) return;
    if (ri.text) onText(ri.text, "realtimeInput");
    if (ri.audioStreamEnd) endCallerTurn("audioStreamEnd");
    const b64 = ri.audio?.data ?? ri.mediaChunks?.[0]?.data;
    if (!b64) return;
    const buf = Buffer.from(b64, "base64");
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
    let e = 0;
    for (const v of pcm) e += v * v;
    const loud = Math.sqrt(e / Math.max(1, pcm.length)) > 900;
    const ms = (pcm.length / 16000) * 1000;
    if (loud) {
      quietMs = 0;
      speechMs += ms;
      if (!speaking && speechMs > 120) {
        speaking = true;
        if (turnFrom == null) turnFrom = now() - speechMs / 1000;
        interrupt(); // barge-in
      }
    } else {
      quietMs += ms;
      if (speaking && quietMs >= silenceMs) {
        speaking = false;
        endCallerTurn(`${silenceMs} ms quiet`);
      }
      if (!speaking && quietMs > 200 && turnFrom == null) speechMs = 0;
    }
  });
  ws.onClose(() => {
    open = false;
  });
}

// ─── run ───────────────────────────────────────────────────────────────
const dev = await devServer();
mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "bolo-closer-"));
const log = [];
const blocked = [];
const errors = [];
let ctx;
const result = { label, rec: recId, seconds: +seconds.toFixed(1), intensity, patient, callType };
try {
  ctx = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    headless: !headed,
    viewport: { width: 1280, height: 900 },
    permissions: ["microphone"],
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required"],
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => errors.push(e.message));
  const session = smokeSession();
  await ctx.addInitScript(
    ([key, value, inten, pat, type]) => {
      try {
        localStorage.setItem(key, value);
        localStorage.setItem("bolo.closer.callType", type);
        if (inten) localStorage.setItem("bolo.closer.intensity", inten);
        if (pat) localStorage.setItem("bolo.closer.patient", pat === "off" ? "0" : "1");
      } catch {}
    },
    [STORAGE_KEY, JSON.stringify(session), intensity, patient, callType]
  );
  const counters = { speechmatics: 0, deepgram: 0 };
  const orig = wavPcm(readFileSync(wav));
  const clock = { origOnset: onsetSec(orig.pcm, orig.rate) ?? 0, delay: null };
  await ctx.routeWebSocket(/wss:\/\/api\.deepgram\.com\//, (ws) => standIn(ws, recId, "deepgram", counters, clock));
  await ctx.routeWebSocket(/wss:\/\/[a-z0-9.-]*speechmatics\.com\//, (ws) => standIn(ws, recId, "speechmatics", counters, clock));
  await ctx.routeWebSocket(/wss:\/\/generativelanguage\.googleapis\.com\//, (ws) => geminiStandIn(ws, { counters, clock, log }));
  const cors = { "access-control-allow-origin": "*", "content-type": "application/json" };
  await ctx.route(`${SUPABASE_URL}/functions/v1/**`, (route) => {
    const fn = new URL(route.request().url()).pathname.split("/").pop();
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" } });
    if (fn === "deepgram-token" || fn === "speechmatics-token") return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ token: "e2e-stand-in", scheme: "token" }) });
    if (fn === "gemini-live-token") return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ token: "e2e-stand-in" }) });
    blocked.push(fn);
    return route.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: "blocked by the e2e test" }) });
  });
  await ctx.route(/drvjzdxycxgvaeskcbgc\.supabase\.co\/(rest|auth)\//, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS" } })
      : route.fulfill({ status: 401, headers: cors, body: JSON.stringify({ code: "PGRST301", message: "JWT invalid (e2e smoke)" }) })
  );
  await ctx.route(/(elevenlabs\.io|assemblyai\.com)/, (route) => {
    blocked.push(new URL(route.request().url()).host);
    return route.abort();
  });

  await page.goto(`${BASE}/closer`, { waitUntil: "domcontentloaded" });
  // the intro's one primary action: "Pick a product" / "Pick a call" (older builds: "Start call")
  const startBtn = page.getByRole("button", { name: /^(start call|pick a product|pick a call)/i }).first();
  await startBtn.waitFor({ timeout: 20000 });
  await sleep(800);
  await page.screenshot({ path: `${OUT}/closer-${label}-intro.png` });
  await startBtn.click();
  // the role card comes before dialling (not in older builds)
  const card = page.getByTestId("role-card");
  if (await card.waitFor({ timeout: 15000 }).then(() => true).catch(() => false)) {
    await sleep(600);
    await page.screenshot({ path: `${OUT}/closer-${label}-brief.png` });
    result.roleCard = (await card.innerText()).replace(/\s+/g, " ").slice(0, 600);
    result.socketBeforeDial = log.some((l) => l.setup);
    await card.getByRole("button", { name: /^Call / }).click();
  } else result.roleCard = null;
  const transcriptLog = page.getByRole("log", { name: "Call transcript" });
  await transcriptLog.waitFor({ timeout: 30000 });
  const liveAt = Date.now();
  await sleep(9000);
  await page.screenshot({ path: `${OUT}/closer-${label}-call-early.png` });
  // "I'm done" mid-call: the stand-in must see the caller's turn end at once
  await sleep(5000);
  const doneAt = log.length;
  const doneBtn = page.getByRole("button", { name: "I'm done, your turn" });
  if (await doneBtn.count()) {
    await doneBtn.click();
    await sleep(1500);
    result.doneButton = log.slice(doneAt).some((l) => l.callerTurnEnded === "audioStreamEnd") ? "ended the turn" : "no effect";
  } else result.doneButton = "no button";
  while (Date.now() - liveAt < (seconds + 16) * 1000) await sleep(500);
  await page.screenshot({ path: `${OUT}/closer-${label}-call-late.png` });
  const lines = await transcriptLog.evaluate((el) =>
    [...el.querySelectorAll("[data-role], div.flex.items-start")].map((d) => ({
      role: d.getAttribute("data-role") ?? (d.textContent.includes("You") ? "user" : "customer"),
      text: (d.querySelector("p")?.textContent ?? "").trim(),
    }))
  );
  result.lines = lines;
  result.firstSpeaker = lines[0]?.role ?? null;
  const user = lines.filter((l) => l.role === "user");
  result.userLines = user.length;
  result.userFragments = user.filter((l) => l.text.replace(/[^\p{L}\p{N}']+/gu, " ").trim().split(/\s+/).filter(Boolean).length <= 1).length;
  const setup = log.find((l) => l.setup)?.setup;
  const sys = JSON.stringify(setup?.systemInstruction ?? "");
  result.setup = {
    silenceDurationMs: setup?.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs ?? null,
    languageCode: setup?.generationConfig?.speechConfig?.languageCode ?? setup?.speechConfig?.languageCode ?? null,
    englishRule: /english/i.test(sys),
    roleLock: /YOUR ROLE NEVER CHANGES/.test(sys),
    roleLockFirst: sys.indexOf("YOUR ROLE NEVER CHANGES") >= 0 && sys.indexOf("YOUR ROLE NEVER CHANGES") < sys.indexOf("# OPENING"),
    intensityInPrompt: (sys.match(/intensity[^\\"]{0,40}/i) ?? [null])[0],
  };
  result.customerCutIns = log.filter((l) => l.interrupted).length;
  result.lastReplyTiming = await page.evaluate(() => window.__boloLive?.lastLatency?.() ?? null);
  result.events = log.filter((l) => !l.setup);
  await page.getByRole("button", { name: "End call" }).click().catch(() => {});
  await sleep(2500);
  await page.screenshot({ path: `${OUT}/closer-${label}-ended.png` });
} catch (err) {
  result.error = String(err?.message ?? err);
} finally {
  result.blocked = [...new Set(blocked)];
  result.pageErrors = errors.slice(0, 5);
  await ctx?.close().catch(() => {});
  rmSync(profile, { recursive: true, force: true });
  dev?.kill();
}
console.log(JSON.stringify(result, null, 1));
