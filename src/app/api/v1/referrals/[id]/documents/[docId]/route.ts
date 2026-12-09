// GET  /api/v1/referrals/:id/documents/:docId — a 5-minute signed URL. The
//      database checks the caller, refuses rejected files and records the
//      view (open_referral_document); the bucket stays private.
// POST /api/v1/referrals/:id/documents/:docId — release or reject a
//      quarantined referrer upload ({ decision }).
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { ReviewDocumentPayload } from "@/lib/referrals/schema";
import { REFERRAL_BUCKET, referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string; docId: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id, docId } = await params;
    if (!UUID.test(id) || !UUID.test(docId)) return jsonError(404, "not_found");
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .rpc("open_referral_document", { p_actor_user_id: session.userId, p_document_id: docId })
      .maybeSingle<{ storage_key: string; mime_type: string; original_filename: string; status: string }>();
    if (error || !data) return referralRpcError(error);
    if (!data.storage_key.startsWith(`referrals/${id}/`)) return jsonError(404, "not_found");
    // A file nobody has looked at yet downloads rather than opening in the
    // browser: its stored Content-Type came from the uploader.
    const { data: signed, error: sErr } = await admin.storage
      .from(REFERRAL_BUCKET)
      .createSignedUrl(data.storage_key, 300, data.status === "quarantined" ? { download: data.original_filename } : undefined);
    if (sErr || !signed) return jsonError(500, "sign_failed");
    return jsonOk(
      { url: signed.signedUrl, filename: data.original_filename, mime_type: data.mime_type, status: data.status },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; docId: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { docId } = await params;
    if (!UUID.test(docId)) return jsonError(404, "not_found");
    const input = await parseJson(req, ReviewDocumentPayload);
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("review_referral_document", { p_document_id: docId, p_decision: input.decision });
    if (error) return referralRpcError(error);
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
