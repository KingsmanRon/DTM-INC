// POST /api/v1/public/booking/manage/:token/cancel — the patient cancels from
// the link in their confirmation. The token is the only credential; only its
// sha256 is stored.
import type { NextRequest } from "next/server";
import { clientIp, jsonError, jsonOk } from "@/lib/api/http";
import { writeAudit } from "@/lib/audit/log";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { bookingEnabled } from "@/lib/notify/config";
import { hashManageToken, isManageTokenShape } from "@/lib/booking/data";
import { allowRequest } from "@/lib/booking/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  if (!allowRequest(`cancel:${clientIp(req) ?? "unknown"}`, 20, 10 * 60_000)) {
    return jsonError(429, "rate_limited", "Too many requests. Please wait a few minutes.");
  }
  const { token } = await params;
  if (!isManageTokenShape(token)) return jsonError(404, "not_found", "We couldn't find that appointment.");

  const { data, error } = await getSupabaseAdmin()
    .rpc("cancel_appointment_by_token", { p_token_sha256: hashManageToken(token) })
    .maybeSingle();
  if (error || !data) {
    if (error?.code === "PT409") {
      return jsonError(409, "not_cancellable", "This appointment is already cancelled or has already started.");
    }
    if (error?.code === "PT404" || !error) return jsonError(404, "not_found", "We couldn't find that appointment.");
    console.error("[booking] cancel_appointment_by_token failed", error.code);
    return jsonError(500, "cancel_failed", "We couldn't cancel right now. Please call the rooms.");
  }

  const row = data as { id: string; reference: string; starts_at: string };
  await writeAudit({
    actorUserId: null,
    actorRole: null,
    action: "appointment_cancelled",
    entityType: "appointment",
    entityId: row.id,
    metadata: { reference: row.reference, via: "patient", starts_at: row.starts_at },
    ipAddress: clientIp(req),
    userAgent: req.headers.get("user-agent"),
  });
  return jsonOk({ ok: true, reference: row.reference });
}
