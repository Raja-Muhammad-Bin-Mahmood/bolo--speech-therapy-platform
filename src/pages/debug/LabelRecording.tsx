/**
 * BOLO — ground-truth labelling for debug recordings (dev server only,
 * route /debug/label, data served to loopback clients only).
 *
 * Shows the waveform of recordings/<id>/audio.wav with, on the same audio
 * timeline: the true words (editable), what Deepgram and Speechmatics
 * returned, what the app's transcript showed, and what the DSP lanes fired.
 * Drag on the waveform to select a region; Space plays it. Mark events
 * (type, region, the word it belongs to or "between words") and correct the
 * words, then Save: labels.json next to the recording.
 *
 * Candidate review (Phase 3): scripts/findStammerCandidates pre-marks
 * possible stammers (status "candidate"). Open /debug/label?debug=1&rec=<id>:
 * each candidate is zoomed, selected and played; Y = yes (type from 1–7,
 * region = the selection, drag to adjust), U = yes but unsure, N = no,
 * R = play again, ←/→ = previous/next. Every decision saves at once.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { decodeWav } from "../../lib/debug/wav";
import {
  LABEL_NAMES,
  LABEL_TYPES,
  appEvents,
  appTokens,
  parseLines,
  providerWords,
  recTiming,
  type LabelEvent,
  type LabelType,
  type LabelWord,
  type Labels,
  type RecLine,
  type RecMeta,
} from "../../lib/debug/recordingModel";

interface Listed {
  id: string;
  meta: RecMeta | null;
  hasLabels: boolean;
  replays: string[];
}

interface Loaded {
  id: string;
  meta: RecMeta;
  lines: RecLine[];
  samples: Float32Array;
  sr: number;
}

const fmt = (s: number) => s.toFixed(2);
const uid = () => Math.random().toString(36).slice(2, 9);

const TYPE_COLOUR: Record<LabelType, string> = {
  sound_repetition: "bg-destructive/60",
  word_repetition: "bg-electric-violet/60",
  prolongation: "bg-neon-purple/60",
  block: "bg-vibrant-indigo/70",
  interjection: "bg-lavender-mist/40",
  revision: "bg-chrome-purple/50",
  pause: "bg-soft-gray/30",
};

async function getJson<T>(url: string): Promise<T | null> {
  const r = await fetch(url);
  return r.ok ? ((await r.json()) as T) : null;
}

export default function LabelRecording() {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const [list, setList] = useState<Listed[]>([]);
  const [rec, setRec] = useState<Loaded | null>(null);
  /** App rows (transcript, DSP) from the original session or a replay run. */
  const [run, setRun] = useState<string>("");
  const [runData, setRunData] = useState<{ meta: RecMeta; lines: RecLine[] } | null>(null);
  const [words, setWords] = useState<LabelWord[]>([]);
  const [events, setEvents] = useState<LabelEvent[]>([]);
  const [notes, setNotes] = useState("");
  const [status, setStatus] = useState("");
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<[number, number]>([0, 10]);
  const [sel, setSel] = useState<[number, number] | null>(null);
  const [playhead, setPlayhead] = useState(0);
  /** index into the open candidates (status "candidate") being reviewed */
  const [cand, setCand] = useState(0);
  const [form, setForm] = useState<{ type: LabelType; word: string; certain: boolean; note: string }>({
    type: "block",
    word: "between",
    certain: true,
    note: "",
  });

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<{ ctx: AudioContext; src: AudioBufferSourceNode | null; startedAt: number; from: number } | null>(null);
  const rafRef = useRef(0);

  useEffect(() => {
    if (!local) return;
    void getJson<Listed[]>("/__bolo/recordings").then((l) => setList(l ?? []));
  }, [local]);

  // ?rec=<id> opens a recording directly (links from the labelling walkthrough)
  const autoRec = useMemo(() => new URLSearchParams(window.location.search).get("rec"), []);
  /** ?t=<s>&t2=<s>: open at that moment (links from score:verbatim) */
  const autoT = useMemo(() => {
    const q = new URLSearchParams(window.location.search);
    const t = Number(q.get("t"));
    if (!q.get("t") || !Number.isFinite(t)) return null;
    const t2 = Number(q.get("t2"));
    return [t, Number.isFinite(t2) && t2 > t ? t2 : t + 1] as [number, number];
  }, []);
  const skipAutoFocus = useRef(!!autoT);

  const load = useCallback(async (id: string) => {
    setStatus("Loading…");
    const base = `/__bolo/recordings/${encodeURIComponent(id)}`;
    const meta = await getJson<RecMeta>(`${base}/meta.json`);
    const text = await (await fetch(`${base}/events.jsonl`)).text();
    const wavRes = await fetch(`${base}/audio.wav`);
    if (!meta || !wavRes.ok) {
      setStatus("Could not load that recording.");
      return;
    }
    const { samples, sampleRate } = decodeWav(new Uint8Array(await wavRes.arrayBuffer()));
    const lines = parseLines(text);
    const labels = await getJson<Labels>(`${base}/labels.json`);
    setRec({ id, meta, lines, samples, sr: sampleRate });
    const pw = providerWords(meta, lines);
    const seed = pw.deepgram.length ? pw.deepgram : pw.speechmatics;
    setWords(labels?.words ?? seed.map((w) => ({ text: w.text, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })));
    setEvents(labels?.events ?? []);
    setNotes(labels?.notes ?? "");
    setDirty(!labels);
    const dur = samples.length / sampleRate;
    if (autoT && id === autoRec) {
      setView([Math.max(0, autoT[0] - 2), Math.min(dur, autoT[1] + 2)]);
      setSel(autoT);
    } else {
      setView([0, Math.min(10, dur)]);
      setSel(null);
    }
    setPlayhead(0);
    setRun("");
    setRunData(null);
    setStatus(labels ? "Loaded saved labels." : "No labels yet: words seeded from the provider. Correct them.");
    setCand(0);
  }, [autoT, autoRec]);

  useEffect(() => {
    if (local && autoRec) void load(autoRec);
  }, [local, autoRec, load]);

  useEffect(() => {
    if (!rec || !run) {
      setRunData(null);
      return;
    }
    const base = `/__bolo/recordings/${encodeURIComponent(rec.id)}`;
    const q = `?run=${encodeURIComponent(run)}`;
    void (async () => {
      const meta = await getJson<RecMeta>(`${base}/meta.json${q}`);
      const res = await fetch(`${base}/events.jsonl${q}`);
      if (meta && res.ok) setRunData({ meta, lines: parseLines(await res.text()) });
    })();
  }, [rec, run]);

  const derived = useMemo(() => {
    if (!rec) return null;
    const timing = recTiming(rec.meta, rec.lines);
    const app = runData ?? { meta: rec.meta, lines: rec.lines };
    const appTiming = runData ? recTiming(runData.meta, runData.lines) : timing;
    return {
      timing,
      pw: providerWords(rec.meta, rec.lines, timing),
      tokens: appTokens(app.lines, appTiming),
      dsp: appEvents(app.lines, appTiming),
    };
  }, [rec, runData]);

  const duration = rec ? rec.samples.length / rec.sr : 0;
  const [v0, v1] = view;
  const span = Math.max(0.01, v1 - v0);
  const pct = (t: number) => `${((t - v0) / span) * 100}%`;
  const wpct = (a: number, b: number) => `${(Math.max(0, b - a) / span) * 100}%`;

  // ── waveform ──
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !rec) return;
    const w = (c.width = c.clientWidth * devicePixelRatio);
    const h = (c.height = c.clientHeight * devicePixelRatio);
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, w, h);
    g.fillStyle = "rgba(189,140,255,0.75)";
    const s0 = Math.floor(v0 * rec.sr);
    const per = (span * rec.sr) / w;
    for (let x = 0; x < w; x++) {
      const a = Math.floor(s0 + x * per);
      const b = Math.min(rec.samples.length, Math.floor(s0 + (x + 1) * per));
      let lo = 0;
      let hi = 0;
      for (let i = Math.max(0, a); i < b; i++) {
        const v = rec.samples[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const y0 = h / 2 - hi * h * 0.48;
      const y1 = h / 2 - lo * h * 0.48;
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
  }, [rec, v0, span]);

  // ── playback ──
  const stop = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    try {
      audioRef.current?.src?.stop();
    } catch {
      /* already stopped */
    }
    if (audioRef.current) audioRef.current.src = null;
  }, []);

  const play = useCallback(
    (from: number, to: number) => {
      if (!rec) return;
      stop();
      const ctx = audioRef.current?.ctx ?? new AudioContext();
      const buf = ctx.createBuffer(1, rec.samples.length, rec.sr);
      buf.getChannelData(0).set(rec.samples);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0, from, Math.max(0.05, to - from));
      audioRef.current = { ctx, src, startedAt: ctx.currentTime, from };
      const tick = () => {
        const a = audioRef.current;
        if (!a?.src) return;
        const t = a.from + (a.ctx.currentTime - a.startedAt);
        setPlayhead(t);
        if (t < to) rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
      src.onended = () => cancelAnimationFrame(rafRef.current);
    },
    [rec, stop]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        if (audioRef.current?.src) stop();
        else if (sel) play(sel[0], sel[1]);
        else play(playhead, Math.min(duration, playhead + 5));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel, playhead, duration, play, stop]);

  // ── selection by drag ──
  const dragRef = useRef<number | null>(null);
  const timeAt = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.max(0, Math.min(duration, v0 + ((e.clientX - r.left) / r.width) * span));
  };

  const overlapping = useMemo(() => {
    if (!sel) return [] as number[];
    return words.map((w, i) => ({ w, i })).filter(({ w }) => w.end > sel[0] && w.start < sel[1]).map(({ i }) => i);
  }, [sel, words]);

  useEffect(() => {
    setForm((f) => ({ ...f, word: overlapping.length ? String(overlapping[0]) : "between" }));
  }, [overlapping]);

  const save = async (evs: LabelEvent[] = events) => {
    if (!rec) return;
    const body: Labels = {
      version: 1,
      recordingId: rec.id,
      words: [...words].sort((a, b) => a.start - b.start),
      events: [...evs].sort((a, b) => a.start - b.start),
      notes,
      updatedAt: new Date().toISOString(),
    };
    const r = await fetch(`/__bolo/recordings/${encodeURIComponent(rec.id)}/labels.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body, null, 2),
    });
    const open = body.events.filter((e) => e.status === "candidate").length;
    setStatus(
      r.ok
        ? `Saved labels.json (${body.words.length} words, ${body.events.filter((e) => e.status == null).length} labels${open ? `, ${open} candidates left` : ""}).`
        : `Save failed: ${r.status}`
    );
    if (r.ok) setDirty(false);
  };

  const editWords = (fn: (w: LabelWord[]) => LabelWord[]) => {
    setWords((w) => fn(w));
    setDirty(true);
  };

  // ── candidate review ──
  const openCands = useMemo(() => events.filter((e) => e.status === "candidate").sort((a, b) => a.start - b.start), [events]);
  const current = openCands.length ? openCands[Math.min(cand, openCands.length - 1)] : null;
  const decided = events.filter((e) => e.origin === "natural" && e.status !== "candidate" && e.why).length;
  const focusCand = useCallback(
    (c: LabelEvent | null, autoplay = true) => {
      if (!c || !rec) return;
      const d = rec.samples.length / rec.sr;
      const pad = Math.max(1.5, (c.end - c.start) * 0.4);
      setView([Math.max(0, c.start - pad), Math.min(d, c.end + pad)]);
      setSel([c.start, c.end]);
      setForm((f) => ({ ...f, type: c.type, word: c.word == null ? "between" : String(c.word), certain: true }));
      if (autoplay) play(Math.max(0, c.start - 0.4), Math.min(d, c.end + 0.4));
    },
    [rec, play]
  );
  const currentId = current?.id;
  useEffect(() => {
    // focus (and play) each candidate as it comes up; a ?t= link wins the first time
    if (current && skipAutoFocus.current) {
      skipAutoFocus.current = false;
      return;
    }
    if (current) focusCand(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId]);

  const decide = useCallback(
    (answer: "yes" | "unsure" | "no") => {
      if (!current) return;
      const region = sel ?? [current.start, current.end];
      const next = events.map((e) => {
        if (e.id !== current.id) return e;
        if (answer === "no") return { ...e, status: "rejected" as const, suggested: e.suggested ?? e.type };
        const { status: _s, ...rest } = e;
        return {
          ...rest,
          suggested: e.suggested ?? e.type,
          type: form.type,
          start: +region[0].toFixed(3),
          end: +region[1].toFixed(3),
          word: form.word === "between" ? null : Number(form.word),
          certain: answer === "yes",
          origin: "natural" as const,
        };
      });
      setEvents(next);
      void save(next);
      // the decided one leaves the open list, so the same index is the next one
      setCand((i) => Math.min(i, Math.max(0, openCands.length - 2)));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [current, sel, events, form, openCands.length]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !current) return;
      const k = e.key.toLowerCase();
      if (k === "y") decide("yes");
      else if (k === "u") decide("unsure");
      else if (k === "n") decide("no");
      else if (k === "r") focusCand(current);
      else if (e.key === "ArrowRight") setCand((i) => Math.min(openCands.length - 1, i + 1));
      else if (e.key === "ArrowLeft") setCand((i) => Math.max(0, i - 1));
      else if (/^[1-7]$/.test(e.key)) setForm((f) => ({ ...f, type: LABEL_TYPES[Number(e.key) - 1] }));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, decide, focusCand, openCands.length]);

  if (!local) return <p className="p-8 text-white">The labelling page only runs on localhost.</p>;

  const row = (label: string, items: { key: string; start: number; end: number; text: string; cls: string; title?: string }[]) => (
    <div className="flex items-stretch gap-2">
      <div className="w-28 shrink-0 text-caption text-soft-gray pt-1">{label}</div>
      <div className="relative h-7 flex-1 overflow-hidden rounded-tile bg-surface-1">
        {items
          .filter((i) => i.end >= v0 && i.start <= v1)
          .map((i) => (
            <button
              key={i.key}
              type="button"
              title={i.title ?? `${i.text} ${fmt(i.start)}–${fmt(i.end)}`}
              onClick={() => setSel([i.start, i.end])}
              className={`absolute top-0.5 bottom-0.5 overflow-hidden rounded-tile px-1 text-left text-micro text-white ${i.cls}`}
              style={{ left: pct(i.start), width: wpct(i.start, i.end) }}
            >
              {i.text}
            </button>
          ))}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-deep-space p-6 text-white">
      <div className="mx-auto max-w-[1400px] space-y-4">
        <header className="flex flex-wrap items-center gap-3">
          <h1 className="font-heading text-xl font-semibold">Label a recording</h1>
          <select
            className="rounded-tile bg-surface-2 px-3 py-2 text-sm"
            value={rec?.id ?? ""}
            onChange={(e) => e.target.value && void load(e.target.value)}
          >
            <option value="">Choose a recording…</option>
            {list.map((l) => (
              <option key={l.id} value={l.id}>
                {l.id} · {l.meta?.mode} · {l.meta?.durationSec}s {l.hasLabels ? "· labelled" : ""}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void save()} disabled={!rec} className="rounded-control bg-primary px-4 py-2 text-sm font-medium hover:bg-primary-hover disabled:opacity-50">
            Save labels{dirty ? " *" : ""}
          </button>
          {rec && (
            <label className="flex items-center gap-2 text-sm">
              App rows from
              <select className="rounded-tile bg-surface-2 px-2 py-1" value={run} onChange={(e) => setRun(e.target.value)}>
                <option value="">the live session</option>
                {(list.find((l) => l.id === rec.id)?.replays ?? []).map((r) => (
                  <option key={r} value={r}>
                    replay {r}
                  </option>
                ))}
              </select>
            </label>
          )}
          <span className="text-sm text-soft-gray">{status}</span>
        </header>

        {rec && derived && (
          <>
            {(current || decided > 0) && (
              <section className="space-y-3 rounded-card border border-primary/40 bg-surface-1 p-4" aria-live="polite">
                {current ? (
                  <>
                    <div className="flex flex-wrap items-baseline gap-3">
                      <h2 className="font-heading text-lg font-semibold">
                        Is this a stammer? <span className="text-soft-gray">· candidate {Math.min(cand, openCands.length - 1) + 1} of {openCands.length} left</span>
                      </h2>
                      <span className="font-mono text-caption text-soft-gray">
                        {fmt(current.start)}–{fmt(current.end)} s · {current.word == null ? "between words" : `on “${words[current.word]?.text ?? "?"}”`} · score {current.score ?? "—"}
                      </span>
                    </div>
                    <ul className="list-disc pl-5 text-sm text-white/80">
                      {(current.why ?? []).map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="text-soft-gray">Type (keys 1–7):</span>
                      {LABEL_TYPES.map((t, i) => (
                        <button
                          key={t}
                          type="button"
                          aria-pressed={form.type === t}
                          onClick={() => setForm((f) => ({ ...f, type: t }))}
                          className={`rounded-control border px-2 py-0.5 ${form.type === t ? "border-primary bg-primary/30" : "border-white/20"}`}
                        >
                          {i + 1} {LABEL_NAMES[t]}
                          {form.type === t ? " ✓" : ""}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <select className="rounded-tile bg-surface-2 px-2 py-1" value={form.word} onChange={(e) => setForm({ ...form, word: e.target.value })} aria-label="Which word">
                        <option value="between">Between words</option>
                        {words.map((w, i) => (
                          <option key={i} value={String(i)}>
                            On “{w.text}” ({fmt(w.start)} s)
                          </option>
                        ))}
                      </select>
                      <button type="button" className="rounded-control bg-primary px-4 py-1.5 font-medium hover:bg-primary-hover" onClick={() => decide("yes")}>
                        Y · Yes, a stammer
                      </button>
                      <button type="button" className="rounded-control border border-white/30 px-3 py-1.5" onClick={() => decide("unsure")}>
                        U · Yes, but not sure
                      </button>
                      <button type="button" className="rounded-control border border-white/30 px-3 py-1.5" onClick={() => decide("no")}>
                        N · No
                      </button>
                      <button type="button" className="rounded-control px-3 py-1.5 text-soft-gray hover:text-white" onClick={() => focusCand(current)}>
                        R · Play again
                      </button>
                      <button type="button" className="rounded-control px-2 py-1.5 text-soft-gray hover:text-white" onClick={() => setCand((i) => Math.max(0, i - 1))}>
                        ← Previous
                      </button>
                      <button type="button" className="rounded-control px-2 py-1.5 text-soft-gray hover:text-white" onClick={() => setCand((i) => Math.min(openCands.length - 1, i + 1))}>
                        Skip →
                      </button>
                    </div>
                    <p className="text-caption text-soft-gray">
                      The highlighted selection becomes the event: drag on the waveform first to tighten it. Each answer saves straight away. Heard a stammer that isn't offered? Drag
                      across it and use “Mark an event” below.
                    </p>
                  </>
                ) : (
                  <p className="text-sm">
                    All candidates in this recording are checked ({decided} answered). Anything missed? Drag across it on the waveform and use “Mark an event” below.
                  </p>
                )}
              </section>
            )}
            <section className="rounded-card bg-surface-1 p-3 text-caption text-soft-gray">
              Audio {fmt(duration)} s · Deepgram stream starts at {derived.timing.providerT0.deepgram != null ? fmt(derived.timing.providerT0.deepgram) : "—"} s ·
              Speechmatics at {derived.timing.providerT0.speechmatics != null ? fmt(derived.timing.providerT0.speechmatics) : "—"} s · app clock pin at{" "}
              {derived.timing.pinAudio != null ? fmt(derived.timing.pinAudio) : "—"} s (anything before a provider's start was never sent to it)
              {rec.meta.mode === "script" && rec.meta.info?.passageText && (
                <p className="mt-2 text-sm text-white/80">Passage: {String(rec.meta.info.passageText)}</p>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex items-center gap-2">
                  Window
                  <select
                    className="rounded-tile bg-surface-2 px-2 py-1"
                    value={span.toFixed(0)}
                    onChange={(e) => {
                      const s = Number(e.target.value);
                      setView([v0, Math.min(duration, v0 + s)]);
                    }}
                  >
                    {[3, 5, 10, 20, 40, 120].map((s) => (
                      <option key={s} value={s}>
                        {s} s
                      </option>
                    ))}
                  </select>
                </label>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, duration - span)}
                  step={0.05}
                  value={v0}
                  onChange={(e) => {
                    const s = Number(e.target.value);
                    setView([s, s + span]);
                  }}
                  className="flex-1"
                  aria-label="Scroll the timeline"
                />
                <span className="font-mono text-caption">
                  {fmt(v0)}–{fmt(v1)} s · playhead {fmt(playhead)} {sel ? `· selection ${fmt(sel[0])}–${fmt(sel[1])}` : ""}
                </span>
                <button type="button" className="rounded-control border border-white/20 px-3 py-1" onClick={() => (sel ? play(sel[0], sel[1]) : play(playhead, duration))}>
                  Play (Space)
                </button>
                <button type="button" className="rounded-control border border-white/20 px-3 py-1" onClick={stop}>
                  Stop
                </button>
              </div>

              <div className="flex gap-2">
                <div className="w-28 shrink-0" />
                <div
                  className="relative h-40 flex-1 cursor-crosshair rounded-tile bg-surface-1"
                  onMouseDown={(e) => {
                    dragRef.current = timeAt(e);
                    setSel(null);
                  }}
                  onMouseMove={(e) => {
                    if (dragRef.current == null) return;
                    const t = timeAt(e);
                    setSel([Math.min(dragRef.current, t), Math.max(dragRef.current, t)]);
                  }}
                  onMouseUp={(e) => {
                    const start = dragRef.current;
                    dragRef.current = null;
                    const t = timeAt(e);
                    if (start != null && Math.abs(t - start) < 0.02) {
                      setSel(null);
                      setPlayhead(t);
                    }
                  }}
                >
                  <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
                  {sel && <div className="pointer-events-none absolute inset-y-0 bg-white/10 border-x border-white/40" style={{ left: pct(sel[0]), width: wpct(sel[0], sel[1]) }} />}
                  <div className="pointer-events-none absolute inset-y-0 w-px bg-white" style={{ left: pct(playhead) }} />
                  {derived.timing.providerT0.deepgram != null && (
                    <div className="pointer-events-none absolute inset-y-0 w-px bg-destructive" style={{ left: pct(derived.timing.providerT0.deepgram) }} title="Deepgram stream start" />
                  )}
                </div>
              </div>

              {row(
                "True words",
                words.map((w, i) => ({ key: `w${i}`, start: w.start, end: w.end, text: w.text, cls: "bg-primary/60" }))
              )}
              {row(
                "Your labels",
                events
                  .filter((e) => e.status !== "rejected")
                  .map((e) => ({
                    key: e.id,
                    start: e.start,
                    end: e.end,
                    text: `${e.status === "candidate" ? "candidate: " : ""}${e.type}${e.certain ? "" : "?"}`,
                    cls: e.status === "candidate" ? "border border-dashed border-white/50 bg-transparent" : TYPE_COLOUR[e.type],
                  }))
              )}
              {row(
                "Deepgram",
                derived.pw.deepgram.map((w, i) => ({ key: `d${i}`, start: w.start, end: w.end, text: w.text, cls: "bg-surface-3" }))
              )}
              {row(
                "Speechmatics",
                derived.pw.speechmatics.map((w, i) => ({ key: `s${i}`, start: w.start, end: w.end, text: w.text, cls: "bg-surface-3" }))
              )}
              {row(
                "App transcript",
                derived.tokens.map((t) => ({
                  key: t.id,
                  start: t.start,
                  end: t.end,
                  text: t.disfluency ? `${t.text} [${t.disfluency}]` : t.text,
                  cls: t.disfluency ? "bg-electric-violet/70" : "bg-surface-3",
                }))
              )}
              {row(
                "App DSP",
                derived.dsp.map((e, i) => ({
                  key: `e${i}`,
                  start: e.start,
                  end: Math.max(e.end, e.start + 0.03),
                  text: `${e.type}`,
                  cls: e.lane === "acoustic" ? "bg-destructive/50" : "bg-chrome-purple/50",
                  title: `${e.lane} ${e.type} ${fmt(e.start)}–${fmt(e.end)} conf ${e.confidence ?? "—"}`,
                }))
              )}
            </section>

            <section className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-2 rounded-card bg-surface-1 p-4">
                <h2 className="font-heading font-semibold">Mark an event in the selection</h2>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <select className="rounded-tile bg-surface-2 px-2 py-1" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as LabelType })}>
                    {LABEL_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {LABEL_NAMES[t]}
                      </option>
                    ))}
                  </select>
                  <select className="rounded-tile bg-surface-2 px-2 py-1" value={form.word} onChange={(e) => setForm({ ...form, word: e.target.value })}>
                    <option value="between">Between words</option>
                    {words.map((w, i) => (
                      <option key={i} value={String(i)}>
                        On “{w.text}” ({fmt(w.start)} s)
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={form.certain} onChange={(e) => setForm({ ...form, certain: e.target.checked })} />
                    I'm sure
                  </label>
                  <input
                    className="flex-1 rounded-tile bg-surface-2 px-2 py-1"
                    placeholder="Note (optional)"
                    value={form.note}
                    onChange={(e) => setForm({ ...form, note: e.target.value })}
                  />
                  <button
                    type="button"
                    disabled={!sel}
                    className="rounded-control bg-primary px-3 py-1 disabled:opacity-50"
                    onClick={() => {
                      if (!sel) return;
                      setEvents((ev) => [
                        ...ev,
                        {
                          id: uid(),
                          type: form.type,
                          start: +sel[0].toFixed(3),
                          end: +sel[1].toFixed(3),
                          word: form.word === "between" ? null : Number(form.word),
                          certain: form.certain,
                          origin: "natural",
                          ...(form.note ? { note: form.note } : {}),
                        },
                      ]);
                      setForm({ ...form, note: "" });
                      setDirty(true);
                    }}
                  >
                    Add event
                  </button>
                </div>
                <ul className="max-h-72 space-y-1 overflow-auto text-sm">
                  {[...events]
                    .sort((a, b) => a.start - b.start)
                    .map((e) => (
                      <li key={e.id} className="flex items-center gap-2">
                        <span className={`inline-block h-3 w-3 rounded-full ${TYPE_COLOUR[e.type]}`} aria-hidden />
                        <span className="flex-1">
                          {e.status === "candidate" ? "Candidate: " : e.status === "rejected" ? "Rejected: " : ""}
                          {LABEL_NAMES[e.type]} {e.certain ? "" : "(unsure)"} · {fmt(e.start)}–{fmt(e.end)} s ·{" "}
                          {e.word == null ? "between words" : `on “${words[e.word]?.text ?? "?"}”`}
                          {e.note ? ` · ${e.note}` : ""}
                        </span>
                        <button type="button" className="text-soft-gray hover:text-white" onClick={() => play(e.start - 0.3, e.end + 0.3)}>
                          Play
                        </button>
                        <button
                          type="button"
                          className="text-soft-gray hover:text-white"
                          onClick={() => {
                            setEvents((ev) => ev.filter((x) => x.id !== e.id));
                            setDirty(true);
                          }}
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                </ul>
                <textarea
                  className="w-full rounded-tile bg-surface-2 p-2 text-sm"
                  rows={3}
                  placeholder="Notes about this recording (what you did, anything odd)"
                  value={notes}
                  onChange={(e) => {
                    setNotes(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>

              <div className="space-y-2 rounded-card bg-surface-1 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="flex-1 font-heading font-semibold">True words</h2>
                  <button
                    type="button"
                    disabled={!sel}
                    className="rounded-control border border-white/20 px-3 py-1 text-sm disabled:opacity-50"
                    onClick={() => {
                      if (!sel) return;
                      const k = words.filter((x) => x.start <= sel[0]).length;
                      editWords((w) => [...w.slice(0, k), { text: "?", start: +sel[0].toFixed(3), end: +sel[1].toFixed(3) }, ...w.slice(k)]);
                      setEvents((ev) => ev.map((x) => (x.word != null && x.word >= k ? { ...x, word: x.word + 1 } : x)));
                    }}
                  >
                    Add word at selection
                  </button>
                  {(["deepgram", "speechmatics"] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="rounded-control border border-white/20 px-3 py-1 text-sm"
                      onClick={() => {
                        if (!window.confirm(`Replace the true words with ${p}'s words?`)) return;
                        editWords(() => derived.pw[p].map((w) => ({ text: w.text, start: +w.start.toFixed(3), end: +w.end.toFixed(3) })));
                      }}
                    >
                      Seed from {p}
                    </button>
                  ))}
                </div>
                <p className="text-caption text-soft-gray">
                  Fix the text of misheard words, delete words you didn't say, and add words the providers missed (select the region first). Times only need to be roughly right.
                </p>
                <ul className="max-h-96 space-y-1 overflow-auto text-sm">
                  {words.map((w, i) => (
                    <li key={i} className="flex items-center gap-2">
                      <span className="w-8 text-right text-caption text-soft-gray">{i}</span>
                      <input
                        className="w-40 rounded-tile bg-surface-2 px-2 py-0.5"
                        value={w.text}
                        onChange={(e) => editWords((ws) => ws.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                      />
                      <span className="font-mono text-caption">
                        {fmt(w.start)}–{fmt(w.end)}
                      </span>
                      <button type="button" className="text-soft-gray hover:text-white" onClick={() => play(w.start - 0.15, w.end + 0.15)}>
                        Play
                      </button>
                      <button
                        type="button"
                        disabled={!sel}
                        className="text-soft-gray hover:text-white disabled:opacity-40"
                        onClick={() => sel && editWords((ws) => ws.map((x, j) => (j === i ? { ...x, start: +sel[0].toFixed(3), end: +sel[1].toFixed(3) } : x)))}
                      >
                        Set to selection
                      </button>
                      <button
                        type="button"
                        className="text-soft-gray hover:text-white"
                        onClick={() => {
                          editWords((ws) => ws.filter((_x, j) => j !== i));
                          setEvents((ev) =>
                            ev.map((x) => (x.word == null ? x : x.word === i ? { ...x, word: null } : x.word > i ? { ...x, word: x.word - 1 } : x))
                          );
                        }}
                      >
                        Delete
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
