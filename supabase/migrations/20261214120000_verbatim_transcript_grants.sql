-- BOLO — allow the verbatim-transcript edge function in the daily quota.
--
-- verbatim-transcript (the after-Stop verbatim pass) claims one grant per
-- call through public.claim_provider_grant(), like the token functions.
-- Only the provider check changes; the table, RLS and function stay as they
-- are.

alter table public.provider_token_grants
  drop constraint if exists provider_token_grants_provider_check;

alter table public.provider_token_grants
  add constraint provider_token_grants_provider_check
  check (provider in ('deepgram', 'speechmatics', 'gemini-live', 'closer-report', 'verbatim-transcript'));
