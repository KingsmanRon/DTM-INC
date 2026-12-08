// POST /api/v1/referrals — reception records a referral that was phoned,
// emailed or handed in. create_referral() checks the caller's role, writes the
// referral, its first history event and the audit event in one transaction.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonOk, parseJson } from "@/lib/api/http";
import { CreateReferralPayload } from "@/lib/referrals/schema";
import { referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    await requireRole(["doctor", "staff"]);
    const input = await parseJson(req, CreateReferralPayload);
    const supabase = await getSupabaseServer();
    const { data, error } = await supabase
      .rpc("create_referral", { p_source: input.source, p_fields: input.fields })
      .maybeSingle<{ id: string; reference: string }>();
    if (error || !data) return referralRpcError(error);
    return jsonOk({ id: data.id, reference: data.reference }, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
