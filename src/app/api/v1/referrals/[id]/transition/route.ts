// POST /api/v1/referrals/:id/transition — move a referral through its
// lifecycle. The allowed moves, the reason a decline needs and the request an
// "awaiting information" needs are enforced by transition_referral().
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { TransitionPayload } from "@/lib/referrals/schema";
import { referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!UUID.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, TransitionPayload);
    const supabase = await getSupabaseServer();
    const { data, error } = await supabase
      .rpc("transition_referral", { p_referral_id: id, p_to: input.to, p_note: input.note ?? null })
      .maybeSingle<{ id: string; reference: string; status: string }>();
    if (error || !data) return referralRpcError(error);
    return jsonOk({ status: data.status });
  } catch (err) {
    return handleRouteError(err);
  }
}
