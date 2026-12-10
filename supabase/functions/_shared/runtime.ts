/**
 * Deno-only wiring for guard.ts: env + supabase-js (service role).
 * Not imported by the client or the unit tests.
 */
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  guardRequest,
  parseAllowedOrigins,
  parseDailyLimit,
  type GuardDeps,
  type GuardEnv,
  type GuardResult,
  type Provider,
} from "./guard.ts";

let deps: GuardDeps | null = null;

function makeDeps(): GuardDeps {
  // Both are provided automatically to every Supabase edge function.
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing");
  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return {
    async getUser(token) {
      const { data, error } = await admin.auth.getUser(token);
      if (error || !data?.user) return null;
      return { id: data.user.id, is_anonymous: data.user.is_anonymous ?? false };
    },
    async claimGrant(userId, provider, dailyLimit) {
      const { data, error } = await admin.rpc("claim_provider_grant", {
        p_user_id: userId,
        p_provider: provider,
        p_daily_limit: dailyLimit,
      });
      if (error) throw new Error(`${error.code ?? ""} ${error.message}`.trim());
      const row = Array.isArray(data) ? data[0] : data;
      return { allowed: row?.allowed === true, used: Number(row?.used ?? 0) };
    },
    async refundGrant(userId, provider) {
      // claim_provider_grant() doesn't return the row id, and only the count
      // matters, so refund the newest grant from today for this user +
      // provider. Service role: RLS has no client policies on this table.
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const { data, error } = await admin
        .from("provider_token_grants")
        .select("id")
        .eq("user_id", userId)
        .eq("provider", provider)
        .gte("created_at", dayStart.toISOString())
        .order("created_at", { ascending: false })
        .limit(1);
      if (error) throw new Error(`${error.code ?? ""} ${error.message}`.trim());
      const id = data?.[0]?.id;
      if (!id) return;
      const del = await admin.from("provider_token_grants").delete().eq("id", id);
      if (del.error) throw new Error(`${del.error.code ?? ""} ${del.error.message}`.trim());
    },
    log: (m) => console.warn(m),
  };
}

/** Env per provider: PROVIDER_DAILY_LIMIT_<PROVIDER> overrides
 *  PROVIDER_DAILY_LIMIT (default 30). */
export function guardEnv(provider: Provider): GuardEnv {
  const key = `PROVIDER_DAILY_LIMIT_${provider.toUpperCase().replace(/-/g, "_")}`;
  return {
    allowedOrigins: parseAllowedOrigins(Deno.env.get("ALLOWED_ORIGINS")),
    dailyLimit: parseDailyLimit(Deno.env.get(key) ?? Deno.env.get("PROVIDER_DAILY_LIMIT")),
  };
}

export function guard(req: Request, provider: Provider): Promise<GuardResult> {
  deps ??= makeDeps();
  return guardRequest(req, provider, guardEnv(provider), deps);
}
