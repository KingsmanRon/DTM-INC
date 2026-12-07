// POST /api/v1/messages/sms — bulk SMS through Zoom Connect. Doctor + staff.
//
// dryRun: true  -> resolve the audience and return the count and a preview.
// dryRun: false -> send, refusing if the count differs from the one the person
//                  confirmed (the audience changed in between), then log the
//                  send in sms_broadcasts and the audit chain (counts only).
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { clientIp, handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { smsConfig } from "@/lib/notify/config";
import { sendSms } from "@/lib/notify/zoomconnect";
import { fillTemplate, smsLength } from "@/lib/notify/sms-text";
import { MAX_BULK_RECIPIENTS, resolveRecipients } from "@/lib/notify/recipients";
import { SmsBroadcastPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const input = await parseJson(req, SmsBroadcastPayload);
    const supabase = await getSupabaseServer();

    const list = await resolveRecipients(
      supabase,
      input.audience === "appointments_on_date"
        ? { audience: input.audience, date: input.date! }
        : input.audience === "custom_numbers"
          ? { audience: input.audience, numbers: input.numbers ?? "" }
          : { audience: input.audience }
    );
    const messages = list.recipients.map((r) => ({
      recipientNumber: r.number,
      message: fillTemplate(input.message, r.values),
    }));
    const parts = messages.reduce((sum, m) => sum + smsLength(m.message).parts, 0);
    const config = smsConfig();

    if (input.dryRun) {
      return jsonOk({
        recipients: messages.length,
        invalid: list.invalid,
        duplicates: list.duplicates,
        parts,
        sample: messages[0]?.message ?? fillTemplate(input.message, {}),
        configured: config.enabled,
        tooMany: messages.length > MAX_BULK_RECIPIENTS,
      });
    }

    if (!config.enabled) {
      return jsonError(503, "sms_not_configured", "SMS is not set up yet: add the Zoom Connect email and token.");
    }
    if (messages.length === 0) return jsonError(422, "no_recipients", "Nobody to send to.");
    if (messages.length > MAX_BULK_RECIPIENTS) {
      return jsonError(422, "too_many_recipients", `Send to at most ${MAX_BULK_RECIPIENTS} people at a time.`);
    }
    if (input.expectedRecipients !== messages.length) {
      return jsonError(
        409,
        "audience_changed",
        `The list now has ${messages.length} people, not ${input.expectedRecipients ?? 0}. Check the preview and send again.`
      );
    }

    const result = await sendSms(messages, config);
    const { data: broadcastId } = await supabase.rpc("record_sms_broadcast", {
      p_audience: input.audience,
      p_audience_date: input.audience === "appointments_on_date" ? input.date : null,
      p_message_template: input.message,
      p_recipient_count: messages.length,
      p_accepted_count: result.accepted,
      p_failed_count: result.failed,
    });

    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "sms_broadcast_sent",
      entityType: "sms_broadcast",
      entityId: (broadcastId as string | null) ?? null,
      metadata: {
        audience: input.audience,
        audience_date: input.audience === "appointments_on_date" ? input.date : null,
        recipients: messages.length,
        accepted: result.accepted,
        failed: result.failed,
        parts,
      },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });

    return jsonOk({ ok: result.accepted > 0, status: result.status, accepted: result.accepted, failed: result.failed });
  } catch (err) {
    return handleRouteError(err);
  }
}
