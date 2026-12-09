// POST /api/v1/public/referrals/documents — the referrer attaches a letter to
// the referral it has just submitted (within two hours, through the same
// link, at most 10 files). The upload lands quarantined until reception
// releases it. There is no other public upload path.
import type { NextRequest } from "next/server";
import { clientIp, handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { IntakeUploadPayload } from "@/lib/referrals/schema";
import { hashReferrerToken, startReferralUpload } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const admin = getSupabaseAdmin();
    if (!(await consumeRateLimit(admin, "refer_upload", clientIp(req), 30, 3600, true))) {
      return jsonError(429, "rate_limited", "Too many uploads. Please wait or email the letter to the rooms.");
    }
    const { token, referralId, ...file } = await parseJson(req, IntakeUploadPayload);
    return await startReferralUpload(admin, { tokenSha256: hashReferrerToken(token) }, referralId, file);
  } catch (err) {
    return handleRouteError(err);
  }
}
