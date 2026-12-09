// DELETE /api/v1/appointments/closures/:id — reopen blocked days. Doctor + staff.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { clientIp, handleRouteError, jsonError, jsonOk } from "@/lib/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id } = await params;
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("remove_practice_closure", { p_closure_id: id });
    if (error) {
      if (error.code === "PT404" || error.code === "42501") return jsonError(404, "not_found");
      return jsonError(500, "closure_failed", "The days could not be reopened. Please try again.");
    }
    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "practice_closure_change",
      entityType: "practice_closure",
      entityId: id,
      metadata: { change: "reopened" },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
