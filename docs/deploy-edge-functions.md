# Deploy plan — hardened provider functions + matching client

Target: live project `drvjzdxycxgvaeskcbgc`. Written 2026-12-10 on branch
`improve-review`. Nothing in this plan has been run yet.

Functions: `deepgram-token`, `speechmatics-token`, `gemini-live-token`,
`closer-report`. Source: `supabase/functions/<name>/index.ts` plus
`supabase/functions/_shared/`. Rollback source: `supabase/functions-deployed/`
(gitignored copy of what is live now).

## What is live now (read-only, 2026-12-10)

| function | live version | verify_jwt | rollback source |
|---|---|---|---|
| deepgram-token | 5 | false | functions-deployed/deepgram-token/index.ts |
| speechmatics-token | 15 | false | functions-deployed/speechmatics-token/index.ts + deno.json (import map) |
| gemini-live-token | 9 | false | functions-deployed/gemini-live-token/index.ts |
| closer-report | 10 | false | functions-deployed/closer-report/index.ts |

## Why this order

The hardened functions reject the current live client: it calls them with no
user token when nobody is signed in, and closer-report expects
`{system, user, schema}`. The new client works against both old and new
functions:

- It sends the user's access token whenever someone is signed in. The old
  functions ignore it.
- Deepgram: the old function's response has no `scheme`, so the client falls
  back to the `"token"` subprotocol, which is the old behaviour.
- closer-report: the old function answers the new payload with 400. During
  that gap the client shows the instant-stats report and the reason.
- Guests stop getting hosted transcription as soon as the client ships. That
  is the intended end state.

So: **database → secrets → client → functions one at a time**. Each function
can be rolled back on its own.

## 0. Prerequisites (you)

1. Install the Supabase CLI and log in: `supabase login`. Then, from the repo
   root: `supabase link --project-ref drvjzdxycxgvaeskcbgc`.
2. Know the deployed client URL(s). They go into `ALLOWED_ORIGINS`.

## 1. Database: quota table

Apply `supabase/migrations/20261210120000_provider_token_grants.sql`, as
migration name `provider_token_grants`. The MCP `apply_migration` call was
blocked by the permission classifier, so use one of these:

```bash
# A) Supabase MCP (supabase-write → apply_migration, name provider_token_grants), or
# B) Dashboard → SQL editor: paste the file and run it (it runs as one statement batch), or
# C) CLI: supabase db push   # only if the local migration history matches the live one
```

Verify (read-only):

```sql
select relname, relrowsecurity from pg_class where oid = 'public.provider_token_grants'::regclass;  -- t
select count(*) from pg_policies where tablename = 'provider_token_grants';                          -- 0
select grantee, privilege_type from information_schema.role_table_grants
 where table_name = 'provider_token_grants' and grantee in ('anon','authenticated');                -- no rows
select has_function_privilege('authenticated', 'public.claim_provider_grant(uuid,text,integer)', 'execute'); -- f
select has_function_privilege('service_role',  'public.claim_provider_grant(uuid,text,integer)', 'execute'); -- t
```

Then run the security advisor. Expect only the INFO lint "RLS enabled, no
policy" for this table, which is intended.

## 2. Secrets (you, in the dashboard or CLI)

Set these under Project Settings → Edge Functions → Secrets:

| name | value |
|---|---|
| `ALLOWED_ORIGINS` | `http://localhost:5173,<deployed Bolo URL(s)>` |
| `PROVIDER_DAILY_LIMIT` | Leave unset. The built-in defaults are 30 per day, and 60 for gemini-live (reconnects). If set, it overrides every provider. Per-provider overrides (`PROVIDER_DAILY_LIMIT_DEEPGRAM`, `_SPEECHMATICS`, `_GEMINI_LIVE`, `_CLOSER_REPORT`) win over it. |
| `DEEPGRAM_TOKEN_MODE` | `grant` (default), or `key` for the old temp-key path |
| `DEEPGRAM_KEY_SCOPES` / `DEEPGRAM_KEY_TTL_SECONDS` | only for `key` mode. Defaults are `member` / `600`. |

If `ALLOWED_ORIGINS` is unset, the functions allow only `http://localhost:5173`,
so the deployed site would get CORS failures. `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are injected automatically.

## 3. Client release

Deploy the client from `improve-review` with your usual host, after merging.
Smoke test while the old functions are still live:

- Signed out, open /session and press record. The page shows "Sign in to use
  live transcription". No request to `/functions/v1/` appears in the Network
  tab.
- Signed in, live transcription still works against the old functions.

## 4. Functions, one at a time

Order: `speechmatics-token` → `deepgram-token` → `gemini-live-token` →
`closer-report`. Speechmatics goes first because it is the main lane, so a
problem shows up straight away.

```bash
supabase functions deploy speechmatics-token --project-ref drvjzdxycxgvaeskcbgc
# config.toml sets verify_jwt = true for each function; the CLI applies it and bundles ../_shared.
```

### Verify each function before moving on

Set `FN` to the function name and `ANON` to the public anon key from
`src/lib/supabase.ts`. The anon key is public, not a secret.

```bash
URL=https://drvjzdxycxgvaeskcbgc.supabase.co/functions/v1/$FN

# a) anon key → 401 from the function, class auth-required. No provider call.
curl -s -i -X POST "$URL" -H "Authorization: Bearer $ANON" -H "Origin: http://localhost:5173" -H "Content-Type: application/json" -d '{}'

# b) no Authorization at all → 401 (from the gateway, because verify_jwt = true)
curl -s -i -X POST "$URL" -H "Origin: http://localhost:5173"

# c) disallowed origin preflight → 403, no Access-Control-Allow-Origin header
curl -s -i -X OPTIONS "$URL" -H "Origin: https://evil.example" -H "Access-Control-Request-Method: POST"

# d) allowed origin preflight → 204 with Access-Control-Allow-Origin: http://localhost:5173
#    (confirms the gateway passes OPTIONS through with verify_jwt = true)
curl -s -i -X OPTIONS "$URL" -H "Origin: http://localhost:5173" -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: authorization, content-type"

# e) GET → 405
curl -s -i -X GET "$URL" -H "Authorization: Bearer $ANON" -H "Origin: http://localhost:5173"
```

f) **One signed-in call from the running app.** This is a real provider call,
so do it only after an explicit "yes".

| function | how to run the call | what success looks like |
|---|---|---|
| speechmatics-token | Free Practice: start recording | "Transcription connected" |
| deepgram-token | Free Practice: start recording | Console: `[DG·WS] connection OPENED`, plus the negotiated subprotocol |
| gemini-live-token | Closer: start a call | The customer answers |
| closer-report | Closer: end that call | The AI report loads with no amber banner |

g) The quota row was written (read-only):

```sql
select provider, count(*) from public.provider_token_grants
 where created_at > now() - interval '10 minutes' group by provider;
```

### Deepgram grant vs key mode

Deepgram's docs say an `/v1/auth/grant` JWT carries `usage:write`, works for
`/listen` WebSockets, and only has to be valid at connect time. Its TTL
defaults to 30 s; we use 60 s. The docs don't say how a browser passes that
JWT on a WebSocket. The client sends subprotocols `["bearer", <jwt>]`. An
earlier session noted a 401 with a JWT sent as the subprotocol. If step f
fails for deepgram-token:

1. Set the secret `DEEPGRAM_TOKEN_MODE=key`. This is the previous
   member-scoped, 600 s temp key. No redeploy is needed; it takes effect on
   the next cold start, or redeploy to force it.
2. Optionally try narrowing key mode afterwards with
   `DEEPGRAM_KEY_SCOPES=usage:write` and `DEEPGRAM_KEY_TTL_SECONDS=60`. Each
   try is one provider call. An earlier session recorded `usage:write` as
   failing for streaming.

## 5. Rollback (per function)

The rollback restores the exact live source with `verify_jwt = false`:

```bash
# from a scratch folder, not the repo
mkdir -p rollback/supabase/functions && cd rollback
cp -r ../bolo--speech-therapy-platform/supabase/functions-deployed/$FN supabase/functions/$FN
supabase functions deploy $FN --project-ref drvjzdxycxgvaeskcbgc --no-verify-jwt
```

`speechmatics-token` needs its `deno.json` copied too; the `cp -r` above
already includes it. Alternatively, use MCP `deploy_edge_function` with
`verify_jwt: false` and the same files.

After a rollback, check that `list_edge_functions` shows `verify_jwt: false`
and a new version number. A signed-in app call should work again. The new
client keeps working against the old functions; see "Why this order".

Rolling back the client is not needed for a function rollback. If the client
itself must go back, redeploy the previous client build. It only works with
the old functions, so roll those back first.

## 6. Debug functions (separate from this release)

Delete `gemini-auth-debug`, `gemini-connection-test`, `gemini-model-probe` and
`debug-model-check`. Nothing in `src/` calls them, and their source is saved
in `supabase/functions-deployed/`.

```bash
supabase functions delete gemini-auth-debug --project-ref drvjzdxycxgvaeskcbgc
supabase functions delete gemini-connection-test --project-ref drvjzdxycxgvaeskcbgc
supabase functions delete gemini-model-probe --project-ref drvjzdxycxgvaeskcbgc
supabase functions delete debug-model-check --project-ref drvjzdxycxgvaeskcbgc
```

You can also delete them in the dashboard: Edge Functions → function →
Delete. Verify afterwards with `list_edge_functions`.
