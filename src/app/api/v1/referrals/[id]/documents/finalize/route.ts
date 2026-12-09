// POST /api/v1/referrals/:id/documents/finalize — the server downloads the
// uploaded object, checks its real type and size, hashes it and registers it.
// Reception uploads are released at once; referrer uploads stay quarantined.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { FinalizeUploadPayload } from "@/lib/referrals/schema";
import { finishReferralUpload } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id } = await params;
    const input = await parseJson(req, FinalizeUploadPayload);
    if (!input.storageKey.startsWith(`referrals/${id}/`)) return jsonError(404, "not_found");
    return await finishReferralUpload(getSupabaseAdmin(), { userId: session.userId }, input);
  } catch (err) {
    return handleRouteError(err);
  }
}
