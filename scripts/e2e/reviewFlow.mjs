#!/usr/bin/env node
/**
 * BOLO — end-to-end test of the whole review flow in the real app.
 *
 *   npm run test:e2e                 every case below
 *   npm run test:e2e -- --only T9    one case
 *   npm run test:e2e -- --headed     watch it
 *
 * Chrome's fake microphone plays a saved T-test WAV into the real app
 * (--use-file-for-fake-audio-capture), signed in as the test account
 * (E2E_EMAIL / E2E_PASSWORD in .env.local, never printed). For each case:
 *   live transcript shows words → Stop → the review opens → the verbatim
 *   pass asks once (first case) or runs by itself (later cases: consent is
 *   remembered) → review markers → "That happened" / "Not right" on two
 *   markers → both answers read back from the database (read-only select as
 *   the test account) → the test's rows are deleted again.
 *
 * NO PROVIDER IS CALLED, NOTHING IS CHARGED. The provider sockets
 * (Speechmatics, Deepgram) are stand-ins that answer with the messages the
 * real services sent for that recording, released as the app sends audio;
 * the token functions and the verbatim pass are answered locally (the
 * verbatim pass with the recording's saved ElevenLabs bake-off words). Any
 * other request to a provider or edge function is blocked and fails the run.
 * The database is the real (free) Supabase project: rows are written as the
 * test account and removed at the end.
 *
 * Screenshots: design-snapshots/e2e/<case>-live.png, -review.png.
 * Needs `npm run dev` (started here if it isn't running).
 */
import { chromium } from "playwright";
import { createClient } from "@supabase/supabase-js";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BASE, devServer, onsetSec, sleep, smokeSession, standIn, wavPcm, wavSeconds } from "./standIns.mjs";
const SUPABASE_URL = "https://drvjzdxycxgvaeskcbgc.supabase.co";
// the public (anon) key the app itself ships with
const ANON = readFileSync("src/lib/supabase.ts", "utf8").match(/"(eyJ[^"]+)"/)[1];
const STORAGE_KEY = "sb-drvjzdxycxgvaeskcbgc-auth-token";
const OUT = "design-snapshots/e2e";

const args = process.argv.slice(2);
const headed = args.includes("--headed");
// --smoke: no test account needed. The app is signed in with a made-up local
// session that the database rejects: the recording, stand-ins, live line,
// Stop, the verbatim pass and the markers all run; saving an answer must
// then show "not saved" on screen. Nothing is written anywhere.
// --mock-db: like --smoke, but the database is an in-memory stand-in that
// accepts the writes (reads, upserts, PATCH answers), so the signed-in save
// path runs end to end; answers are read back from the stand-in.
const mockDb = args.includes("--mock-db");
const smoke = args.includes("--smoke") && !mockDb;
const fakeAccount = smoke || mockDb;
const only = args[args.indexOf("--only") + 1] && args.includes("--only") ? args[args.indexOf("--only") + 1] : null;

// ─── cases ─────────────────────────────────────────────────────────────
// recording folder → how it is played into the app
const CASES = [
  { name: "T4", rec: "2026-12-13T15-28-29-free", path: "/session" },
  { name: "T9", rec: "2026-12-15T09-29-23-free", path: "/session" },
  { name: "T5-script", rec: "2026-12-13T15-33-30-free", path: "/session/script?script=T5", script: true },
];
// today's takes, when this laptop has them (B2b: "uh, P-P-Paris")
if (existsSync(join("recordings", "2026-12-16T12-05-53-free", "verbatim", "elevenlabs.words.json"))) CASES.push({ name: "B2b", rec: "2026-12-16T12-05-53-free", path: "/session" });
// "The Rainy Day" in Script Mode: any saved Script Mode recording of that
// passage (passageId vowel-pairs) joins automatically.
for (const id of existsSync("recordings") ? readdirSync("recordings").sort() : []) {
  const metaPath = join("recordings", id, "meta.json");
  if (!existsSync(metaPath) || !existsSync(join("recordings", id, "verbatim", "elevenlabs.words.json"))) continue;
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (meta.mode === "script" && meta.info?.passageId === "vowel-pairs") CASES.push({ name: "RainyDay-script", rec: id, path: "/session/script?passage=vowel-pairs", script: true });
}

// ─── credentials (never printed) ───────────────────────────────────────
function env() {
  const out = { ...process.env };
  if (existsSync(".env.local"))
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  return out;
}
const E = env();
if (!fakeAccount && (!E.E2E_EMAIL || !E.E2E_PASSWORD)) {
  console.error("Add E2E_EMAIL and E2E_PASSWORD (the test account) to .env.local, then run again.");
  process.exit(2);
}

// ─── helpers ───────────────────────────────────────────────────────────
const results = [];
let failed = 0;
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// ─── run ───────────────────────────────────────────────────────────────
const dev = await devServer();
mkdirSync(OUT, { recursive: true });

const sb = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
let session = null;
let userId = null;
if (!fakeAccount) {
  const { data: auth, error: authErr } = await sb.auth.signInWithPassword({ email: E.E2E_EMAIL, password: E.E2E_PASSWORD });
  if (authErr || !auth.session) {
    console.error(`Sign-in as the test account failed: ${authErr?.message ?? "no session"}`);
    process.exit(2);
  }
  session = auth.session;
  userId = session.user.id;
  console.log("signed in as the test account");
} else {
  session = smokeSession();
  userId = session.user.id;
  console.log(mockDb ? "mock-db run: made-up session, an in-memory database stand-in stores the writes" : "smoke run: made-up local session, the database rejects every write, nothing is stored");
}
// the in-memory database stand-in (--mock-db): table → rows
const db = new Map();
const dbWrites = { POST: 0, PATCH: 0, DELETE: 0 };
function dbFilter(url) {
  const out = [];
  for (const [k, v] of url.searchParams) {
    if (["select", "order", "limit", "on_conflict", "columns", "offset"].includes(k)) continue;
    const m = v.match(/^(eq|in)\.(.*)$/);
    if (!m) continue;
    const vals = m[1] === "in" ? m[2].replace(/^\(|\)$/g, "").split(",").map((x) => x.replace(/^"|"$/g, "")) : [m[2]];
    out.push((r) => vals.includes(String(r[k])));
  }
  return (r) => out.every((f) => f(r));
}
async function dbRoute(route) {
  const req = route.request();
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS", "access-control-expose-headers": "*", "content-type": "application/json" };
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  const url = new URL(req.url());
  if (url.pathname.startsWith("/auth/v1/user")) return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(session.user) });
  if (url.pathname.startsWith("/auth/")) return route.fulfill({ status: 200, headers: cors, body: "{}" });
  const table = url.pathname.split("/").pop();
  const rows = db.get(table) ?? [];
  db.set(table, rows);
  const match = dbFilter(url);
  const prefer = req.headers()["prefer"] ?? "";
  const back = (list, status = 200) => route.fulfill({ status, headers: cors, body: prefer.includes("return=minimal") ? "" : JSON.stringify(list) });
  if (req.method() === "GET" || req.method() === "HEAD") return back(rows.filter(match));
  if (req.method() === "POST") {
    dbWrites.POST++;
    const body = JSON.parse(req.postData() || "[]");
    const list = Array.isArray(body) ? body : [body];
    const keys = (url.searchParams.get("on_conflict") ?? "id").split(",");
    for (const r of list) {
      const i = rows.findIndex((x) => keys.every((k) => x[k] === r[k]));
      if (i >= 0) {
        if (!prefer.includes("ignore-duplicates")) rows[i] = { ...rows[i], ...r };
      } else rows.push({ ...r });
    }
    return back(list, 201);
  }
  if (req.method() === "PATCH") {
    dbWrites.PATCH++;
    const patch = JSON.parse(req.postData() || "{}");
    const hit = rows.filter(match);
    for (const r of hit) Object.assign(r, patch);
    return back(hit);
  }
  if (req.method() === "DELETE") {
    dbWrites.DELETE++;
    const keep = rows.filter((r) => !match(r));
    const gone = rows.length - keep.length;
    db.set(table, keep);
    return route.fulfill({ status: 200, headers: { ...cors, "content-range": `*/${gone}` }, body: "[]" });
  }
  return route.fulfill({ status: 405, headers: cors, body: "{}" });
}

// One browser profile for the whole run, so the verbatim consent given in the
// first case is remembered in the next ones (like a real user).
const profile = mkdtempSync(join(tmpdir(), "bolo-e2e-"));
const sessionIds = [];
let consentGiven = false;
const blocked = [];
let ctx = null;
let lastPage = null;

try {
  for (const c of CASES) {
    if (only && c.name !== only) continue;
    const wav = join(process.cwd(), "recordings", c.rec, "audio.wav");
    const words = JSON.parse(readFileSync(join("recordings", c.rec, "verbatim", "elevenlabs.words.json"), "utf8"));
    const seconds = wavSeconds(wav);
    console.log(`\n${c.name} (${c.rec}, ${seconds.toFixed(1)} s)`);

    ctx = await chromium.launchPersistentContext(profile, {
      channel: "chrome",
      headless: !headed,
      viewport: { width: 1440, height: 900 },
      permissions: ["microphone"],
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required"],
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    lastPage = page;
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const counters = { speechmatics: 0, deepgram: 0 };
    const orig = wavPcm(readFileSync(wav));
    const clock = { origOnset: onsetSec(orig.pcm, orig.rate) ?? 0, delay: null };
    let verbatimCalls = 0;

    // signed in as the test account before the app loads
    if (session) await ctx.addInitScript(
      ([key, value]) => {
        try {
          localStorage.setItem(key, value);
        } catch {}
      },
      [STORAGE_KEY, JSON.stringify(session)]
    );

    // stand-ins: provider sockets, token functions, the verbatim pass
    await ctx.routeWebSocket(/wss:\/\/api\.deepgram\.com\//, (ws) => standIn(ws, c.rec, "deepgram", counters, clock));
    await ctx.routeWebSocket(/wss:\/\/[a-z0-9.-]*speechmatics\.com\//, (ws) => standIn(ws, c.rec, "speechmatics", counters, clock));
    await ctx.route(`${SUPABASE_URL}/functions/v1/**`, async (route) => {
      const fn = new URL(route.request().url()).pathname.split("/").pop();
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" } });
      const cors = { "access-control-allow-origin": "*", "content-type": "application/json" };
      if (fn === "deepgram-token" || fn === "speechmatics-token") return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ token: "e2e-stand-in", scheme: "token" }) });
      if (fn === "verbatim-transcript") {
        verbatimCalls++;
        await sleep(3000); // long enough to see "running"
        // the words on the session clock, like the real function returns them
        const d = clock.delay ?? 0;
        const moved = words.map((w) => ({ ...w, start: +(w.start + d).toFixed(3), end: +(w.end + d).toFixed(3) }));
        return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ provider: "elevenlabs", words: moved, durationSec: seconds + d, zeroRetention: false, storedCopy: true, deleted: true }) });
      }
      blocked.push(fn);
      return route.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: "blocked by the e2e test" }) });
    });
    if (mockDb) await ctx.route(/drvjzdxycxgvaeskcbgc\.supabase\.co\/(rest|auth)\//, dbRoute);
    else if (smoke)
      // the made-up session never reaches the real project
      await ctx.route(/drvjzdxycxgvaeskcbgc\.supabase\.co\/(rest|auth)\//, (route) =>
        route.request().method() === "OPTIONS"
          ? route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS" } })
          : route.fulfill({ status: 401, headers: { "access-control-allow-origin": "*", "content-type": "application/json" }, body: JSON.stringify({ code: "PGRST301", message: "JWT invalid (e2e smoke)" }) })
      );
    await ctx.route(/(elevenlabs\.io|assemblyai\.com|generativelanguage\.googleapis\.com)/, (route) => {
      blocked.push(new URL(route.request().url()).host);
      return route.abort();
    });

    // 1. record
    await page.goto(`${BASE}${c.path}`, { waitUntil: "domcontentloaded" });
    let startedAt;
    if (!c.script) {
      // Free Practice: take the topic in the middle of the drum; starting
      // with it starts the recording
      await page.locator("div.cursor-pointer:has(span.line-clamp-1)").first().click({ timeout: 20000 });
      startedAt = Date.now();
      await page.getByRole("button", { name: "Start with This Topic" }).click();
    } else {
      const start = page.getByRole("button", { name: "Start recording" });
      await start.waitFor({ timeout: 20000 });
      startedAt = Date.now();
      await start.click();
    }
    await page.getByRole("button", { name: "Stop recording" }).waitFor({ timeout: 20000 });
    const live = page.locator('[role="log"]').first();
    let liveWords = 0;
    for (let i = 0; i < Math.ceil(seconds) + 5 && liveWords < 5; i++) {
      await sleep(1000);
      // the empty line says "Start speaking/reading. … appear here." — not words
      const text = ((await live.innerText().catch(() => "")) ?? "").replace(/Start (speaking|reading)\.[^.]*appear here\.?/i, "");
      liveWords = text.split(/\s+/).filter((w) => /[a-z]/i.test(w)).length;
    }
    await sleep(2500); // a few more words for the screenshot
    check(`${c.name}: live transcript shows words`, liveWords >= 3, `${liveWords} words on the live line`);
    await page.screenshot({ path: join(OUT, `${c.name}-live.png`) });
    // let the whole WAV play, plus a moment for the last words
    // (Script Mode may finish by itself first: stop waiting when it does)
    while (Date.now() < startedAt + seconds * 1000 + 1500 && !/\/analysis/.test(page.url())) await sleep(200);
    // Script Mode finishes by itself at the end of the passage
    const stop = page.getByRole("button", { name: "Stop recording" });
    if (!/\/analysis/.test(page.url()) && (await stop.count())) await stop.click().catch(() => {});

    // 2. the review
    await page.waitForURL(/\/analysis/, { timeout: 30000 });
    const status = page.getByTestId("verbatim-status");
    await status.waitFor({ timeout: 15000 });
    const first = await status.getAttribute("data-state");
    if (!consentGiven) {
      check(`${c.name}: verbatim pass asks for consent first`, first === "asking", `state ${first}`);
      await page.getByRole("button", { name: "Find stammers" }).click();
      consentGiven = true;
    } else {
      check(`${c.name}: consent remembered, pass runs without asking`, first === "running" || first === "starting" || first === "done", `state ${first}`);
    }
    let sawRunning = first === "running";
    for (let i = 0; i < 40; i++) {
      const s = await status.getAttribute("data-state");
      if (s === "running") sawRunning = true;
      if (s === "done" || s === "failed") break;
      await sleep(250);
    }
    const final = await status.getAttribute("data-state");
    check(`${c.name}: verbatim pass shows running, then done`, sawRunning && final === "done", `saw running: ${sawRunning}, final: ${final}`);
    check(`${c.name}: the recording is sent for the pass once`, verbatimCalls === 1, `${verbatimCalls} call(s)`);
    const remembered = await page.evaluate(() => localStorage.getItem("bolo.verbatimPass.consent"));
    check(`${c.name}: consent is remembered`, remembered === "yes");

    if (c.script) {
      const dev = page.getByTestId("script-deviations");
      await dev.waitFor({ timeout: 10000 }).catch(() => {});
      const t = (await dev.innerText().catch(() => "")) ?? "";
      check(`${c.name}: Script Review laid onto the script from the verbatim pass`, /from the verbatim pass/.test(t), t.replace(/\s+/g, " ").slice(0, 120));
    }

    // 3. markers → answers
    const sid = await page.evaluate(() => window.history.state?.usr?.sessionId ?? null);
    if (sid && !fakeAccount) sessionIds.push(sid);
    const markers = page.locator('button[aria-controls="moment-answer"]');
    await markers.first().waitFor({ timeout: 15000 }).catch(() => {});
    // events are saved to the account in the background; wait for the count
    if (!smoke) await page.getByTestId("answered-count").waitFor({ timeout: 15000 }).catch(() => {});
    const n = await markers.count();
    check(`${c.name}: review shows answerable markers`, n >= 2, `${n} markers`);
    const answered = [];
    for (const [k, verdict, label] of [
      [0, "confirmed", "That happened"],
      [1, "dismissed", "Not right"],
    ]) {
      if (k >= n) break;
      const m = markers.nth(k);
      const moment = (await m.getAttribute("data-moment")).split(" ")[0];
      await m.click();
      await page.locator("#moment-answer").getByRole("button", { name: label }).click();
      const state = page.getByTestId("moment-save-state");
      let text = "";
      for (let i = 0; i < 40 && !/Saved/.test(text); i++) {
        await sleep(250);
        text = (await state.innerText().catch(() => "")) ?? "";
        if (await page.getByTestId("moment-save-error").count()) break;
      }
      const err = (await page.getByTestId("moment-save-error").innerText().catch(() => "")) || null;
      if (smoke) {
        const banner = (await page.getByTestId("review-save-error").innerText().catch(() => "")) || "";
        check(`${c.name}: "${label}" that can't be saved says so on screen`, !!err && /wasn't saved/.test(banner), err ?? "no error shown");
      } else check(`${c.name}: "${label}" saved on screen`, /Saved/.test(text) && !err, err ?? text);
      answered.push({ moment, verdict });
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(OUT, `${c.name}-review.png`), fullPage: false });

    // 4. read the answers back from the database (select only)
    if (smoke) {
      // nothing to read back
    } else if (mockDb) {
      const rows = (db.get("disfluency_events") ?? []).filter((r) => r.session_id === sid);
      check(`${c.name}: answers reached the database as PATCH requests`, dbWrites.PATCH >= answered.length, `${dbWrites.PATCH} PATCH so far, ${rows.length} rows for this session`);
      // a moment is stored on its own row (m:<id>) or on the live event it
      // matches (a Deepgram filler, say): either way one row has the answer
      for (const a of answered) {
        const row = rows.find((r) => r.token_id === `m:${a.moment}`) ?? rows.find((r) => r.review_status === a.verdict) ?? null;
        check(`${c.name}: database stand-in has "${a.verdict}"`, row?.review_status === a.verdict, row ? `${row.token_id}: ${row.review_status}` : `none (rows: ${rows.map((r) => `${r.token_id}=${r.review_status}`).join(", ")})`);
      }
    } else if (sid && answered.length) {
      const { data: rows, error } = await sb.from("disfluency_events").select("token_id, review_status").eq("user_id", userId).eq("session_id", sid);
      check(`${c.name}: database read`, !error, error?.message ?? `${rows?.length ?? 0} rows for this session`);
      for (const a of answered) {
        const row = rows?.find((r) => r.token_id === `m:${a.moment}`) ?? null;
        check(`${c.name}: database has "${a.verdict}"`, row?.review_status === a.verdict, row ? `${row.token_id}: ${row.review_status}` : `no row m:${a.moment}`);
      }
    } else check(`${c.name}: session id for the database check`, false, "none found");

    check(`${c.name}: no page errors`, errors.length === 0, errors.slice(0, 2).join(" | "));
    console.log(`  (fake microphone started ${(clock.delay ?? 0).toFixed(2)} s after the session clock)`);
    check(`${c.name}: stand-ins received the app's audio`, counters.speechmatics > 16000 && counters.deepgram > 16000, `Speechmatics ${(counters.speechmatics / 16000).toFixed(1)} s, Deepgram ${(counters.deepgram / 16000).toFixed(1)} s`);
    await ctx.close();
  }
  check("no request reached a provider or another edge function", blocked.length === 0, blocked.join(", "));
} catch (err) {
  check("run finished", false, String(err?.stack ?? err).split("\n").slice(0, 4).join(" | "));
  if (lastPage) {
    const where = await lastPage.url();
    const buttons = await lastPage.locator("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") || b.textContent.trim()).filter(Boolean).slice(0, 20)).catch(() => []);
    const text = ((await lastPage.locator("main").innerText({ timeout: 2000 }).catch(() => "")) || "").replace(/\s+/g, " ").slice(0, 400);
    console.log(`  page: ${where}\n  buttons: ${buttons.join(" | ")}\n  text: ${text}`);
    await lastPage.screenshot({ path: join(OUT, "failure.png") }).catch(() => {});
  }
} finally {
  await ctx?.close().catch(() => {});
  // 5. clean up: the test's rows, as the test account
  if (sessionIds.length) {
    const { error, count } = await sb.from("disfluency_events").delete({ count: "exact" }).eq("user_id", userId).in("session_id", sessionIds);
    console.log(`\ncleanup: ${error ? `FAILED (${error.message})` : `${count ?? 0} test rows deleted`} for ${sessionIds.length} session(s)`);
    if (error) failed++;
  }
  // local only: a global sign-out would end the test account's other sessions
  if (session) await sb.auth.signOut({ scope: "local" }).catch(() => {});
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // Chrome can hold the profile a moment longer; the OS temp cleanup removes it
  }
  if (dev) dev.kill();
}

console.log(`\n${failed ? `── ${failed} check(s) failed ──` : `── all ${results.length} checks passed ──`}`);
process.exit(failed ? 1 : 0);
