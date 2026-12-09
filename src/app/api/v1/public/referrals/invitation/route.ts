// POST /api/v1/public/referrals/invitation — the referrer page checks its
// link. Token in the body (never the URL); answers only who the link was
// issued to and whether it can still be used. Rate limited per client IP.
import type { NextRequest } from "next/server";
import { clientIp, handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { IntakeTokenPayload } from "@/lib/referrals/schema";
import { hashReferrerToken } from "@/lib/referrals/server";
import { intakeJson } from "@/lib/referrals/intake";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const admin = getSupabaseAdmin();
    if (!(await consumeRateLimit(admin, "refer_read", clientIp(req), 30, 600, false))) {
      return jsonError(429, "rate_limited", "Too many attempts. Please wait a few minutes.");
    }
    const { token } = await parseJson(req, IntakeTokenPayload);
    const { data, error } = await admin
      .rpc("read_referrer_invitation", { p_token_sha256: hashReferrerToken(token) })
      .maybeSingle<{ referrer_name: string; referrer_practice: string | null; expires_at: string; uses_left: number; usable: boolean }>();
    if (error) return jsonError(503, "unavailable");
    if (!data || !data.usable) {
      return jsonError(404, "invitation_unusable", "This referral link has expired, been used or been withdrawn. Please ask the rooms for a new one.");
    }
    return intakeJson({
      referrerName: data.referrer_name,
      referrerPractice: data.referrer_practice,
      expiresAt: data.expires_at,
      usesLeft: data.uses_left,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
