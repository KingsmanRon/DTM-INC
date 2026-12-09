import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { smsConfig } from "@/lib/notify/config";
import { maskPhone } from "@/lib/notify/phone";
import { addDays, localDateOf } from "@/lib/booking/slots";
import { SmsComposer } from "./_components/sms-composer";
import { CampaignActions, ReviewActions } from "./_components/campaign-actions";
import { StatusPanel } from "./_components/status-panel";
import { SettingsForm, type SettingsValues } from "./_components/settings-form";

export const dynamic = "force-dynamic";

type Campaign = {
  id: string;
  reference: string;
  kind: string;
  audience: string;
  audience_params: Record<string, string>;
  message_template: string;
  status: string;
  recipient_count: number;
  segment_total: number;
  estimated_credits: number;
  snapshot_sha256: string | null;
  scheduled_for: string | null;
  created_at: string;
  creator: { full_name: string } | null;
};
type Review = { id: string; purpose: string; recipient_e164: string; last_error: string | null; updated_at: string };
type Broadcast = { id: string; audience: string; recipient_count: number; accepted_count: number; sent_at: string };

const AUDIENCE_LABEL: Record<string, string> = {
  appointments_on_date: "Appointments on",
  appointments_in_closure: "Appointments during a closure",
  active_patients: "All active patients",
  selected_numbers: "Pasted numbers",
};
const STATUS_LABEL: Record<string, string> = {
  draft: "Waiting for the doctor's approval",
  scheduled: "Approved, queued",
  sending: "Sending",
  completed: "Finished",
  cancelled: "Cancelled",
};
const PURPOSE_LABEL: Record<string, string> = {
  campaign: "Campaign",
  booking_confirmation: "Booking confirmation",
  appointment_reminder: "Reminder",
  appointment_cancellation: "Cancellation",
  appointment_rescheduled: "Moved appointment",
  birthday: "Birthday",
};
const dateTime = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" });

// SMS through Zoom Connect: campaigns (doctor approves before anything is
// sent), automations, delivery problems that need a decision, and spend.
export default async function MessagesPage() {
  let session;
  try {
    session = await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }
  const isDoctor = session.role === "doctor";
  const supabase = await getSupabaseServer();
  const today = localDateOf(new Date());

  const [campaigns, review, settings, closures, earlier] = await Promise.all([
    supabase
      .from("sms_campaigns")
      .select(
        "id, reference, kind, audience, audience_params, message_template, status, recipient_count, segment_total, estimated_credits, snapshot_sha256, scheduled_for, created_at, creator:created_by(full_name)"
      )
      .order("created_at", { ascending: false })
      .limit(25)
      .returns<Campaign[]>(),
    supabase
      .from("sms_dispatches")
      .select("id, purpose, recipient_e164, last_error, updated_at")
      .eq("status", "needs_review")
      .order("updated_at", { ascending: true })
      .limit(50)
      .returns<Review[]>(),
    supabase
      .from("messaging_settings")
      .select(
        "sms_enabled, daily_credit_limit, monthly_credit_limit, max_campaign_credits, low_credit_threshold, reminders_enabled, reminder_offsets_minutes, confirmations_enabled, birthday_enabled, birthday_send_time, birthday_template"
      )
      .eq("id", 1)
      .maybeSingle<SettingsValues>(),
    supabase
      .from("practice_closures")
      .select("id, starts_on, ends_on, reason")
      .gte("ends_on", today)
      .order("starts_on")
      .limit(20),
    supabase
      .from("sms_broadcasts")
      .select("id, audience, recipient_count, accepted_count, sent_at")
      .order("sent_at", { ascending: false })
      .limit(10)
      .returns<Broadcast[]>(),
  ]);

  const closureOptions = (closures.data ?? []).map((c) => ({
    id: c.id as string,
    label: `${c.starts_on}${c.ends_on !== c.starts_on ? ` to ${c.ends_on}` : ""} · ${c.reason}`,
  }));

  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-3xl font-semibold heading-tight mb-1">Messages</h1>
        <p className="text-text-secondary text-sm max-w-2xl">
          SMS through Zoom Connect. Campaigns are prepared here and sent only after the doctor approves the exact list
          and cost. Confirmations, reminders and birthday wishes are sent automatically when switched on.
        </p>
      </section>

      <StatusPanel />

      <SmsComposer defaultDate={addDays(today, 1)} configured={smsConfig().enabled} isDoctor={isDoctor} closures={closureOptions} />

      <section className="space-y-2" aria-labelledby="campaigns-title">
        <h2 id="campaigns-title" className="section-title">Campaigns</h2>
        {(campaigns.data ?? []).length === 0 ? (
          <p className="card text-text-secondary text-sm text-center !py-10">No campaigns yet.</p>
        ) : (
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden text-sm">
            {(campaigns.data ?? []).map((c) => (
              <li key={c.id} className="px-5 py-4 space-y-2">
                <div className="flex flex-wrap justify-between gap-2 text-xs text-text-secondary">
                  <span>
                    <span className="font-mono">{c.reference}</span> · {AUDIENCE_LABEL[c.audience] ?? c.audience}
                    {c.audience_params?.date ? ` ${c.audience_params.date}` : ""} · {c.recipient_count} people ·{" "}
                    {c.segment_total} parts · ~{Number(c.estimated_credits)} credits
                  </span>
                  <span>{dateTime.format(new Date(c.created_at))}{c.creator ? ` · ${c.creator.full_name}` : ""}</span>
                </div>
                <p className="whitespace-pre-wrap">{c.message_template}</p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium">{STATUS_LABEL[c.status] ?? c.status}</span>
                  <CampaignActions campaign={c} isDoctor={isDoctor} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {(review.data ?? []).length > 0 ? (
        <section className="space-y-2" aria-labelledby="review-title">
          <h2 id="review-title" className="section-title">Needs a decision</h2>
          <p className="text-sm text-text-secondary max-w-2xl">
            Zoom Connect could not confirm whether these were sent. Check the message in the Zoom Connect dashboard first: sending again may give the patient a second copy and cost a second charge.
          </p>
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle text-sm">
            {(review.data ?? []).map((d) => (
              <li key={d.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-2">
                <span>
                  {PURPOSE_LABEL[d.purpose] ?? d.purpose} to {maskPhone(d.recipient_e164)}
                  <span className="text-text-secondary"> · {d.last_error ?? "unknown outcome"} · {dateTime.format(new Date(d.updated_at))}</span>
                </span>
                {isDoctor ? <ReviewActions id={d.id} /> : <span className="text-xs text-text-secondary">The doctor decides</span>}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {isDoctor && settings.data ? <SettingsForm initial={settings.data} /> : null}

      {(earlier.data ?? []).length > 0 ? (
        <section className="space-y-2" aria-labelledby="earlier-title">
          <h2 id="earlier-title" className="section-title">Earlier broadcasts</h2>
          <ul className="text-sm text-text-secondary space-y-1">
            {(earlier.data ?? []).map((b) => (
              <li key={b.id}>
                {dateTime.format(new Date(b.sent_at))} · {AUDIENCE_LABEL[b.audience] ?? b.audience} · {b.accepted_count}/
                {b.recipient_count} accepted
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
