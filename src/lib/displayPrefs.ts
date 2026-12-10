/**
 * BOLO — display preferences: reduce motion and reduce transparency.
 *
 * Both default to following the OS setting (CSS media queries in
 * index.css). Turning one on here forces it regardless of the OS by setting
 * data-motion / data-transparency on <html>. Stored per browser.
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";

export interface DisplayPrefs {
  reduceMotion: boolean;
  reduceTransparency: boolean;
}

const KEY = "bolo_display_prefs";
const DEFAULTS: DisplayPrefs = { reduceMotion: false, reduceTransparency: false };
const listeners = new Set<() => void>();
let current: DisplayPrefs = read();

function read(): DisplayPrefs {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    const p = raw ? JSON.parse(raw) : {};
    return { reduceMotion: p.reduceMotion === true, reduceTransparency: p.reduceTransparency === true };
  } catch {
    return { ...DEFAULTS };
  }
}

export function applyDisplayPrefs(p: DisplayPrefs, root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null): void {
  if (!root) return;
  if (p.reduceMotion) root.dataset.motion = "reduce";
  else delete root.dataset.motion;
  if (p.reduceTransparency) root.dataset.transparency = "reduce";
  else delete root.dataset.transparency;
}

export function getDisplayPrefs(): DisplayPrefs {
  return current;
}

export function setDisplayPrefs(next: Partial<DisplayPrefs>): void {
  current = { ...current, ...next };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage full or blocked: the setting still applies for this visit.
  }
  applyDisplayPrefs(current);
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useDisplayPrefs(): [DisplayPrefs, (next: Partial<DisplayPrefs>) => void] {
  const prefs = useSyncExternalStore(subscribe, getDisplayPrefs, getDisplayPrefs);
  useEffect(() => applyDisplayPrefs(prefs), [prefs]);
  const set = useCallback((n: Partial<DisplayPrefs>) => setDisplayPrefs(n), []);
  return [prefs, set];
}
