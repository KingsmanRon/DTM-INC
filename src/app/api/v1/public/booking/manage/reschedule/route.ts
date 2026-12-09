// POST /api/v1/public/booking/manage/reschedule { token, startsAt } — the
// patient moves their appointment (at most twice, not inside the last two
// hours, within the public booking horizon; enforced by the database).
import type { NextRequest } from "next/server";
import { handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { bookingEnabled } from "@/lib/notify/config";
import { rescheduleResponse } from "@/lib/booking/manage";
import { ManageReschedulePayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  try {
    const { token, startsAt } = await parseJson(req, ManageReschedulePayload);
    return await rescheduleResponse(req, token, startsAt);
  } catch (err) {
    return handleRouteError(err);
  }
}
