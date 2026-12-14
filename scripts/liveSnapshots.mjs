#!/usr/bin/env node
/**
 * BOLO — screenshots of the LIVE session views (Free Practice, Script Mode)
 * and the review after Stop, from saved recordings.
 *
 *   node scripts/liveSnapshots.mjs <label> [--at 7] [--widths 1440,390]
 *
 * Replays recordings with their saved provider messages (providers=saved:
 * no provider calls, no credit, no account; see replayRecording.mjs) and
 * takes a screenshot mid-session (--at seconds after start) and of the
 * review page after Stop. Needs `npm run dev`. Uses the installed Chrome.
 * Output: design-snapshots/<label>/live-<view>-<width>.png (gitignored) and
 * colors.json (every computed colour, per view and width), so
 *   node scripts/designSnapshots.mjs --diff <before> <after>
 * checks the live views for new colour values too.
 * The replay runs are written under recordings/<id>/replays/snap-<view>/.
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { collectColours } from "./colourInventory.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const label = args[0];
if (!label || label.startsWith("--")) {
  console.error("usage: node scripts/liveSnapshots.mjs <label> [--at 7] [--widths 1440,390]");
  process.exit(2);
}
const flag = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const AT = Number(flag("--at", "7"));
const WIDTHS = flag("--widths", "1440,390").split(",").map(Number);
const BASE = "http://localhost:5173";
const out = join(root, "design-snapshots", label);
mkdirSync(out, { recursive: true });

// T5 (sound repetitions) in Free Practice; T4 (word repetitions) read as
// Script Mode with its own script as the passage (?script=, dev only).
const VIEWS = [
  { name: "free", route: "/session", id: "2026-12-13T15-33-30-free", extra: "" },
  { name: "script", route: "/session/script", id: "2026-12-13T15-28-29-free", extra: "&script=T4" },
];

const colours = {};
const browser = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] });
for (const v of VIEWS) {
  for (const width of WIDTHS) {
    const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 } });
    const url = `${BASE}${v.route}?debug=1&snap=1&replay=${v.id}&run=snap-${v.name}${v.extra}`;
    await page.goto(url);
    await page.locator("[data-replay-start]").click({ timeout: 20000 });
    await page.waitForTimeout(AT * 1000);
    await page.screenshot({ path: join(out, `live-${v.name}-${width}.png`) });
    colours[`live-${v.name}@${width}`] = await page.evaluate(collectColours);
    // after Stop: the review (the replay stops itself at the end of the audio)
    if (width === WIDTHS[0]) {
      await page.waitForURL(/\/analysis/, { timeout: 90000 }).catch(() => {});
      await page.waitForTimeout(2500);
      await page.screenshot({ path: join(out, `review-${v.name}-${width}.png`), fullPage: true });
      colours[`review-${v.name}@${width}`] = await page.evaluate(collectColours);
    }
    await page.close();
    console.log(`${v.name} ${width}: done`);
  }
}
await browser.close();
writeFileSync(join(out, "colors.json"), JSON.stringify(colours, null, 2));
console.log(`wrote design-snapshots/${label}/`);
