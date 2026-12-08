// POST /api/v1/messages/review/:id { resolution } — the doctor decides about a
// message whose delivery could not be established (dead letter): send it
// again, or record it as failed. Doctor only (enforced by the database too).
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { sendQueuedSoon } from "@/lib/notify/runner";
import { ResolveDispatchPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole("doctor");
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError(404, "not_found");
    const { resolution } = await parseJson(req, ResolveDispatchPayload);
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("resolve_sms_dispatch", { p_dispatch_id: id, p_resolution: resolution });
    if (error) {
      if (error.code === "PT404" || error.code === "42501") return jsonError(404, "not_found");
      if (error.code === "PT409") return jsonError(409, "not_in_review", "This message is no longer waiting for review.");
      return jsonError(500, "resolve_failed", "Could not update the message. Please try again.");
    }
    if (resolution === "requeue") sendQueuedSoon();
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
