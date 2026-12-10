-- BOLO — user-level practice data + review status
--
-- Safe to run on a project that already has these tables: every statement is
-- "if not exists", so it only creates what is missing.
--
-- Columns match the row mappers in src/lib/manualAnnotations.ts and
-- src/lib/exerciseHistory.ts. Row-level security limits every row to its owner.

-- ── Official disfluency events (automatic suggestions + user annotations) ──
create table if not exists public.disfluency_events (
  id            text primary key,
  user_id       uuid not null references auth.users (id) on delete cascade,
  session_id    text not null,
  token_id      text,
  word          text,
  first_letter  text,
  type          text not null,
  time_ms       integer not null default 0,
  source        text not null check (source in ('automatic', 'manual')),
  utterance     integer,
  sentence      text,
  created_at    timestamptz not null default now()
);

-- The user's verdict: automatic events start 'suggested' and only count
-- toward onsets and coaching once 'confirmed'.
alter table public.disfluency_events
  add column if not exists review_status text not null default 'suggested';

-- Rows saved before this column existed: manual annotations were user-made.
update public.disfluency_events
   set review_status = 'confirmed'
 where source = 'manual' and review_status = 'suggested';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'disfluency_events_review_status_check'
  ) then
    alter table public.disfluency_events
      add constraint disfluency_events_review_status_check
      check (review_status in ('suggested', 'confirmed', 'dismissed'));
  end if;
end $$;

-- persistEvents() upserts on (session_id, token_id, source).
create unique index if not exists disfluency_events_session_token_source_key
  on public.disfluency_events (session_id, token_id, source);
create index if not exists disfluency_events_user_idx
  on public.disfluency_events (user_id, created_at desc);

-- ── Session markers (SPACE / MARKER button) ───────────────────────────────
create table if not exists public.session_markers (
  id          text primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  session_id  text not null,
  time_ms     integer not null default 0,
  token_id    text,
  created_at  timestamptz not null default now()
);
create index if not exists session_markers_user_session_idx
  on public.session_markers (user_id, session_id);

-- ── Completed training exercises ─────────────────────────────────────────
create table if not exists public.training_completions (
  id                text primary key,
  user_id           uuid not null references auth.users (id) on delete cascade,
  exercise_id       text not null,
  category          text,
  target            text,
  exercise_name     text,
  session_id        text,
  mode              text,
  duration_seconds  integer not null default 0,
  status            text not null default 'done',
  completed_at      timestamptz not null default now()
);
create index if not exists training_completions_user_idx
  on public.training_completions (user_id, completed_at desc);

-- ── Row-level security: each user sees and writes only their own rows ────
alter table public.disfluency_events    enable row level security;
alter table public.session_markers      enable row level security;
alter table public.training_completions enable row level security;

do $$
declare t text;
begin
  foreach t in array array['disfluency_events', 'session_markers', 'training_completions'] loop
    if not exists (
      select 1 from pg_policies
       where schemaname = 'public' and tablename = t and policyname = t || '_owner_all'
    ) then
      execute format(
        'create policy %I on public.%I for all to authenticated
           using (auth.uid() = user_id) with check (auth.uid() = user_id)',
        t || '_owner_all', t
      );
    end if;
  end loop;
end $$;
