-- BOLO — review status for disfluency events + owner UPDATE policies
--
-- Written against the live schema as audited read-only on 2026-12-10
-- (Postgres 17.6; migrations 20260810104152 / 20260810104159 /
-- 20260810143036 already applied). Every statement is idempotent: on that
-- project it only
--   1. adds disfluency_events.review_status (+ its check constraint),
--   2. adds an owner-only UPDATE policy to each of the three tables.
-- The CREATE TABLE / index statements are no-ops there; they mirror the live
-- definitions (types, NOT NULLs, index names) so a fresh project ends up
-- identical instead of with a second, differently named copy.
--
-- Why the UPDATE policies: the live tables have SELECT / INSERT / DELETE
-- policies only. Under RLS, setEventReviewStatus()'s UPDATE matches zero rows
-- and returns no error, so confirm/dismiss silently never saves; and the
-- upsert(onConflict: "id") re-saves in persistMarkers()/saveTrainingCompletion()
-- fail with an RLS error when the row already exists.

-- ── Tables (no-ops on the live project) ─────────────────────────────────
create table if not exists public.disfluency_events (
  id            text primary key,
  user_id       uuid not null references auth.users (id) on delete cascade,
  session_id    text not null,
  token_id      text,
  word          text not null,
  first_letter  text,
  type          text not null,
  time_ms       double precision not null,
  source        text not null check (source in ('automatic', 'manual')),
  utterance     integer,
  sentence      text,
  created_at    timestamptz not null default now()
);

create table if not exists public.session_markers (
  id          text primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  session_id  text not null,
  time_ms     double precision not null,
  token_id    text,
  created_at  timestamptz not null default now()
);

create table if not exists public.training_completions (
  id                text primary key,
  user_id           uuid not null references auth.users (id) on delete cascade,
  exercise_id       text not null,
  category          text not null,
  target            text,
  exercise_name     text not null,
  session_id        text,
  mode              text,
  duration_seconds  integer not null default 0,
  status            text not null default 'done',
  completed_at      timestamptz not null default now()
);

-- Same names as the live indexes, so these are no-ops there.
create index if not exists disfluency_events_user_idx
  on public.disfluency_events (user_id, created_at desc);
create index if not exists session_markers_user_idx
  on public.session_markers (user_id, session_id);
create index if not exists training_completions_user_completed_idx
  on public.training_completions (user_id, completed_at desc);

-- ── Upsert key for persistEvents(): (session_id, token_id, source) ──────
-- Live already has UNIQUE constraint disfluency_events_session_id_token_id_source_key.
-- Only add one if NO unique index covers exactly these columns, and never
-- fail on existing duplicates: report them and skip instead.
-- (Audit: 0 duplicate groups, 0 rows with null token_id.)
do $$
declare
  dup_groups bigint;
begin
  if not exists (
    select 1
      from pg_index i
     where i.indrelid = 'public.disfluency_events'::regclass
       and i.indisunique
       and i.indnkeyatts = 3
       and (select array_agg(a.attname::text order by a.attname)
              from unnest(i.indkey) k(attnum)
              join pg_attribute a
                on a.attrelid = i.indrelid and a.attnum = k.attnum)
           = array['session_id', 'source', 'token_id']
  ) then
    select count(*) into dup_groups
      from (select 1 from public.disfluency_events
             group by session_id, token_id, source
            having count(*) > 1) d;
    if dup_groups > 0 then
      raise warning 'disfluency_events has % duplicate (session_id, token_id, source) groups; unique constraint NOT added — clean them up and re-run', dup_groups;
    else
      alter table public.disfluency_events
        add constraint disfluency_events_session_id_token_id_source_key
        unique (session_id, token_id, source);
    end if;
  end if;
end $$;

-- ── Review status ───────────────────────────────────────────────────────
-- The user's verdict: automatic events start 'suggested' and only count
-- toward onsets and coaching once 'confirmed'.
alter table public.disfluency_events
  add column if not exists review_status text not null default 'suggested';

-- Rows saved before this column existed: manual annotations were user-made.
-- (Audit: the table is empty, so this touches 0 rows on the live project.)
update public.disfluency_events
   set review_status = 'confirmed'
 where source = 'manual' and review_status = 'suggested';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.disfluency_events'::regclass
       and conname = 'disfluency_events_review_status_check'
  ) then
    alter table public.disfluency_events
      add constraint disfluency_events_review_status_check
      check (review_status in ('suggested', 'confirmed', 'dismissed'));
  end if;
end $$;

-- ── Row-level security ──────────────────────────────────────────────────
-- Already enabled on all three live tables; harmless if repeated.
alter table public.disfluency_events    enable row level security;
alter table public.session_markers      enable row level security;
alter table public.training_completions enable row level security;

-- Owner-only UPDATE, added only where no UPDATE (or ALL) policy exists yet.
-- Uses (select auth.uid()) so Postgres evaluates it once per statement
-- (Supabase advisor 0003_auth_rls_initplan). Existing SELECT / INSERT /
-- DELETE policies are left as they are.
do $$
declare
  t text;
  pol text;
begin
  foreach t in array array['disfluency_events', 'session_markers', 'training_completions'] loop
    pol := 'own ' || replace(t, '_', ' ') || ' update';
    if not exists (
      select 1 from pg_policies
       where schemaname = 'public' and tablename = t and cmd in ('UPDATE', 'ALL')
    ) then
      execute format(
        'create policy %I on public.%I for update to authenticated
           using ((select auth.uid()) = user_id)
           with check ((select auth.uid()) = user_id)',
        pol, t
      );
    end if;
  end loop;
end $$;
