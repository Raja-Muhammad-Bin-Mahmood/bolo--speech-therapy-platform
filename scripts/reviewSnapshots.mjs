#!/usr/bin/env node
/**
 * BOLO — screenshots of the review screen for saved debug recordings.
 *
 *   node scripts/reviewSnapshots.mjs <label> [id ...]
 *
 * Opens /debug/review?rec=<id>&verbatim=elevenlabs (the saved bake-off words
 * stand in for the after-Stop verbatim pass: no provider call) and saves the
 * transcript card and the full page to design-snapshots/<label>/ (gitignored).
 * Needs `npm run dev`; drives the installed Chrome through Playwright.
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [label, ...ids0] = process.argv.slice(2);
if (!label) throw new Error("usage: node scripts/reviewSnapshots.mjs <label> [id ...]");
const ids = ids0.length ? ids0 : ["2026-12-13T15-33-30-free", "2026-12-13T15-14-12-free", "2026-12-13T15-36-07-free"];
const out = join(root, "design-snapshots", label);
mkdirSync(out, { recursive: true });
const base = process.env.BOLO_URL ?? "http://localhost:5173";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
for (const id of ids) {
  await page.goto(`${base}/debug/review?debug=1&rec=${id}&verbatim=elevenlabs`);
  await page.waitForURL(/\/analysis/, { timeout: 15000 });
  const card = page.getByRole("heading", { name: "Your Transcript" }).locator("xpath=ancestor::div[contains(@class,'mb-8')][1]");
  await card.waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await card.screenshot({ path: join(out, `review-${id.slice(11, 19)}-transcript.png`) });
  await page.screenshot({ path: join(out, `review-${id.slice(11, 19)}-page.png`), fullPage: true });
  console.log(`saved ${id}`);
}
await browser.close();
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(`→ ${out}`);
