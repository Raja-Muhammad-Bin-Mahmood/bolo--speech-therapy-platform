/**
 * Closer Mode catalog pickers. The lists themselves live in
 * supabase/functions/_shared/closerCatalog.ts so the closer-report edge
 * function uses the exact same data. Helpers avoid repeating recent picks so
 * back-to-back calls always feel fresh.
 */
import {
  CUSTOMER_NAMES,
  MOODS,
  PERSONAS,
  PRODUCTS,
} from "../../supabase/functions/_shared/closerCatalog.ts";

export { CUSTOMER_NAMES, MOODS, PERSONAS, PRODUCTS };

// ─── No-frequent-repeat pickers ─────────────────────────────────────────

const recentProducts: string[] = [];
const recentNames: string[] = [];
const recentPersonas: string[] = [];
const recentMoods: string[] = [];

function pickNoRepeat<T>(arr: T[], recent: T[], windowSize: number): T {
  let pool = arr.filter((x) => !recent.includes(x));
  if (pool.length === 0) pool = arr;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  recent.push(pick);
  if (recent.length > windowSize) recent.shift();
  return pick;
}

export function pickProduct(): string {
  return pickNoRepeat(PRODUCTS, recentProducts, 5);
}

export function pickName(): string {
  return pickNoRepeat(CUSTOMER_NAMES, recentNames, 5);
}

export function pickPersona(): string {
  return pickNoRepeat(PERSONAS, recentPersonas, 4);
}

export function pickMood(): string {
  return pickNoRepeat(MOODS, recentMoods, 4);
}
