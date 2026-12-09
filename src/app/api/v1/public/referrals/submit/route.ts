// POST /api/v1/public/referrals/submit — a referring practice submits a
// referral through its invitation link. The referrer's identity comes from
// the invitation, not the form. Each submission uses one of the link's uses
// under a row lock (submit_referral_via_invitation). Rate limited, failing
// closed: this endpoint writes clinical data.
import type { NextRequest } from "next/server";
import { clientIp, handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { IntakeSubmitPayload } from "@/lib/referrals/schema";
import { hashReferrerToken, referralRpcError } from "@/lib/referrals/server";
import { intakeJson } from "@/lib/referrals/intake";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const admin = getSupabaseAdmin();
    if (!(await consumeRateLimit(admin, "refer_submit", clientIp(req), 10, 3600, true))) {
      return jsonError(429, "rate_limited", "Too many referrals from this connection. Please wait or call the rooms.");
    }
    const input = await parseJson(req, IntakeSubmitPayload);
    const { data, error } = await admin
      .rpc("submit_referral_via_invitation", { p_token_sha256: hashReferrerToken(input.token), p_fields: input.fields })
      .maybeSingle<{ id: string; reference: string }>();
    if (error || !data) return referralRpcError(error, "submit_failed");
    return intakeJson({ referralId: data.id, reference: data.reference }, 201);
  } catch (err) {
    return handleRouteError(err);
  }
}
