// POST /api/v1/public/referrals/documents/finalize — the server measures the
// referrer's upload (size, sha256, real type) and registers it quarantined.
import type { NextRequest } from "next/server";
import { clientIp, handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { IntakeFinalizePayload } from "@/lib/referrals/schema";
import { finishReferralUpload, hashReferrerToken } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const admin = getSupabaseAdmin();
    if (!(await consumeRateLimit(admin, "refer_upload", clientIp(req), 30, 3600, true))) {
      return jsonError(429, "rate_limited", "Too many uploads. Please wait or email the letter to the rooms.");
    }
    const { token, ...intent } = await parseJson(req, IntakeFinalizePayload);
    return await finishReferralUpload(admin, { tokenSha256: hashReferrerToken(token) }, intent);
  } catch (err) {
    return handleRouteError(err);
  }
}
