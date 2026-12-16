# Plan: speaker profile, report page, personalised practice

Status: **plan only, nothing built** (2026-12-16). For review before any migration or code.
Mockup: `docs/plans/speaker-report-mockup-desktop.png`, `…-phone.png` (source `speaker-report-mockup.html`, sample data).

## 1. What we have today

| Data | Where | Problem for a profile |
|---|---|---|
| Detected and manual events (`disfluency_events`: word, type, time, source, `review_status`) | Supabase, RLS per user | No sound, position, mode, lane or confidence. `session_id` points at nothing: there is no sessions table. |
| Markers (`session_markers`) | Supabase | Fine as is. |
| Exercises done (`training_completions`) | Supabase | Fine as is. |
| Sessions (clarity, date) | `localStorage` `bolo_sessions`, last 100 | Lost on a new device. No mode, words, pace or counts. |
| Review answers | `disfluency_events.review_status` | On 2026-12-16 none reached the database (no PATCH in the logs). Phase 1 must fix that first, or the profile has nothing confirmed to count. |

## 2. Data model (one new migration, written for a **separate test project** first)

### `practice_sessions`: one row per finished session
```
id              text primary key          -- the app's existing session id
user_id         uuid not null references auth.users on delete cascade
mode            text not null check (mode in ('free','script','closer','exercise'))
scenario        text                      -- script id, or Closer scenario/service id + call type
started_at      timestamptz not null
duration_sec    integer not null
words           integer not null          -- transcribed words (score shown only if >= MIN_SCORABLE_WORDS)
speaking_sec    real                      -- time with speech, for pace
words_per_min   real
counts          jsonb not null default '{}'  -- per type: {suggested, confirmed, dismissed}
clarity         integer                   -- the score shown, or null when too few words
app_version     text
created_at      timestamptz not null default now()
```

### `disfluency_events`: add columns, keep every existing row
```
sound           text      -- first sound of the word: 'p', 'b', 'st', 'th' (a small grapheme→onset table, not phonetics)
word_index      integer   -- position in the utterance (0 = first word)
position        text check (position in ('first','early','middle','end'))  -- bucketed, so the report needs no maths
lane            text      -- token / tag / dsp / verbatim / manual (which lane suggested it)
duration_ms     integer
reviewed_at     timestamptz
```
`type`, `word`, `review_status` (suggested/confirmed/dismissed) and `source` already exist. Add a foreign key `session_id → practice_sessions(id) on delete cascade` once old rows are backfilled or orphaned rows are moved under a placeholder session.

### Trends: a view, not a table
`speaker_weekly` (`security_invoker = true`, so RLS applies): per user, ISO week and mode, it gives sessions, words, confirmed events by type and confirmed per 100 words. The report reads this view plus the top sounds and words (a second view, `speaker_sounds`, holding confirmed events only). There is no stored aggregate to drift out of date. If the data outgrows views, a nightly materialised table can replace them later.

### What counts
These are the same rules as today (`countsAsConfirmed`, `tallyReviewedEvents`):
- Only **confirmed** stutter-like events feed sounds, situations, trends and recommendations.
- Fillers count unless dismissed, and they are shown separately, never mixed into "stammers".
- Pauses and ASR errors are never counted.
- A session below `MIN_SCORABLE_WORDS` is stored, but it is left out of rates.
- A section is shown only once it has enough to say: at least 3 sessions, and at least 10 confirmed events for sounds.

## 3. RLS: users only see their own

Every table gets RLS, enabled with four owner-only policies (select/insert/update/delete), all `(select auth.uid()) = user_id`. This is the same pattern as `20261210_review_status.sql`.
- The views are `security_invoker`, so they inherit those policies.
- There is no service-role path from the browser. Edge functions never read the profile.
- Test: a second test user must get 0 rows from each table and view (a SQL check in the migration's test script).

## 4. "Delete all my data"
- Add an RPC `delete_my_data()` (`security invoker`). It deletes from `disfluency_events`, `session_markers`, `training_completions` and `practice_sessions` where `user_id = auth.uid()`, and returns per-table counts.
- Also clear local storage: `bolo_sessions`, streak, consent, debug recordings index.
- In the UI, the confirm sheet says what will go and that it can't be undone. The user types "delete" to confirm. Afterwards the app shows what was removed.
- Deleting the **account** itself needs the service role. It would be a separate edge function, `delete-account`, and is out of scope for this plan. It can be a later step, with a deploy yes.
- "Download my data": a JSON export of the same tables, client-side.

## 5. Report page: "Your speaking picture" (`/report`)

There is one question per block, in this reading order (see the mockup):
1. **Trend.** One sentence ("Smoother than a month ago") plus one line chart of confirmed stammers per 100 words, by week. With fewer than 3 weeks of data it says "Keep practising: your picture starts after 3 sessions".
2. **Sounds that catch most.** Up to four big sound tiles, each with a count and three of the person's own words. This is the one bold element on the page.
3. **Where it shows up.** Reading aloud, free talk and calls, each with a rate and the number of sessions behind it. "Hardest" and "Easiest" are words, not colour.
4. **What kind.** Repeated sounds, blocks and stretched sounds, as a single strip with plain-language labels and examples.
5. **What got better.** At most 3 comparisons, each against the person's own past (first vs last N sessions, the same script read again, call length). Nothing is compared with other people.
6. **One next step.** A single primary button that starts the suggested practice.
7. **Footer.** "Practice notes, not a diagnosis.", plus Download my data and Delete all my data.

Design: the existing tokens and glass rules apply (`GlassPanel` for the cards, with reading content on quiet `surface-1` tiles), and no new colours. The mockup uses only palette values. In the HIG check (`hig_checker.py`), contrast and 44 pt targets on the mockup's key pairs scored 100/100. VoiceOver: every chart has a text equivalent (`aria-label` with the numbers).

Wording: practice and confidence only. "Stammers you confirmed", "smoother", "steadier", "practice". Never "severity", "therapy", "treatment", "improvement guaranteed" or a diagnosis.

## 6. Personalised practice from the profile
- **Sound scripts:** fill a short script template (`src/data` scripts) with the person's top 2 sounds, using their own words first and then a word list per sound. These are generated client-side, so nothing is sent anywhere.
- **Situation match:** if calls are the hardest situation, suggest a Closer call of the type with the highest rate. Use "You're the customer" (booking, bank) when nervousness about everyday calls shows. Otherwise suggest "You sell".
- **Kind match:** mostly blocks leads to easy-onset and pausing exercises already in the exercise library. Mostly repetitions leads to slow-start and light-contact exercises. This uses the existing exercise recommendations, now fed by confirmed events from all sessions instead of only the last one.
- **Next step rule:** choose the single suggestion with the most confirmed events behind it. If there are too few, show a general practice session.

## 7. Phases (each a small commit, nothing live without a yes)
1. **Fix review answers reaching the database.** Reproduce while signed in. The new error logging will show the cause on the next recording.
2. **Migration on a separate test project** (tables, columns, views, RLS, the RPC), plus a SQL test for cross-user isolation.
3. **The app writes `practice_sessions`** at Stop and fills `sound`, `position` and `lane` on events. Old local sessions are uploaded once, with consent.
4. **Report page** on the views, behind `?report=1` until the user has reviewed it.
5. **Personalised practice** (sound scripts, situation match).
6. **Delete-all and export UI**, with an E2E test using the mock-db stand-in.
7. **Applying it to the live project** needs the user's explicit yes, after review.

## 8. Decisions for the user
- Keep events from unconfirmed sessions forever, or drop suggestions older than 90 days that were never answered?
- Should "Delete all my data" also delete the account, which needs a new edge function and a deploy?
- Upload old local sessions (clarity history) into the profile, or start fresh?
