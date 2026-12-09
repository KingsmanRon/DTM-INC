// DELETE /api/v1/referrals/invitations/:id — withdraw a referrer link at once.
// Referrals already submitted through it are kept.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk } from "@/lib/api/http";
import { referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ invitationId: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { invitationId } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(invitationId)) return jsonError(404, "not_found");
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("revoke_referrer_invitation", { p_invitation_id: invitationId });
    if (error) return referralRpcError(error);
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
