/**
 * BOLO — Manual Markers, Official Disfluency Events & User Onset-Letter Data
 *
 * ADDITIVE feature (manual marker + post-session annotation). Nothing here
 * changes detection, transcription, DSP, Deepgram or the live transcript.
 *
 *   • SessionMarker — a timestamped placeholder ("come back to this point
 *     and annotate what happened"). A marker is NOT a disfluency.
 *   • OfficialDisfluencyEvent — the ONE official event model with two
 *     sources of the SAME model:
 *         source "automatic"  → auto-detected live (persisted at session end)
 *         source "manual"     → user-confirmed post-session annotation
 *     Once confirmed, both count equally as official disfluencies.
 *
 * Persistence is USER-LEVEL and durable (never only React state):
 *   • Supabase account (existing auth) → Postgres tables `disfluency_events`
 *     + `session_markers` (RLS: auth.uid() = user_id).
 *   • Local/demo account (existing app fallback) → localStorage keyed by the
 *     user's stable local id.
 *
 * Onset-letter data: every stutter-like official event stores the COMPLETE
 * word AND its first letter (session → word "session" + onsetLetter "s").
 * Filler events store the COMPLETE filler word (never reduced to a first
 * letter). getUserOnsetLetterHistory() aggregates the user's stutter-like
 * onset letters (s, s, r → counts) while every individual event record stays
 * available via loadUserEvents() — nothing is reduced to unique letters yet.
 */
import { db } from "./supabase";
import { firstLetterOfWord } from "./transcriptTokens";

// ─── Types ──────────────────────────────────────────────────────────────

export interface UserAccount {
  id: string;
  isLocal: boolean;
}

/** A timestamped placeholder dropped during a live session (SPACE or the
 *  MARKER button) — "come back to this point and annotate what happened".
 *  It is NOT itself a disfluency. */
export interface SessionMarker {
  /** Stable marker ID. */
  id: string;
  /** Session this marker belongs to. */
  sessionId: string;
  /** Session-relative milliseconds (shared BOLO session clock). */
  timeMs: number;
  /** Transcript position — the nearest token id, when available. */
  tokenId?: string | null;
  /** Wall-clock creation time. */
  createdAt: string;
}

/** The ONE official disfluency event model — automatic and manual are two
 *  sources of the SAME model. */
export interface OfficialDisfluencyEvent {
  /** Stable annotation/event ID. */
  id: string;
  sessionId: string;
  /** The selected transcript token(s) this event references. */
  tokenId: string;
  /** COMPLETE word (fillers keep the full word, never just a first letter). */
  word: string;
  /** First letter of the normalized word (a–z) — the onset-letter payload
   *  for stutter-like events. `null` for words with no letters. */
  firstLetter: string | null;
  /** Disfluency type: stammer | block | filler | stutter | repetition | … */
  type: string;
  /** Session-relative milliseconds (shared BOLO session clock). */
  timeMs: number;
  /** "automatic" (detected live) | "manual" (user-confirmed). */
  source: "automatic" | "manual";
  /** The user's verdict. Automatic events start as "suggested" and only
   *  count toward onsets / coaching once the user confirms them. Manual
   *  events are user-created, so they start "confirmed". Older saved events
   *  have no status: read them through `reviewStatusOf()`. */
  reviewStatus?: ReviewStatus;
  utterance?: number | null;
  sentence?: string | null;
  createdAt: string;
}

// ─── Review status ──────────────────────────────────────────────────────

export type ReviewStatus = "suggested" | "confirmed" | "dismissed";

/** Effective status, including events saved before review status existed:
 *  automatic → "suggested", manual → "confirmed". */
export function reviewStatusOf(e: Pick<OfficialDisfluencyEvent, "reviewStatus" | "source">): ReviewStatus {
  if (e.reviewStatus) return e.reviewStatus;
  return e.source === "manual" ? "confirmed" : "suggested";
}

/** Counts toward long-term onset history and coaching (stutter-like). */
export function countsAsConfirmed(e: Pick<OfficialDisfluencyEvent, "reviewStatus" | "source">): boolean {
  return reviewStatusOf(e) === "confirmed";
}

/** Result of a persistence call — failures are reported, never swallowed. */
export interface PersistResult {
  ok: boolean;
  error?: string;
}

// ─── IDs ────────────────────────────────────────────────────────────────

export function makeMarkerId(): string {
  return `mark_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function makeEventId(): string {
  return `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function sortMarkers(markers: SessionMarker[]): SessionMarker[] {
  return [...markers].sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));
}

export function sortEvents(
  events: OfficialDisfluencyEvent[]
): OfficialDisfluencyEvent[] {
  return [...events].sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));
}

// ─── Build a manual event from a transcript token ───────────────────────

export function manualEventFromToken(
  t: {
    id: string;
    word: string;
    firstLetter?: string | null;
    startTimeMs: number;
  },
  sessionId: string,
  type: string,
  utterance?: number | null,
  sentence?: string | null
): OfficialDisfluencyEvent {
  return {
    id: makeEventId(),
    sessionId,
    tokenId: t.id,
    word: t.word,
    firstLetter: t.firstLetter !== undefined ? t.firstLetter : firstLetterOfWord(t.word),
    type,
    timeMs: t.startTimeMs,
    source: "manual",
    reviewStatus: "confirmed",
    utterance: utterance ?? null,
    sentence: sentence ?? null,
    createdAt: new Date().toISOString(),
  };
}

// ─── Local (demo) store ─────────────────────────────────────────────────

const EVENT_TABLE = "disfluency_events";
const MARKER_TABLE = "session_markers";

interface LocalStore {
  markers: SessionMarker[];
  events: OfficialDisfluencyEvent[];
}

function localKey(userId: string): string {
  return `bolo_manual_data_${userId}`;
}

function loadLocal(userId: string): LocalStore {
  try {
    const raw = localStorage.getItem(localKey(userId));
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      markers: Array.isArray(parsed.markers) ? parsed.markers : [],
      events: Array.isArray(parsed.events) ? parsed.events : [],
    };
  } catch {
    return { markers: [], events: [] };
  }
}

function saveLocal(userId: string, store: LocalStore): PersistResult {
  try {
    localStorage.setItem(localKey(userId), JSON.stringify(store));
    return { ok: true };
  } catch (err) {
    // Never breaks the session, but the caller is told (e.g. storage full).
    return reportFailure("save to this browser", err);
  }
}

// ─── Row mappers (Supabase) ─────────────────────────────────────────────

function toEventRow(e: OfficialDisfluencyEvent, userId: string) {
  return {
    id: e.id,
    user_id: userId,
    session_id: e.sessionId,
    token_id: e.tokenId,
    word: e.word,
    first_letter: e.firstLetter,
    type: e.type,
    time_ms: e.timeMs,
    source: e.source,
    review_status: reviewStatusOf(e),
    utterance: e.utterance ?? null,
    sentence: e.sentence ?? null,
    created_at: e.createdAt,
  };
}

function fromEventRow(r: any): OfficialDisfluencyEvent {
  return {
    id: r.id,
    sessionId: r.session_id,
    tokenId: r.token_id,
    word: r.word,
    firstLetter: r.first_letter,
    type: r.type,
    timeMs: r.time_ms,
    source: r.source,
    reviewStatus: r.review_status ?? undefined,
    utterance: r.utterance,
    sentence: r.sentence,
    createdAt: r.created_at,
  };
}

function toMarkerRow(m: SessionMarker, userId: string) {
  return {
    id: m.id,
    user_id: userId,
    session_id: m.sessionId,
    time_ms: m.timeMs,
    token_id: m.tokenId ?? null,
    created_at: m.createdAt,
  };
}

function fromMarkerRow(r: any): SessionMarker {
  return {
    id: r.id,
    sessionId: r.session_id,
    timeMs: r.time_ms,
    tokenId: r.token_id,
    createdAt: r.created_at,
  };
}

// ─── Supabase helpers ───────────────────────────────────────────────────

/** supabase-js returns `{ error }` instead of throwing, so a try/catch alone
 *  never sees a failed write. Every call goes through this to report it. */
function describeError(err: unknown): string {
  if (!err) return "unknown error";
  if (typeof err === "string") return err;
  const e = err as { message?: string; code?: string };
  return [e.code, e.message].filter(Boolean).join(": ") || "unknown error";
}

/** True when the database predates the `review_status` column (migration
 *  supabase/migrations/20261210_review_status.sql not applied yet). */
function isMissingReviewColumn(err: unknown): boolean {
  return /review_status/i.test(describeError(err));
}

/** Shown when a write returned no error but changed no row: under RLS a
 *  missing UPDATE policy (or a missing row) looks exactly like success. */
export const NOT_SAVED_MESSAGE =
  "the database didn't save this review; it may need the review_status migration or an UPDATE policy";

function reportFailure(what: string, err: unknown): PersistResult {
  const error = describeError(err);
  console.warn(`[BOLO·persist] ${what} failed — ${error}`);
  return { ok: false, error };
}

// ─── Public persistence API ─────────────────────────────────────────────

/** Persist markers to the user's account (Supabase when logged in, local
 *  store for demo accounts). Idempotent by marker id. */
export async function persistMarkers(
  user: UserAccount,
  markers: SessionMarker[]
): Promise<PersistResult> {
  if (markers.length === 0) return { ok: true };
  if (!user.isLocal) {
    try {
      const { data, error } = await db()
        .from(MARKER_TABLE)
        .upsert(markers.map((m) => toMarkerRow(m, user.id)), { onConflict: "id" })
        .select("id");
      if (error) return reportFailure("save markers", error);
      // A plain upsert returns every row it wrote; fewer means some were
      // silently dropped (RLS), so say so instead of reporting success.
      const saved = data?.length ?? 0;
      if (saved < markers.length) {
        return reportFailure(
          "save markers",
          `the database saved ${saved} of ${markers.length} markers; it may need an UPDATE policy on ${MARKER_TABLE}`
        );
      }
      return { ok: true };
    } catch (err) {
      return reportFailure("save markers", err);
    }
  }
  const store = loadLocal(user.id);
  const byId = new Map(store.markers.map((m) => [m.id, m]));
  for (const m of markers) byId.set(m.id, m);
  return saveLocal(user.id, { ...store, markers: sortMarkers([...byId.values()]) });
}

/** Markers for one session (the session's own markers, chronological). */
export async function loadSessionMarkers(
  user: UserAccount,
  sessionId: string
): Promise<SessionMarker[]> {
  if (!user.isLocal) {
    try {
      const { data, error } = await db()
        .from(MARKER_TABLE)
        .select("*")
        .eq("user_id", user.id)
        .eq("session_id", sessionId);
      if (error) reportFailure("load markers", error);
      return sortMarkers((data ?? []).map(fromMarkerRow));
    } catch (err) {
      reportFailure("load markers", err);
      return [];
    }
  }
  return sortMarkers(loadLocal(user.id).markers.filter((m) => m.sessionId === sessionId));
}

const eventKey = (e: OfficialDisfluencyEvent) => `${e.sessionId}|${e.tokenId}|${e.source}`;

/** Persist official disfluency events (automatic AND manual). Idempotent:
 *  unique per (session_id, token_id, source) — saving a session twice or
 *  re-confirming an annotation never duplicates a row, and never overwrites
 *  a review decision the user already made. */
export async function persistEvents(
  user: UserAccount,
  events: OfficialDisfluencyEvent[]
): Promise<PersistResult> {
  if (events.length === 0) return { ok: true };
  if (!user.isLocal) {
    try {
      const rows = events.map((e) => toEventRow(e, user.id));
      const opts = { onConflict: "session_id,token_id,source", ignoreDuplicates: true };
      // ignoreDuplicates = ON CONFLICT DO NOTHING: returning 0 rows is normal
      // here (the events are already saved), so no 0-row check on this path.
      let { error } = await db().from(EVENT_TABLE).upsert(rows, opts);
      if (error && isMissingReviewColumn(error)) {
        // Older schema: keep saving the events, just without the status.
        console.warn("[BOLO·persist] review_status column missing — apply supabase/migrations/20261210_review_status.sql");
        const legacy = rows.map(({ review_status: _omit, ...rest }) => rest);
        ({ error } = await db().from(EVENT_TABLE).upsert(legacy, opts));
      }
      if (error) return reportFailure("save events", error);
      return { ok: true };
    } catch (err) {
      return reportFailure("save events", err);
    }
  }
  const store = loadLocal(user.id);
  const byKey = new Map(store.events.map((e) => [eventKey(e), e]));
  for (const e of events) {
    // Same rule as ignoreDuplicates on Supabase: an existing record (and the
    // user's verdict on it) wins over a re-save of the same event.
    if (!byKey.has(eventKey(e))) byKey.set(eventKey(e), e);
  }
  return saveLocal(user.id, { ...store, events: sortEvents([...byKey.values()]) });
}

/** Record the user's verdict on one event: confirm it, dismiss it, or put it
 *  back to "suggested". Returns the updated event on success. */
export async function setEventReviewStatus(
  user: UserAccount,
  event: OfficialDisfluencyEvent,
  status: ReviewStatus
): Promise<PersistResult & { event?: OfficialDisfluencyEvent }> {
  const updated: OfficialDisfluencyEvent = { ...event, reviewStatus: status };
  if (!user.isLocal) {
    try {
      const { data, error } = await db()
        .from(EVENT_TABLE)
        .update({ review_status: status })
        .eq("user_id", user.id)
        .eq("session_id", event.sessionId)
        .eq("token_id", event.tokenId)
        .eq("source", event.source)
        .select("id");
      if (error) {
        if (isMissingReviewColumn(error)) {
          return reportFailure(
            "save review",
            "the database needs the review_status column (supabase/migrations/20261210_review_status.sql)"
          );
        }
        return reportFailure("save review", error);
      }
      // Under RLS an UPDATE with no matching policy (or no matching row)
      // returns no error and changes nothing. Treat 0 rows as a failure.
      if (!data || data.length === 0) return reportFailure("save review", NOT_SAVED_MESSAGE);
      return { ok: true, event: updated };
    } catch (err) {
      return reportFailure("save review", err);
    }
  }
  const store = loadLocal(user.id);
  let found = false;
  const events = store.events.map((e) => {
    if (eventKey(e) !== eventKey(event)) return e;
    found = true;
    return updated;
  });
  if (!found) events.push(updated);
  const res = saveLocal(user.id, { ...store, events: sortEvents(events) });
  return res.ok ? { ok: true, event: updated } : res;
}

/** All official events for one session (automatic + manual). */
export async function loadSessionEvents(
  user: UserAccount,
  sessionId: string
): Promise<OfficialDisfluencyEvent[]> {
  if (!user.isLocal) {
    try {
      const { data, error } = await db()
        .from(EVENT_TABLE)
        .select("*")
        .eq("user_id", user.id)
        .eq("session_id", sessionId);
      if (error) reportFailure("load session events", error);
      return sortEvents((data ?? []).map(fromEventRow));
    } catch (err) {
      reportFailure("load session events", err);
      return [];
    }
  }
  return sortEvents(loadLocal(user.id).events.filter((e) => e.sessionId === sessionId));
}

/** The user's FULL official event history (every individual event record —
 *  the source of the onset-letter aggregate below). */
export async function loadUserEvents(
  user: UserAccount
): Promise<OfficialDisfluencyEvent[]> {
  if (!user.isLocal) {
    try {
      const { data, error } = await db()
        .from(EVENT_TABLE)
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(2000);
      if (error) reportFailure("load events", error);
      return sortEvents((data ?? []).map(fromEventRow));
    } catch (err) {
      reportFailure("load events", err);
      return [];
    }
  }
  return sortEvents(loadLocal(user.id).events);
}

/** Pure aggregate: per-letter counts of CONFIRMED stutter-like events.
 *  Fillers keep their full word and are excluded; suggested (unreviewed)
 *  and dismissed events never enter the long-term history. */
export function aggregateConfirmedOnsets(
  events: OfficialDisfluencyEvent[]
): { letter: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (e.type === "filler") continue;
    if (!e.firstLetter) continue;
    if (!countsAsConfirmed(e)) continue;
    counts.set(e.firstLetter, (counts.get(e.firstLetter) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([letter, count]) => ({ letter, count }))
    .sort((a, b) => b.count - a.count || a.letter.localeCompare(b.letter));
}

/** USER-LEVEL ONSET-LETTER HISTORY — confirmed stutter-like events only.
 *  The individual event records remain available via loadUserEvents(). */
export async function getOnsetLetterHistory(
  user: UserAccount
): Promise<{ letter: string; count: number }[]> {
  return aggregateConfirmedOnsets(await loadUserEvents(user));
}
