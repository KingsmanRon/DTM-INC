// POST /api/v1/referrals/:id/link — a person confirms which patient file the
// referral belongs to ({ patientId }), or marks it as waiting for the patient
// to be onboarded ({ awaitingOnboarding: true }). DTM suggests candidates but
// never links on its own.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { LinkPayload } from "@/lib/referrals/schema";
import { referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!UUID.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, LinkPayload);
    const supabase = await getSupabaseServer();
    const { error } =
      "patientId" in input
        ? await supabase.rpc("link_referral_patient", { p_referral_id: id, p_patient_id: input.patientId })
        : await supabase.rpc("mark_referral_awaiting_onboarding", { p_referral_id: id });
    if (error) return referralRpcError(error);
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
