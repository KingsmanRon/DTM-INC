// POST /api/v1/public/booking/manage/cancel { token } — the patient cancels.
import type { NextRequest } from "next/server";
import { handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { bookingEnabled } from "@/lib/notify/config";
import { cancelResponse } from "@/lib/booking/manage";
import { ManageTokenPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  try {
    const { token } = await parseJson(req, ManageTokenPayload);
    return await cancelResponse(req, token);
  } catch (err) {
    return handleRouteError(err);
  }
}
