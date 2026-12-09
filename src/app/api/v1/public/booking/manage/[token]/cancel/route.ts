// POST /api/v1/public/booking/manage/:token/cancel — kept for manage links
// sent before tokens moved to the URL fragment. New pages use
// /api/v1/public/booking/manage/cancel with the token in the body.
import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/api/http";
import { bookingEnabled } from "@/lib/notify/config";
import { cancelResponse } from "@/lib/booking/manage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  const { token } = await params;
  return cancelResponse(req, token);
}
