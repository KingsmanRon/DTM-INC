// POST /api/v1/referrals/invitations — reception issues a link for one
// referring practice to submit referrals and letters. The token is returned
// once (to show or send) and only its sha256 is stored. The link carries the
// token in the URL fragment, which browsers never send to a server.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonOk, parseJson } from "@/lib/api/http";
import { siteUrl } from "@/lib/booking/data";
import { IssueInvitationPayload } from "@/lib/referrals/schema";
import { newReferrerToken, referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    await requireRole(["doctor", "staff"]);
    const input = await parseJson(req, IssueInvitationPayload);
    const { token, sha256 } = newReferrerToken();
    const supabase = await getSupabaseServer();
    const { data, error } = await supabase
      .rpc("issue_referrer_invitation", {
        p_token_sha256: sha256,
        p_referrer_name: input.referrerName,
        p_referrer_practice: input.referrerPractice ?? null,
        p_referrer_type: input.referrerType,
        p_referrer_email: input.referrerEmail ?? null,
        p_referrer_phone: input.referrerPhone ?? null,
        p_max_uses: input.maxUses,
        p_valid_days: input.validDays,
      })
      .maybeSingle<{ id: string; expires_at: string }>();
    if (error || !data) return referralRpcError(error);
    return jsonOk(
      { id: data.id, expiresAt: data.expires_at, url: `${siteUrl()}/refer#${token}` },
      { status: 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return handleRouteError(err);
  }
}
