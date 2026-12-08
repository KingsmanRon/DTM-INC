// POST /api/v1/referrals/:id/documents — reception starts an upload of a
// referral letter or result. Returns a one-time signed upload URL token for
// one object under referrals/<id>/; the document exists only after finalize.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { UploadIntentPayload } from "@/lib/referrals/schema";
import { startReferralUpload } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!UUID.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, UploadIntentPayload);
    return await startReferralUpload(getSupabaseAdmin(), { userId: session.userId }, id, input);
  } catch (err) {
    return handleRouteError(err);
  }
}
