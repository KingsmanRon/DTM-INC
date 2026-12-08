// POST /api/v1/messages/campaigns/:id/approve — the doctor approves exactly the
// snapshot they were shown (hash, counts and estimate must all match), and
// only if the Zoom Connect balance is known to cover it.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { getSmsProvider, sendQueuedSoon } from "@/lib/notify/runner";
import { ApproveCampaignPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole("doctor");
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, ApproveCampaignPayload);

    const provider = getSmsProvider();
    if (!provider.configured) return jsonError(503, "sms_not_configured", "SMS is not set up: add the Zoom Connect credentials first.");
    let balance: number;
    try {
      balance = await provider.getBalance();
    } catch {
      return jsonError(503, "balance_unavailable", "Couldn't check the Zoom Connect balance. Try again in a minute.");
    }
    if (balance < input.estimatedCredits) {
      return jsonError(
        409,
        "insufficient_credits",
        `Zoom Connect has ${balance} credits; this campaign needs about ${input.estimatedCredits}. Top up first.`
      );
    }

    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("approve_sms_campaign", {
      p_campaign_id: id,
      p_snapshot_sha256: input.snapshotSha256,
      p_recipient_count: input.recipientCount,
      p_segment_total: input.segmentTotal,
      p_estimated_credits: input.estimatedCredits,
      p_scheduled_for: input.scheduledFor ?? null,
    });
    if (error) {
      if (error.code === "PT409") return jsonError(409, "campaign_changed", "The campaign changed or was already handled. Review it again.");
      if (error.code === "PT422") return allowanceError(error.message, error.details);
      if (error.code === "22023") {
        return error.message === "campaign_starts_too_late"
          ? jsonError(422, "starts_too_late", "Campaigns must start by 18:00 so they finish the same day. Schedule it for another day.")
          : jsonError(422, "invalid_schedule", "Schedule it within the next 90 days.");
      }
      if (error.code === "PT404") return jsonError(404, "not_found");
      if (error.code === "42501") return jsonError(403, "forbidden");
      console.error("[messages] approve failed", error.code);
      return jsonError(500, "approve_failed", "The campaign could not be approved. Please try again.");
    }
    if (!input.scheduledFor || Date.parse(input.scheduledFor) <= Date.now()) sendQueuedSoon();
    return jsonOk({ ok: true, balance });
  } catch (err) {
    return handleRouteError(err);
  }
}

// The database refuses a campaign that would not finish on its scheduled day
// (or within the month). Say how much room is left so the doctor can pick
// another day, shrink the list or raise the limit.
function allowanceError(message: string, details: string | null | undefined) {
  let n: { limit?: number; committed?: number; reserve?: number; campaign?: number } = {};
  try {
    n = details ? JSON.parse(details) : {};
  } catch {
    n = {};
  }
  const left = Math.max(0, Number(n.limit ?? 0) - Number(n.committed ?? 0) - Number(n.reserve ?? 0));
  const room = n.limit === undefined ? "" : ` About ${left} credits are left after messages already sent or queued and room kept for reminders and confirmations; this campaign needs about ${n.campaign}.`;
  switch (message) {
    case "campaign_over_daily_limit":
      return jsonError(422, "over_daily_limit", "This campaign is larger than the daily SMS limit, so it would take several days to send. Raise the daily limit in Settings first.");
    case "campaign_over_daily_allowance":
      return jsonError(422, "over_daily_allowance", `This campaign would not finish on the chosen day.${room} Pick another day or raise the daily limit.`);
    case "campaign_over_monthly_allowance":
      return jsonError(422, "over_monthly_allowance", `This campaign does not fit in this month's SMS limit.${room} Raise the monthly limit or wait for next month.`);
    default:
      return jsonError(422, "over_limit", "This campaign is over the per-campaign spend limit or has no recipients.");
  }
}
