// Shared, database-backed rate limit (api_rate_limits, consume_rate_limit).
// Replaces the per-instance in-memory throttle: every serverless instance
// counts against the same fixed window.
//
// Client IPs are never stored: the bucket key is an HMAC of the IP with
// RATE_LIMIT_SECRET (falls back to CRON_SECRET), so the table holds no
// personal information.
import "server-only";
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export function bucketKey(scope: string, ip: string | null, env: Record<string, string | undefined> = process.env): string {
  const secret = env.RATE_LIMIT_SECRET?.trim() || env.CRON_SECRET?.trim() || "dtm-rate-limit";
  const h = createHmac("sha256", secret).update(ip ?? "unknown").digest("hex").slice(0, 32);
  return `${scope}:${h}`;
}

// true = allowed. failClosed decides what a database error means: closed for
// endpoints that spend money (booking sends an SMS), open for read-only ones.
export async function consumeRateLimit(
  admin: SupabaseClient,
  scope: string,
  ip: string | null,
  limit: number,
  windowSeconds: number,
  failClosed: boolean
): Promise<boolean> {
  const { data, error } = await admin.rpc("consume_rate_limit", {
    p_bucket: bucketKey(scope, ip),
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) {
    console.error("[rate-limit] unavailable", { scope, code: error.code });
    return !failClosed;
  }
  return data === true;
}
