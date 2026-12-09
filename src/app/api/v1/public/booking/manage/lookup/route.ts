// POST /api/v1/public/booking/manage/lookup { token } — the appointment behind
// a manage link (first name only). Token in the body, never the URL.
import type { NextRequest } from "next/server";
import { handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { bookingEnabled } from "@/lib/notify/config";
import { lookupResponse } from "@/lib/booking/manage";
import { ManageTokenPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  try {
    const { token } = await parseJson(req, ManageTokenPayload);
    return await lookupResponse(req, token);
  } catch (err) {
    return handleRouteError(err);
  }
}
