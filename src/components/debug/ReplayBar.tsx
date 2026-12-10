/**
 * BOLO — dev-only replay control. Renders nothing unless the page was opened
 * with ?debug=1&replay=<id>. "Start replay" supplies the user gesture audio
 * playback needs, starts the page's session with the recorded settings, and
 * presses Stop at the recorded moment.
 */
import { useEffect, useRef, useState } from "react";
import { replayInfo, type ReplayInfo } from "../../lib/debug/replay";

interface Props {
  onStart: (info: ReplayInfo) => void;
  onStop: () => void;
}

export default function ReplayBar({ onStart, onStop }: Props) {
  const [info] = useState(() => replayInfo());
  const [state, setState] = useState<"ready" | "running" | "done">("ready");
  const stopRef = useRef(onStop);
  stopRef.current = onStop;

  useEffect(() => {
    if (state !== "running" || !info) return;
    const t = window.setTimeout(() => {
      stopRef.current();
      setState("done");
    }, info.stopAtMs);
    return () => clearTimeout(t);
  }, [state, info]);

  if (!info) return null;
  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-3 rounded-tile bg-deep-space px-3 py-2 text-caption text-white shadow-menu border border-white/20"
    >
      <span>
        Replay {info.config.id} · {info.mode} · providers {info.config.providers} · stop at{" "}
        {(info.stopAtMs / 1000).toFixed(1)} s · {state}
      </span>
      {state === "ready" && (
        <button
          type="button"
          data-replay-start
          className="rounded-control border border-white/30 px-3 py-1 text-white hover:bg-white/10"
          onClick={() => {
            setState("running");
            onStart(info);
          }}
        >
          Start replay
        </button>
      )}
    </div>
  );
}
