-- BOLO — per-user daily quota for hosted provider tokens
--
-- Every successful auth check in a token edge function (deepgram-token,
-- speechmatics-token, gemini-live-token, closer-report) claims one grant
-- through public.claim_provider_grant() before calling the provider.
--
-- Access model: RLS on, NO client policies, and no table or function
-- privileges for anon/authenticated. Only the edge functions (service role)
-- read or write this table.

create table if not exists public.provider_token_grants (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  provider    text not null
              check (provider in ('deepgram', 'speechmatics', 'gemini-live', 'closer-report')),
  created_at  timestamptz not null default now()
);

create index if not exists provider_token_grants_user_provider_created_idx
  on public.provider_token_grants (user_id, provider, created_at desc);

alter table public.provider_token_grants enable row level security;

revoke all on table public.provider_token_grants from anon, authenticated;

-- Atomically: count today's grants (UTC day) for this user + provider and,
-- if under the limit, record a new one. A per-(user, provider) advisory lock
-- stops two parallel requests from both taking the last grant.
create or replace function public.claim_provider_grant(
  p_user_id uuid,
  p_provider text,
  p_daily_limit integer
)
returns table (allowed boolean, used integer)
language plpgsql
set search_path = ''
as $$
declare
  v_used integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_provider, 0));

  select count(*)::integer into v_used
    from public.provider_token_grants g
   where g.user_id = p_user_id
     and g.provider = p_provider
     and g.created_at >= (date_trunc('day', now() at time zone 'utc') at time zone 'utc');

  if v_used >= p_daily_limit then
    return query select false, v_used;
    return;
  end if;

  insert into public.provider_token_grants (user_id, provider)
  values (p_user_id, p_provider);

  return query select true, v_used + 1;
end;
$$;

revoke all on function public.claim_provider_grant(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.claim_provider_grant(uuid, text, integer) to service_role;
