// POST /api/v1/messages/campaigns/:id/cancel — stops every message not yet
// handed to Zoom Connect. Doctor + staff.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk } from "@/lib/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError(404, "not_found");
    const supabase = await getSupabaseServer();
    const { data, error } = await supabase.rpc("cancel_sms_campaign", { p_campaign_id: id });
    if (error) {
      if (error.code === "PT409") return jsonError(409, "already_finished", "This campaign has already finished or been cancelled.");
      if (error.code === "PT404" || error.code === "42501") return jsonError(404, "not_found");
      return jsonError(500, "cancel_failed", "The campaign could not be cancelled. Please try again.");
    }
    return jsonOk({ ok: true, cancelled: Number(data ?? 0) });
  } catch (err) {
    return handleRouteError(err);
  }
}
