/**
 * BOLO — developer-only UI switch.
 *
 * Raw detector telemetry (RMS / ZCR / ΔE meters, sensor counters) helps
 * tune the DSP but competes with speaking and reads like a verdict to a
 * user. It is hidden unless debug mode is on:
 *
 *   • open any page with ?debug=1   (remembered in this browser)
 *   • open any page with ?debug=0   (turns it off again)
 */
const KEY = "bolo_debug";

export function isDebugUI(): boolean {
  // ?snap=1 (dev): a replay for screenshots shows the page as users see it
  try {
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("snap") === "1") return false;
  } catch {
    /* no window */
  }
  return isDebugMode();
}

/** Debug mode itself (the recorder and replays), whatever the UI shows. */
export function isDebugMode(): boolean {
  try {
    const q = new URLSearchParams(window.location.search);
    const param = q.get("debug");
    if (param === "1") localStorage.setItem(KEY, "1");
    if (param === "0") localStorage.removeItem(KEY);
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}
