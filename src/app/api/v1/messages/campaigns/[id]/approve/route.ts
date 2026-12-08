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
      if (error.code === "PT422") {
        return error.message === "campaign_over_daily_limit"
          ? jsonError(422, "over_daily_limit", "This campaign is larger than the daily SMS limit, so it would take several days to send. Raise the daily limit in Settings first.")
          : jsonError(422, "over_limit", "This campaign is over the per-campaign spend limit or has no recipients.");
      }
      if (error.code === "22023") return jsonError(422, "invalid_schedule", "Schedule it within the next 90 days.");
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
