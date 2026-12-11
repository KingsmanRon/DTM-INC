import { createHash, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/api/http";
import { getSmsProvider } from "@/lib/notify/runner";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const key = process.env.COMMUNICATIONS_MONITOR_SECRET;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!key || !timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${key}`))) {
    return jsonError(401, "unauthorised");
  }
  try {
    const { data, error } = await getSupabaseAdmin().rpc("communication_worker_health").single();
    if (error || !data) return jsonError(503, "health_unavailable");
    const row = data as { last_success: string | null; consecutive_failures: number; oldest_overdue_at: string | null;
      manual_review: number; provider_auth: boolean; credit_halt: boolean; low_credit_threshold: number };
    let authFailed = row.provider_auth;
    let lowCredits = row.credit_halt;
    let balanceUnavailable = false;
    // Balance of the Zoom Connect user whose credentials send the SMS (the
    // same email/token as /sms/send-bulk), not the parent account's.
    let balance: number | null = null;
    try {
      balance = await getSmsProvider().getBalance();
      lowCredits ||= balance < Number(row.low_credit_threshold);
    } catch (err) {
      balanceUnavailable = true;
      authFailed ||= err instanceof Error && ["http_401", "http_403"].includes(err.message);
    }
    const seconds = (t: string) => Date.parse(t) / 1000;
    const metrics = {
      last_success_timestamp_seconds: row.last_success ? seconds(row.last_success) : 0,
      oldest_overdue_seconds: row.oldest_overdue_at ? Math.max(0, Date.now()/1000 - seconds(row.oldest_overdue_at)) : 0,
      consecutive_failures: row.consecutive_failures, manual_review: row.manual_review,
      provider_auth_failure: Number(authFailed), low_credits: Number(lowCredits), balance_unavailable: Number(balanceUnavailable),
      // Absent (not 0) when the balance cannot be read: balance_unavailable says why.
      ...(balance === null ? {} : { sms_credit_balance: balance }),
    };
    return new Response(Object.entries(metrics).map(([k,v]) => `dtm_communications_${k} ${v}\n`).join(""),
      { headers: { "Content-Type": "text/plain; version=0.0.4", "Cache-Control": "no-store" } });
  } catch {
    return jsonError(503, "health_unavailable");
  }
}
