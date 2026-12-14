/**
 * BOLO — open the review screen for a saved debug recording (dev only).
 *
 *   /debug/review?debug=1&rec=<id>[&run=<replayRun>][&closer=elevenlabs|assemblyai]
 *
 * Loads the review payload the session handed to /analysis (the `review`
 * line of events.jsonl, or of a replay run) and opens /analysis with it, so
 * the review can be checked without recording again. `closer=` attaches the
 * saved bake-off words (recordings/<id>/verbatim/<service>.words.json) as the
 * after-Stop closer listen, instead of calling the edge function: no
 * provider call, no credit. Without a sign-in the review list (That
 * happened / Not right) stays empty; the transcript markers still show.
 */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { parseLines, recTiming, reviewPayload, type RecMeta } from "../../lib/debug/recordingModel";

export default function ReviewRecording() {
  const navigate = useNavigate();
  const [status, setStatus] = useState("Loading…");
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = q.get("rec");
    const run = q.get("run");
    const closer = q.get("closer");
    if (!id) {
      setStatus("Add ?rec=<recording id> to the address.");
      return;
    }
    void (async () => {
      const base = `/__bolo/recordings/${encodeURIComponent(id)}`;
      const runQ = run ? `?run=${encodeURIComponent(run)}` : "";
      const metaRes = await fetch(`${base}/meta.json${runQ}`);
      const linesRes = await fetch(`${base}/events.jsonl${runQ}`);
      if (!metaRes.ok || !linesRes.ok) {
        setStatus("Could not load that recording.");
        return;
      }
      const meta = (await metaRes.json()) as RecMeta;
      const lines = parseLines(await linesRes.text());
      const payload = reviewPayload(lines);
      if (!payload) {
        setStatus("That recording has no review payload.");
        return;
      }
      let closerResult: unknown = undefined;
      if (closer === "elevenlabs" || closer === "assemblyai") {
        const w = await fetch(`${base}/verbatim/${closer}.words.json`);
        if (w.ok) {
          // bake-off words are in audio time; the review works on the session clock
          const off = recTiming(meta, lines).sessionToAudio ?? 0;
          const words = ((await w.json()) as { text: string; start: number; end: number }[]).map((x) => ({ ...x, start: x.start - off, end: x.end - off }));
          closerResult = { provider: closer, words, durationSec: meta.durationSec, debug: true };
        }
      }
      navigate("/analysis?debug=1", { state: { ...payload, debugRecordingId: id, debugCloser: closerResult } });
    })();
  }, [navigate]);
  return <p className="p-6 text-sm text-soft-gray">{status}</p>;
}
