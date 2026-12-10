/**
 * BOLO — React glue for the debug session recorder: log diffs of live lists
 * (DSP events, transcript tokens, tags) whenever they change. No-op unless
 * the recorder is active (dev server + ?debug=1 + a session in progress).
 */
import { useEffect, useMemo } from "react";
import * as rec from "./recorder";

export function useRecTap<T>(name: string, list: readonly T[] | null | undefined, key: (item: T, i: number) => string): void {
  useEffect(() => {
    if (!list || !rec.isRecording()) return;
    rec.tapList(name, list, key);
    // key is a stable inline function by convention; list identity drives it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);
}

/** Key for detector events: type + start time (ms) + source lane. */
export function eventKey(e: { type: string; startTime: number; source?: string }): string {
  return `${e.type}@${Math.round(e.startTime * 1000)}${e.source ? `/${e.source}` : ""}`;
}

/** The standard set of live lists every speech page records. */
export function useRecPipelineTaps(p: {
  acoustic?: readonly { type: string; startTime: number; source?: string }[];
  sensor?: readonly { type: string; startTime: number; source?: string }[];
  merged?: readonly { type: string; startTime: number; source?: string }[];
  tokens?: readonly { id: string }[];
  wordTags?: Map<string, unknown>;
  pauses?: readonly { id: string }[];
  recovered?: readonly unknown[];
}): void {
  useRecTap("dsp.acoustic", p.acoustic, eventKey);
  useRecTap("dsp.sensor", p.sensor, eventKey);
  useRecTap("dsp.merged", p.merged, eventKey);
  useRecTap("tokens", p.tokens, (t) => t.id);
  const tagList = useMemoEntries(p.wordTags);
  useRecTap("wordTags", tagList, (e) => e[0]);
  useRecTap("pauses", p.pauses, (x) => x.id);
  useRecTap("recovered", p.recovered, (_x, i) => String(i));
}

function useMemoEntries(m: Map<string, unknown> | undefined): [string, unknown][] | undefined {
  return useMemo(() => (m ? [...m.entries()] : undefined), [m]);
}
