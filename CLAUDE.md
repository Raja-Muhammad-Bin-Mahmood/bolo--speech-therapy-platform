# Bolo — working notes

Speech practice app for people who stutter. React 18 + TypeScript + Vite + Tailwind 4, Supabase (auth + three tables), optional hosted ASR (Deepgram, Speechmatics) and Gemini Live via Supabase edge functions.

## Verified commands

```bash
npm ci
npm run dev          # http://localhost:5173 (predev kills a stale Vite on Linux; harmless elsewhere)
npm run build
npm run typecheck    # tsc --noEmit -p .
npm test             # unit tests in tests/*.test.ts — no network, no provider accounts
npm run test:matcher # script matcher + pager checks
npm run harness:dsp  # acoustic detector on synthetic fixtures (7 of 15 known failing, Dec 2026)
```

Debug-only UI (sensor meters, telemetry rail): open any page with `?debug=1`, turn off with `?debug=0`. Evidence tuning panel: Ctrl+Shift+D.

## Rules

- Scripts that call `drvjzdxycxgvaeskcbgc.supabase.co` or provider APIs (`bisectDeepgramAuth`, `debugDgMessages`, `e2eDeepgram*`, `testDeepgramProtocol`, `verifyDeepgramTransport`, `e2eCloserConversation`) hit the **live** project and can spend provider credit. Don't run them for routine checks.
- Never deploy to or migrate the live Supabase project from experiments; use a separate project. Schema lives in `supabase/migrations/`.
- supabase-js returns `{ error }` instead of throwing — always check it (see `reportFailure` in `src/lib/manualAnnotations.ts`).
- Detected events are **suggestions** until the user confirms them. Only confirmed stutter-like events feed onset history and exercise recommendations (`countsAsConfirmed`, `tallyReviewedEvents`). Fillers count unless dismissed.
- No score is shown when fewer than `MIN_SCORABLE_WORDS` words were transcribed.
- Keep fillers, pauses, ASR errors and suspected stuttering distinct. Practice and support framing only — no diagnosis, clinical or guaranteed-improvement claims.
