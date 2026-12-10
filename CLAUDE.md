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

- Never push to GitHub; the user pushes.
- Never add Co-Authored-By or any Claude attribution to commits or PRs.
- Scripts that call `drvjzdxycxgvaeskcbgc.supabase.co` or provider APIs (`bisectDeepgramAuth`, `debugDgMessages`, `e2eDeepgram*`, `testDeepgramProtocol`, `verifyDeepgramTransport`, `e2eCloserConversation`) hit the **live** project and can spend provider credit. Don't run them for routine checks.
- Never deploy to or migrate the live Supabase project from experiments; use a separate project. Schema lives in `supabase/migrations/`.
- supabase-js returns `{ error }` instead of throwing — always check it (see `reportFailure` in `src/lib/manualAnnotations.ts`).
- Detected events are **suggestions** until the user confirms them. Only confirmed stutter-like events feed onset history and exercise recommendations (`countsAsConfirmed`, `tallyReviewedEvents`). Fillers count unless dismissed.
- No score is shown when fewer than `MIN_SCORABLE_WORDS` words were transcribed.
- Keep fillers, pauses, ASR errors and suspected stuttering distinct. Practice and support framing only — no diagnosis, clinical or guaranteed-improvement claims.

## Design rules

The foundation lives in `src/index.css` (tokens) and `src/components/ui/` (primitives). So far it is used only by the Navbar and the Dashboard mode cards. Restyle other pages one at a time, with before/after snapshots.

- **Colours are fixed.** The palette in `@theme` (`--color-*`) and the existing alpha values are the whole set. Don't add or change a colour value. Check with `node scripts/designSnapshots.mjs <label>` before and after a change, then run `node scripts/designSnapshots.mjs --diff <before> <after>`. It must report "none". The script needs `npm run dev` running, uses the installed Chrome and downloads nothing. Output goes to `design-snapshots/`, which is gitignored.
- **Tokens, not literals:**
  - Type: `text-micro` (10px), `text-caption` (11px), then Tailwind `xs`/`sm`/….
  - Radii: `rounded-control` (pill), `rounded-tile` (0.75rem), `rounded-card` (1rem), `rounded-panel` (1.5rem).
  - Shadows: `shadow-float`, `shadow-menu`, `shadow-glow-sm`/`shadow-glow`/`shadow-glow-lg`.
  - Easing: `ease-liquid`, `ease-exit`.
  - Durations: `--motion-press`/`-fast`/`-base`/`-enter`/`-page`.
  - Spacing rhythm: `--space-control`/`-item`/`-card`/`-section`, on Tailwind's 0.25rem grid.
- **Glass is for chrome and controls** (nav, menus, cards you pick). Use `GlassPanel` / `glassClasses(material, shape, floating)` with the `subtle` | `regular` | `strong` materials. Reading content (transcripts, scripts, coaching advice) sits on quiet, high-contrast surfaces inside the glass, never on busy translucency.
- **Every glass surface has a solid fallback,** applied automatically by the `.glass*` classes in these cases:
  - `prefers-reduced-transparency`, or Bolo's own toggle (`html[data-transparency=reduce]`);
  - `prefers-contrast: more`;
  - browsers without `backdrop-filter`.
  
  Don't hand-roll `backdrop-blur` on new elements; use the classes.
- **Motion respects the user.** CSS uses `prefers-reduced-motion` and `html[data-motion=reduce]`. framer-motion follows the same setting through `<MotionConfig>` in `App.tsx`. The toggles live in Navbar → Display options (`src/lib/displayPrefs.ts`).
- **One primary action per view** (`Button variant="primary"`). Secondary actions use `glass`, tertiary ones use `ghost`. Button sizes are complete: don't pass padding or text-size overrides in `className`. Two Tailwind utilities for the same property have no guaranteed order. For the same reason, hide a `Button` responsively with `max-sm:hidden` / `max-md:hidden`, not `hidden sm:inline-flex`.
- **`.glass*` classes are unlayered CSS,** so they beat Tailwind utilities for `background`, `border-color` and `backdrop-filter`. Don't fight them with `bg-*` / `border-*` utilities on the same element.
- **State is never colour alone.** Pair it with text or an icon, e.g. `Pill tone="selected"` with a check and "Selected", or "current page". Toggles are `role="switch"` with a visible On/Off.
- **Keyboard:** every interactive element shows the shared `focusRing`. Sheets (`MenuSheet`) focus their first item, close on Escape (returning focus to the trigger) and close on an outside press. Phone touch targets are at least 36px; menu rows are 48px.
