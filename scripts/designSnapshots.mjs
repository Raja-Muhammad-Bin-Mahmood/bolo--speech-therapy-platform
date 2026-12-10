#!/usr/bin/env node
/**
 * BOLO — design snapshots: screenshots + computed-colour inventory.
 *
 *   node scripts/designSnapshots.mjs <label> [baseUrl]
 *   node scripts/designSnapshots.mjs --diff <labelA> <labelB>
 *
 * Drives the locally installed Chrome through Playwright (channel "chrome"),
 * so no browser download is needed. Needs `npm run dev` running. Writes to
 * design-snapshots/<label>/ (gitignored):
 *   <page>-<width>.png        full-page screenshot at 1440 and 390 wide
 *   colors.json               every colour value the page computes, per page
 * --diff lists colour values present in B but not in A (new colours) and
 * the reverse, per page. An empty "added" list means no new colour value.
 * Offline: only talks to the local dev server.
 */
import { chromium } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outRoot = join(root, "design-snapshots");

const PAGES = [
  { name: "home", path: "/" },
  { name: "dashboard", path: "/dashboard" },
  { name: "session", path: "/session" },
  { name: "closer", path: "/closer" },
];
const WIDTHS = [1440, 390];

if (process.argv[2] === "--diff") {
  const [a, b] = process.argv.slice(3);
  const A = JSON.parse(readFileSync(join(outRoot, a, "colors.json"), "utf8"));
  const B = JSON.parse(readFileSync(join(outRoot, b, "colors.json"), "utf8"));
  let added = 0;
  for (const key of Object.keys(B)) {
    const before = new Set(A[key] ?? []);
    const after = new Set(B[key]);
    const plus = [...after].filter((c) => !before.has(c));
    const minus = [...before].filter((c) => !after.has(c));
    added += plus.length;
    console.log(`${key}: ${after.size} colours; added ${plus.length}${plus.length ? " " + JSON.stringify(plus) : ""}; no longer used ${minus.length}${minus.length ? " " + JSON.stringify(minus) : ""}`);
  }
  const allA = new Set(Object.values(A).flat());
  const novel = [...new Set(Object.values(B).flat())].filter((c) => !allA.has(c));
  console.log(`\nColour values in ${b} that appear nowhere in ${a}: ${novel.length ? JSON.stringify(novel) : "none"}`);
  process.exit(novel.length ? 1 : 0);
}

const label = process.argv[2];
const base = process.argv[3] ?? "http://localhost:5173";
if (!label) {
  console.error("usage: node scripts/designSnapshots.mjs <label> [baseUrl] | --diff <a> <b>");
  process.exit(2);
}
const outDir = join(outRoot, label);
mkdirSync(outDir, { recursive: true });

/** Runs in the page: every colour value from computed styles. */
function collectColours() {
  const props = [
    "color", "backgroundColor", "borderTopColor", "borderRightColor", "borderBottomColor",
    "borderLeftColor", "outlineColor", "boxShadow", "textShadow", "backgroundImage",
    "fill", "stroke", "caretColor", "textDecorationColor",
  ];
  const re = /(rgba?\([^)]*\)|oklch\([^)]*\)|oklab\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b)/gi;
  const found = new Set();
  const visit = (el, pseudo) => {
    const cs = getComputedStyle(el, pseudo);
    if (pseudo && (cs.content === "none" || cs.content === "normal")) return;
    if (cs.display === "none") return;
    for (const p of props) {
      const v = cs[p];
      if (!v || v === "none") continue;
      for (const m of v.matchAll(re)) {
        const c = m[0].replace(/\s+/g, " ");
        if (/^rgba\([^)]*,\s*0\)$/.test(c)) continue; // fully transparent
        found.add(c);
      }
    }
  };
  for (const el of document.querySelectorAll("body *")) {
    visit(el, null);
    visit(el, "::before");
    visit(el, "::after");
  }
  return [...found].sort();
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const colours = {};
try {
  for (const width of WIDTHS) {
    const ctx = await browser.newContext({
      viewport: { width, height: width > 500 ? 900 : 844 },
      deviceScaleFactor: 1,
      reducedMotion: "reduce",
    });
    const page = await ctx.newPage();
    for (const p of PAGES) {
      await page.goto(base + p.path, { waitUntil: "networkidle" });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: join(outDir, `${p.name}-${width}.png`), fullPage: true });
      colours[`${p.name}@${width}`] = await page.evaluate(collectColours);
      if (width < 768 && p.name === "dashboard") {
        // Phone menu open.
        const btn = page.getByRole("button", { name: /open menu/i });
        if (await btn.count()) {
          await btn.click();
          await page.waitForTimeout(400);
          await page.screenshot({ path: join(outDir, `${p.name}-menu-${width}.png`) });
          colours[`${p.name}-menu@${width}`] = await page.evaluate(collectColours);
        }
      }
    }
    await ctx.close();
  }
} finally {
  await browser.close();
}
writeFileSync(join(outDir, "colors.json"), JSON.stringify(colours, null, 2));
console.log(`wrote ${outDir}`);
