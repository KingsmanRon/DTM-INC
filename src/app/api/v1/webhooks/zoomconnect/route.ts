// POST /api/v1/webhooks/zoomconnect — delivery reports from Zoom Connect.
//
// Authenticated by the HMAC-SHA1 checksum (ZOOMCONNECT_WEBHOOK_SECRET) and,
// when configured, a custom header (ZOOMCONNECT_WEBHOOK_TOKEN). The nonce is
// the event key, so a re-delivered report is a no-op; statuses only move
// forward, so out-of-order reports are harmless. Nothing is logged except
// outcome codes.
import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { verifyDeliveryReport } from "@/lib/notify/zoomconnect-webhook";
import { normalizeZoomConnectStatus } from "@/lib/notify/zoomconnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function readParams(req: NextRequest): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  req.nextUrl.searchParams.forEach((v, k) => (out[k] = v));
  const type = req.headers.get("content-type") ?? "";
  const text = await req.text();
  if (text.length > 10_000) return {};
  if (type.includes("application/json")) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(text) as Record<string, unknown>)) out[k] = String(v);
    } catch {
      return {};
    }
  } else if (text) {
    new URLSearchParams(text).forEach((v, k) => (out[k] = v));
  }
  return out;
}

export async function POST(req: NextRequest) {
  const params = await readParams(req);
  const verified = verifyDeliveryReport(params, {
    secret: process.env.ZOOMCONNECT_WEBHOOK_SECRET?.trim(),
    headerToken: process.env.ZOOMCONNECT_WEBHOOK_TOKEN?.trim(),
    authorization: req.headers.get("authorization"),
  });
  if (!verified.ok) {
    console.warn("[zoomconnect-webhook] rejected", { reason: verified.reason });
    return jsonError(verified.reason === "not_configured" ? 404 : 401, "rejected");
  }
  const { data, error } = await getSupabaseAdmin().rpc("apply_sms_status", {
    p_provider_message_id: verified.report.messageId,
    p_provider_status: normalizeZoomConnectStatus(verified.report.status),
    p_credits: null,
    p_source: "webhook",
    p_event_key: `zoomconnect:${verified.report.nonce}`,
  });
  if (error) {
    console.error("[zoomconnect-webhook] apply failed", { code: error.code });
    // 5xx so Zoom Connect retries; the nonce makes the retry idempotent.
    return jsonError(503, "unavailable");
  }
  return jsonOk({ ok: true, result: data });
}
