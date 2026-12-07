// POST /api/v1/appointments/closures — block days for online booking (theatre
// days, leave, public holidays). Doctor + staff. Existing appointments on those
// days are not touched: reception cancels them separately if needed.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { clientIp, handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { ClosurePayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const input = await parseJson(req, ClosurePayload);
    const supabase = await getSupabaseServer();
    const { data, error } = await supabase.rpc("add_practice_closure", {
      p_starts_on: input.startsOn,
      p_ends_on: input.endsOn,
      p_location_id: input.locationId,
      p_reason: input.reason,
    });
    if (error || !data) {
      if (error?.code === "22023") return jsonError(422, "invalid_request", "Choose a start and end date, at most a year apart.");
      if (error?.code === "PT404" || error?.code === "42501") return jsonError(404, "not_found");
      return jsonError(500, "closure_failed", "The days could not be blocked. Please try again.");
    }
    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "practice_closure_change",
      entityType: "practice_closure",
      entityId: data as string,
      metadata: { change: "blocked", starts_on: input.startsOn, ends_on: input.endsOn, location_id: input.locationId },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });
    return jsonOk({ ok: true, id: data });
  } catch (err) {
    return handleRouteError(err);
  }
}
