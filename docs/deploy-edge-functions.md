# Deploy plan — hardened provider functions + matching client

Target: live project `drvjzdxycxgvaeskcbgc`. Written 2026-12-10 on branch
`improve-review`. Updated the same day: step 1 (database) is applied and the
four debug functions are deleted. There is no deployed Bolo site yet: the
Supabase Site URL is `http://localhost:3000` and the only redirect URLs are
app-builder preview domains, so `ALLOWED_ORIGINS` is `http://localhost:5173`
for now.

**Deploy route: the Supabase MCP server's `deploy_edge_function` tool**
(`supabase-write`). On this machine the Supabase CLI is blocked by Windows
Smart App Control. If the MCP route fails, use the GitHub Action under
"Fallback" below, which runs the CLI on GitHub's runners.

Functions: `deepgram-token`, `speechmatics-token`, `gemini-live-token`,
`closer-report`. Source: `supabase/functions/<name>/index.ts` plus
`supabase/functions/_shared/`. Rollback source: `supabase/functions-deployed/`
(gitignored copy of what is live now).

## What is live now (deployed 2026-12-10 through MCP, from commit 1954434)

| function | live version | verify_jwt | previous version (rollback source) |
|---|---|---|---|
| speechmatics-token | 16 | true | 15: functions-deployed/speechmatics-token/index.ts + deno.json (import map) |
| deepgram-token | 6 | true | 5: functions-deployed/deepgram-token/index.ts |
| gemini-live-token | 10 | true | 9: functions-deployed/gemini-live-token/index.ts |
| closer-report | 11 | true | 10: functions-deployed/closer-report/index.ts |

Every function passed checks a–e and the signed-in call f (section 4):
- speechmatics-token: token minted.
- deepgram-token: grant mode, the browser WebSocket opened with negotiated subprotocol `bearer`, so `key` mode isn't needed.
- gemini-live-token: the ephemeral token opened a Live session up to `setupComplete`.
- closer-report: 200 after about 90 s; an invalid signed-in request got 400 and its grant was refunded.

The nested upload layout (`<fn>/index.ts` + `_shared/*.ts`, `entrypoint_path: <fn>/index.ts`) worked first time.
`ALLOWED_ORIGINS` is not set. The functions use the built-in default `http://localhost:5173`.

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

## 0. Prerequisites

1. The `supabase-write` MCP server is connected (it is used for every write
   below, each one after an explicit "yes").
2. Know the deployed client URL(s) for `ALLOWED_ORIGINS`. Today there are
   none, so only `http://localhost:5173`.

## 1. Database: quota table (applied 2026-12-10)

`supabase/migrations/20261210120000_provider_token_grants.sql` was applied
through MCP `apply_migration` as `provider_token_grants`. The live history
records it as version `20261210143310`, not the file's `20261210120000`.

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

## 2. Secrets (you, in the dashboard; or MCP `create_edge_function_secret` after a "yes")

Set these under Project Settings → Edge Functions → Secrets:

| name | value |
|---|---|
| `ALLOWED_ORIGINS` | `http://localhost:5173` for now. Add the deployed Bolo URL(s), comma-separated, once a site exists. |
| `PROVIDER_DAILY_LIMIT` | Leave unset. The built-in defaults are 30 per day, and 60 for gemini-live (reconnects). If set, it overrides every provider. Per-provider overrides (`PROVIDER_DAILY_LIMIT_DEEPGRAM`, `_SPEECHMATICS`, `_GEMINI_LIVE`, `_CLOSER_REPORT`) win over it. |
| `DEEPGRAM_TOKEN_MODE` | `grant` (default), or `key` for the old temp-key path |
| `DEEPGRAM_KEY_SCOPES` / `DEEPGRAM_KEY_TTL_SECONDS` | only for `key` mode. Defaults are `member` / `600`. |

If `ALLOWED_ORIGINS` is unset, the functions allow only `http://localhost:5173`,
so the deployed site would get CORS failures. `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are injected automatically.

## 3. Client release

There is no deployed client yet, so this step is the local dev server from
`improve-review` (`npm run dev`). Once a real host exists, deploy the client
before the functions and add its URL to `ALLOWED_ORIGINS`. Smoke test while
the old functions are still live:

- Signed out, open /session and press record. The page shows "Sign in to use
  live transcription". No request to `/functions/v1/` appears in the Network
  tab.
- Signed in, live transcription still works against the old functions.

## 4. Functions, one at a time

Order: `speechmatics-token` → `deepgram-token` → `gemini-live-token` →
`closer-report`. Speechmatics goes first because it is the main lane, so a
problem shows up straight away.

MCP `deploy_edge_function` uploads a list of files. The functions import
`../_shared/*.ts`, so upload them with paths relative to `supabase/functions/`
and point `entrypoint_path` at the function's own `index.ts`:

| function | files (name = path under `supabase/functions/`) |
|---|---|
| speechmatics-token | `speechmatics-token/index.ts`, `_shared/guard.ts`, `_shared/runtime.ts` |
| deepgram-token | `deepgram-token/index.ts`, `_shared/guard.ts`, `_shared/runtime.ts` |
| gemini-live-token | `gemini-live-token/index.ts`, `_shared/guard.ts`, `_shared/runtime.ts` |
| closer-report | `closer-report/index.ts`, `_shared/guard.ts`, `_shared/runtime.ts`, `_shared/closerReport.ts`, `_shared/closerCatalog.ts` |

Arguments: `name: <fn>`, `entrypoint_path: <fn>/index.ts`, `verify_jwt: true`,
no `import_map_path`. The functions use `jsr:` / `npm:` specifiers, so they
need no import map. `verify_jwt` is set per call; `supabase/config.toml` is
only read by the CLI.

What the tool schema shows (read 2026-12-10, not yet exercised): `files` is
an array of `{name, content}` that "should include the entrypoint, deno.json,
and any relative dependencies"; `entrypoint_path` and `verify_jwt` are
separate arguments. The live functions keep their uploaded files under a
`source/` root with relative paths intact (for example `source/index.ts` and
`source/deno.json` for speechmatics-token). The nested layout above worked for
all four functions on 2026-12-10. If a later deploy fails to bundle, try
`entrypoint_path: index.ts` with files `index.ts` and `../_shared/<file>.ts`.
If that fails too, use the GitHub Action under "Fallback". After every
deploy, `list_edge_functions` must show a new version with `verify_jwt: true`.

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

g) The quota row was written (read-only). A call that failed after the guard
refunds its grant, so only successful calls leave a row:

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

The rollback restores the exact pre-hardening source with `verify_jwt =
false`, through the same MCP tool:

| function | `deploy_edge_function` arguments |
|---|---|
| deepgram-token | files `index.ts` (from `functions-deployed/deepgram-token/`), `entrypoint_path: index.ts`, `verify_jwt: false` |
| speechmatics-token | files `index.ts` + `deno.json` (from `functions-deployed/speechmatics-token/`), `entrypoint_path: index.ts`, `import_map_path: deno.json`, `verify_jwt: false` |
| gemini-live-token | files `index.ts` (from `functions-deployed/gemini-live-token/`), `entrypoint_path: index.ts`, `verify_jwt: false` |
| closer-report | files `index.ts` (from `functions-deployed/closer-report/`), `entrypoint_path: index.ts`, `verify_jwt: false` |

`supabase/functions-deployed/` is gitignored, so it exists only on this
machine. Copy it somewhere safe before cleaning the checkout.

After a rollback, check that `list_edge_functions` shows `verify_jwt: false`
and a new version number. A signed-in app call should work again. The new
client keeps working against the old functions; see "Why this order".

Rolling back the client is not needed for a function rollback. If the client
itself must go back, redeploy the previous client build. It only works with
the old functions, so roll those back first.

## 6. Debug functions (done)

`gemini-auth-debug`, `gemini-connection-test`, `gemini-model-probe` and
`debug-model-check` were deleted in the dashboard. Their source is kept in
`supabase/functions-deployed/`.

## Fallback: deploy from GitHub Actions (CLI on GitHub's runners)

Use this only if the MCP route can't deploy a function. It needs a repo
secret `SUPABASE_ACCESS_TOKEN`, a personal access token from
supabase.com → Account → Access Tokens, which you add in GitHub → Settings →
Secrets and variables → Actions. It runs only by hand (`workflow_dispatch`),
for one function at a time, from the branch you pick. Save it as
`.github/workflows/deploy-edge-function.yml`:

```yaml
name: Deploy one edge function

on:
  workflow_dispatch:
    inputs:
      function:
        description: Function to deploy
        required: true
        type: choice
        options: [speechmatics-token, deepgram-token, gemini-live-token, closer-report]

permissions:
  contents: read

concurrency:
  group: deploy-edge-functions
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production   # optional: add required reviewers in GitHub → Environments
    env:
      SUPABASE_ACCESS_TOKEN: ${{ secrets.SUPABASE_ACCESS_TOKEN }}
      PROJECT_REF: drvjzdxycxgvaeskcbgc
    steps:
      - uses: actions/checkout@v4
      - uses: supabase/setup-cli@v1
        with:
          version: latest
      # config.toml sets verify_jwt = true per function; the CLI bundles ../_shared.
      - run: supabase functions deploy "${{ inputs.function }}" --project-ref "$PROJECT_REF"
      - run: supabase functions list --project-ref "$PROJECT_REF"
```

The rollback sources are gitignored, so a rollback can't run from Actions.
Roll back through MCP (section 5) or the dashboard editor.
