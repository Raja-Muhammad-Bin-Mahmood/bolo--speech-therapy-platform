#!/usr/bin/env node
/**
 * BOLO — unit test runner (`npm test`).
 *
 * Bundles every tests/*.test.ts with esbuild (already installed through
 * Vite) and runs the bundles with Node's built-in test runner. No network,
 * no provider accounts. A small in-memory localStorage stands in for the
 * browser so the guest (local) persistence path is exercised for real.
 */
import { build } from "esbuild";
import { readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(root, "tests");
const outDir = join(root, "node_modules", ".cache", "bolo-tests");
mkdirSync(outDir, { recursive: true });

const setup = join(outDir, "setup.mjs");
writeFileSync(
  setup,
  `const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
  clear: () => store.clear(),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
`
);

const files = readdirSync(testDir).filter((f) => f.endsWith(".test.ts"));
const outputs = [];
for (const f of files) {
  const outfile = join(outDir, f.replace(/\.ts$/, ".mjs"));
  await build({
    entryPoints: [join(testDir, f)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
    // Supabase is only touched on the signed-in path; keep it external.
    external: ["@supabase/supabase-js"],
  });
  outputs.push(outfile);
}

const res = spawnSync(process.execPath, ["--import", pathToFileURL(setup).href, "--test", ...outputs], {
  stdio: "inherit",
});
process.exit(res.status ?? 1);
