/** Display preferences persist per browser and drive <html> data attributes. */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { applyDisplayPrefs, getDisplayPrefs, setDisplayPrefs } from "../src/lib/displayPrefs";

beforeEach(() => {
  setDisplayPrefs({ reduceMotion: false, reduceTransparency: false });
  localStorage.clear();
});

test("defaults follow the OS (no attributes set)", () => {
  const root = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  applyDisplayPrefs(getDisplayPrefs(), root);
  assert.deepEqual({ ...root.dataset }, {});
});

test("turning options on sets data-motion / data-transparency and persists", () => {
  setDisplayPrefs({ reduceTransparency: true });
  assert.deepEqual(JSON.parse(localStorage.getItem("bolo_display_prefs")!), { reduceMotion: false, reduceTransparency: true });
  const root = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  applyDisplayPrefs({ reduceMotion: true, reduceTransparency: true }, root);
  assert.deepEqual({ ...root.dataset }, { motion: "reduce", transparency: "reduce" });
  applyDisplayPrefs({ reduceMotion: false, reduceTransparency: false }, root);
  assert.deepEqual({ ...root.dataset }, {});
});
