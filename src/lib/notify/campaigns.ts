// Campaign resolution shared by preview and create: the same code decides who
// is in the preview the doctor approves and who is in the stored snapshot.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildRecipients, loadAudience, loadOptOuts, type Audience, type Resolution } from "@/lib/notify/recipients";

export type CampaignInput = {
  audience: "appointments_on_date" | "appointments_in_closure" | "active_patients" | "selected_numbers" | "registered_patients" | "registered_between";
  patientIds?: string[];
  registeredFrom?: string;
  registeredTo?: string;
  date?: string;
  closureId?: string;
  numbers?: string;
  message: string;
};

export function toAudience(i: CampaignInput): Audience {
  switch (i.audience) {
    case "appointments_on_date":
      return { audience: i.audience, date: i.date! };
    case "appointments_in_closure":
      return { audience: i.audience, closureId: i.closureId! };
    case "selected_numbers":
      return { audience: i.audience, numbers: i.numbers ?? "" };
    case "registered_patients":
      return { audience: i.audience, patientIds: i.patientIds ?? [] };
    case "registered_between":
      return { audience: i.audience, from: i.registeredFrom!, to: i.registeredTo! };
    case "active_patients":
      return { audience: "active_patients" };
  }
}

export type MessagingSettings = {
  sms_enabled: boolean;
  credit_rates: Record<string, number>;
  max_campaign_credits: number;
  daily_credit_limit: number;
  max_campaign_recipients: number;
  low_credit_threshold: number;
};

export async function loadSettings(admin: SupabaseClient): Promise<MessagingSettings> {
  const { data, error } = await admin
    .from("messaging_settings")
    .select("sms_enabled, credit_rates, max_campaign_credits, daily_credit_limit, max_campaign_recipients, low_credit_threshold")
    .eq("id", 1)
    .maybeSingle<MessagingSettings>();
  if (error || !data) throw new Error(`settings_unavailable: ${error?.code ?? "missing"}`);
  return {
    ...data,
    max_campaign_credits: Number(data.max_campaign_credits),
    daily_credit_limit: Number(data.daily_credit_limit),
    low_credit_threshold: Number(data.low_credit_threshold) };
}

export async function resolveCampaign(
  user: SupabaseClient,
  admin: SupabaseClient,
  input: CampaignInput
): Promise<{ resolution: Resolution; params: Record<string, string>; settings: MessagingSettings }> {
  const [settings, optOuts, audience] = await Promise.all([
    loadSettings(admin),
    loadOptOuts(admin),
    loadAudience(user, admin, toAudience(input)),
  ]);
  const resolution = buildRecipients(audience.rows, input.message, settings.credit_rates, optOuts);
  return { resolution, params: audience.params, settings };
}
