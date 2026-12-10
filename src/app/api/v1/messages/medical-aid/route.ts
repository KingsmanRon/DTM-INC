import { createHmac } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth/session";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { getServerEnv } from "@/lib/env";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import { resolveCampaign } from "@/lib/notify/campaigns";
import { MEDICAL_AID_NOTICE } from "@/lib/notify/medical-aid";
import { maskPhone } from "@/lib/notify/phone";
import { getSmsProvider, sendQueuedSoon } from "@/lib/notify/runner";

const payload = z.discriminatedUnion("dryRun", [
  z.object({ dryRun: z.literal(true), patientId: z.string().uuid(), requestId: z.string().uuid() }).strict(),
  z.object({ dryRun: z.literal(false), patientId: z.string().uuid(), requestId: z.string().uuid(), confirmedSubmission: z.literal(true), previewToken: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);

export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(["staff", "doctor"]);
    const input = await parseJson(req, payload);
    const admin = getSupabaseAdmin();
    const user = await getSupabaseServer();
    const { resolution: r, settings } = await resolveCampaign(user, admin, { audience: "registered_patients", patientIds: [input.patientId], message: MEDICAL_AID_NOTICE });
    const { data: policy, error } = await user.from("messaging_settings").select("medical_aid_daily_cap").eq("id",1).single();
    const provider = getSmsProvider();
    if (error || !policy?.medical_aid_daily_cap || !settings.sms_enabled || !provider.configured)
      return jsonError(409, "unavailable", "Routine notices are unavailable. Check messaging availability and the doctor's standing approval.");
    const contact = r.eligible[0];
    const previewToken = contact ? createHmac("sha256",getServerEnv().SUPABASE_SERVICE_ROLE_KEY)
      .update(JSON.stringify(["medical-aid-v1",session.userId,input.requestId,input.patientId,contact.e164,contact.body])).digest("hex") : null;
    if (input.dryRun) return jsonOk({ considered: 1, recipients: r.eligible.length, excluded: r.excluded, segments: r.segmentTotal,
      ...(session.role === "doctor" ? { estimatedCredits: r.estimatedCredits } : {}), sample: MEDICAL_AID_NOTICE, sampleTo: contact ? maskPhone(contact.e164) : null,
      smsEnabled: true, overRecipientLimit: false, previewToken });
    if (!contact || input.previewToken !== previewToken) return jsonError(409,"changed","The recipient has changed. Check the patient again.");
    let balance;
    try { balance = await provider.getBalance(); } catch { return jsonError(503,"unavailable","Messaging is temporarily unavailable."); }
    if (!Number.isFinite(balance) || balance < r.estimatedCredits) return jsonError(409,"unavailable","Messaging is temporarily unavailable.");
    const { data, error: queueError } = await admin.rpc("queue_medical_aid_notice", {
      p_actor: session.userId, p_patient: input.patientId, p_request: input.requestId, p_e164: contact.e164, p_country: contact.country, p_balance: balance,
    }).single<{ dispatch_id: string; delivery_status: string }>();
    if (queueError?.code === "PT429") return jsonError(429,"limit","The practice sending limit has been reached.");
    if (queueError?.code === "PT409") return jsonError(409,"changed", queueError.message === "already requested today" ? "A notice was already requested for this patient today. Check Message history." : "The contact or standing approval changed. Check the patient again.");
    if (queueError || !data) return jsonError(503,"queue_unavailable","Could not confirm the notice. Check Message history.");
    if (data.delivery_status === "queued") sendQueuedSoon();
    return jsonOk({ dispatchId: data.dispatch_id, status: data.delivery_status });
  } catch (error) { return handleRouteError(error); }
}
