#!/usr/bin/env node
/**
 * BOLO — replay a saved debug recording through the full pipeline.
 *
 *   node scripts/replayRecording.mjs <recording-id> [--run <name>] [--headed]
 *   node scripts/replayRecording.mjs --list
 *
 * Needs `npm run dev` running. Drives the installed Chrome (Playwright,
 * channel "chrome", nothing downloaded). The page plays recordings/<id>/
 * audio.wav as the microphone and replays the saved provider messages
 * (providers=saved): no provider calls, no credit, no account. The new run
 * is written to recordings/<id>/replays/<run>/ by the page's recorder.
 *
 * Re-sending the audio to the real providers (providers=live) is NOT done
 * here: it costs provider credit and needs a signed-in browser. Open
 *   http://localhost:5173/<route>?debug=1&replay=<id>&providers=live
 * in your own signed-in Chrome instead, after agreeing to it.
 */
import { chromium } from "playwright";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const recRoot = join(root, "recordings");
const BASE = process.env.BOLO_DEV_URL ?? "http://localhost:5173";
const ROUTES = { free: "/session", script: "/session/script" };

const args = process.argv.slice(2);
if (args[0] === "--list" || args.length === 0) {
  if (!existsSync(recRoot)) {
    console.log("No recordings yet (recordings/ does not exist).");
    process.exit(0);
  }
  for (const id of readdirSync(recRoot)) {
    const metaPath = join(recRoot, id, "meta.json");
    if (!existsSync(metaPath)) continue;
    const m = JSON.parse(readFileSync(metaPath, "utf8"));
    const labels = existsSync(join(recRoot, id, "labels.json")) ? "labelled" : "no labels";
    console.log(`${id}  ${m.mode}  ${m.durationSec}s  ${labels}`);
  }
  process.exit(0);
}

const id = args[0];
const runIdx = args.indexOf("--run");
const run = runIdx >= 0 ? args[runIdx + 1] : `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
const headed = args.includes("--headed");
const verbose = args.includes("--verbose");
const dir = join(recRoot, id);
if (!existsSync(join(dir, "meta.json"))) {
  console.error(`No recording at recordings/${id}`);
  process.exit(1);
}
const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
const route = ROUTES[meta.mode];
if (!route) {
  console.error(`Replay supports free and script recordings; this one is "${meta.mode}".`);
  process.exit(1);
}

try {
  await fetch(BASE, { method: "HEAD" });
} catch {
  console.error(`Dev server not reachable at ${BASE}. Start it with: npm run dev`);
  process.exit(1);
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: !headed,
  args: ["--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const logs = [];
page.on("console", (m) => {
  const t = m.text();
  if (verbose || /BOLO·(rec|replay)|error/i.test(t)) logs.push(`${m.type()}: ${t}`);
});
page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
page.on("requestfailed", (r) => {
  if (verbose) logs.push(`requestfailed: ${r.url()} ${r.failure()?.errorText ?? ""}`);
});
const url = `${BASE}${route}?debug=1&replay=${encodeURIComponent(id)}&run=${encodeURIComponent(run)}`;
console.log(`Replaying ${id} (${meta.mode}, ${meta.durationSec}s) → replays/${run}`);
await page.goto(url);
await page.locator("[data-replay-start]").click({ timeout: 20000 });

const outMeta = join(dir, "replays", run, "meta.json");
// A rerun under an existing run name overwrites it: wait for a NEW meta.json.
const startedAt = Date.now();
const savedNow = () => existsSync(outMeta) && statSync(outMeta).mtimeMs >= startedAt - 1000;
const deadline = Date.now() + (meta.durationSec + 60) * 1000;
while (!savedNow()) {
  if (Date.now() > deadline) {
    console.error("Timed out waiting for the replay run to be saved.");
    console.error(logs.slice(verbose ? -80 : -20).join("\n"));
    if (verbose) await page.screenshot({ path: join(dir, "replays", `${run}-timeout.png`) }).catch(() => {});
    await browser.close();
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 1000));
}
await browser.close();
console.log(`Saved recordings/${id}/replays/${run}/`);
for (const l of logs.filter((l) => /error/i.test(l)).slice(0, 10)) console.log("  page:", l);
