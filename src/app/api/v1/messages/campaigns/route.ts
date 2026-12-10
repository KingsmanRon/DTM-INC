// POST /api/v1/messages/campaigns — bulk SMS as a campaign. Doctor + staff.
//
// dryRun: true  -> who would receive it, who would not and why, the cost in
//                  credits, one sample message. Nothing is stored.
// dryRun: false -> store the resolved recipients as a draft snapshot. Nothing
//                  is sent until the doctor approves exactly this snapshot
//                  (POST /campaigns/:id/approve).
//
// Pasted numbers are doctor-only (enforced again by the database). Message
// text is never logged; audit entries carry counts only.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { resolveCampaign } from "@/lib/notify/campaigns";
import { fillTemplate } from "@/lib/notify/sms-text";
import { maskPhone } from "@/lib/notify/phone";
import { CampaignPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const input = await parseJson(req, CampaignPayload);
    if (input.audience === "selected_numbers" && session.role !== "doctor") {
      return jsonError(403, "forbidden", "Only the doctor can message pasted numbers.");
    }
    const user = await getSupabaseServer();
    const admin = getSupabaseAdmin();

    let resolved;
    try {
      resolved = await resolveCampaign(user, admin, input);
    } catch (err) {
      const m = (err as Error).message;
      if (m === "too_many_pasted_numbers") return jsonError(422, "too_many_numbers", "Paste at most 50 numbers.");
      if (m === "closure_not_found") return jsonError(404, "not_found", "That closure no longer exists.");
      throw err;
    }
    const { resolution: r, settings } = resolved;
    const summary = {
      considered: r.considered,
      recipients: r.eligible.length,
      excluded: r.excluded,
      segments: r.segmentTotal,
      ...(session.role === "doctor" ? { estimatedCredits: r.estimatedCredits,
        overCreditLimit: r.estimatedCredits > Math.min(settings.max_campaign_credits, settings.daily_credit_limit) } : {}),
      sample: r.eligible[0]?.body ?? fillTemplate(input.message, {}),
      sampleTo: r.eligible[0] ? maskPhone(r.eligible[0].e164) : null,
      overRecipientLimit: r.eligible.length > settings.max_campaign_recipients,
      smsEnabled: settings.sms_enabled,
    };
    if (input.dryRun) return jsonOk(summary);

    if (r.eligible.length === 0) return jsonError(422, "no_recipients", "Nobody in this list can receive the SMS.");
    if (summary.overRecipientLimit) {
      return jsonError(422, "too_many_recipients", `Campaigns are limited to ${settings.max_campaign_recipients} people.`);
    }

    const { data, error } = await admin
      .rpc("create_sms_campaign", {
        p_actor: session.userId,
        p_kind: input.audience === "appointments_in_closure" ? "closure_announcement" : "broadcast",
        p_audience: input.audience,
        p_audience_params: resolved.params,
        p_closure_id: input.audience === "appointments_in_closure" ? input.closureId : null,
        p_message_template: input.message,
        p_recipients: r.eligible,
        p_exclusions: r.excluded,
      })
      .maybeSingle();
    if (error || !data) {
      if (error?.code === "42501") return jsonError(403, "forbidden");
      if (error?.code === "PT422" || error?.code === "22023") return jsonError(422, "invalid_campaign", "This campaign cannot be created as it is.");
      console.error("[messages] create_sms_campaign failed", error?.code);
      return jsonError(500, "campaign_failed", "The campaign could not be saved. Please try again.");
    }
    const c = data as {
      id: string;
      reference: string;
      recipient_count: number;
      segment_total: number;
      estimated_credits: number;
      snapshot_sha256: string;
    };
    return jsonOk({
      ...summary,
      campaign: {
        id: c.id,
        reference: c.reference,
        recipientCount: c.recipient_count,
        segmentTotal: c.segment_total,
        ...(session.role === "doctor" ? { estimatedCredits: Number(c.estimated_credits) } : {}),
        ...(session.role === "doctor" ? { snapshotSha256: c.snapshot_sha256 } : {}),
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
