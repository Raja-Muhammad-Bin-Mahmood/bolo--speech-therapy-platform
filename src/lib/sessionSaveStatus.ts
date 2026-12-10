/**
 * BOLO — result of saving a finished session to the user's account.
 *
 * The session pages (Free Practice, Script, Closer) start persistMarkers and
 * persistEvents at session end and move straight on to /analysis; they don't
 * wait. This store keeps the outcome per session id so the review screen can
 * show a small notice when saving failed, and reload the session's events
 * once saving finished (the first load can run before the writes land).
 *
 * In memory only: after a reload there is no status and no notice.
 */
import { useSyncExternalStore } from "react";
import type { PersistResult } from "./manualAnnotations";

export type SessionSaveState =
  | { status: "saving" }
  | { status: "saved" }
  | { status: "failed"; error: string };

export interface SaveStep {
  /** What was being saved, as the notice names it ("markers", "detected moments"). */
  label: string;
  result: Promise<PersistResult>;
}

const states = new Map<string, SessionSaveState>();
const listeners = new Set<() => void>();

function set(sessionId: string, state: SessionSaveState) {
  states.set(sessionId, state);
  for (const l of listeners) l();
}

export function getSessionSaveState(sessionId: string | null | undefined): SessionSaveState | null {
  return sessionId ? states.get(sessionId) ?? null : null;
}

/** Record the saves for one session and settle them into one state. Never
 *  rejects. Failures name each step and its reason. */
export async function trackSessionSave(sessionId: string, steps: SaveStep[]): Promise<SessionSaveState> {
  set(sessionId, { status: "saving" });
  const results = await Promise.all(
    steps.map(async (s) => {
      try {
        return { label: s.label, res: await s.result };
      } catch (err) {
        return { label: s.label, res: { ok: false, error: String((err as Error)?.message ?? err) } as PersistResult };
      }
    })
  );
  const failed = results.filter((r) => !r.res.ok);
  const state: SessionSaveState =
    failed.length === 0
      ? { status: "saved" }
      : {
          status: "failed",
          error: failed.map((f) => `${f.label}: ${f.res.error ?? "unknown error"}`).join("; "),
        };
  set(sessionId, state);
  return state;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The save state of one session, live. null when nothing was tracked. */
export function useSessionSaveState(sessionId: string | null | undefined): SessionSaveState | null {
  return useSyncExternalStore(
    subscribe,
    () => getSessionSaveState(sessionId),
    () => null
  );
}

/** Test helper. */
export function resetSessionSaveStates() {
  states.clear();
}
