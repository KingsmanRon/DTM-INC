import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { smsConfig } from "@/lib/notify/config";
import { addDays, localDateOf } from "@/lib/booking/slots";
import { MedicalAidAuthority } from "./_components/medical-aid-authority";
import { SmsComposer } from "./_components/sms-composer";
import { CampaignActions, ReviewActions } from "./_components/campaign-actions";
import { StatusPanel } from "./_components/status-panel";
import { SettingsForm, type SettingsValues } from "./_components/settings-form";

export const dynamic = "force-dynamic";

const sections = { compose: "Compose", history: "Message history", campaigns: "Campaigns",
  approvals: "Campaign approvals", automations: "Automated communications", settings: "Communication settings" };
type Section = keyof typeof sections;
const audiences: Record<string, string> = { appointments_on_date: "Appointments on a date", appointments_in_closure: "Appointments during closure", active_patients: "Active patients", registered_patients: "Registered patients", registered_between: "Patients registered in a date range", selected_numbers: "Selected cellphone numbers" };
const statusLabels: Record<string, string> = { draft: "Awaiting approval", scheduled: "Approved and queued", sending: "Sending", completed: "Finished", cancelled: "Cancelled", queued: "Queued", claimed: "Processing", submitted: "Submitted", sent: "Sent", delivered: "Delivered", failed: "Failed", unknown: "Delivery unconfirmed", needs_review: "Needs review", suppressed: "Excluded", stale: "Sending window closed" };
const purposeLabels: Record<string, string> = { medical_aid_submission: "Medical aid submission", campaign: "Campaign", booking_confirmation: "Booking confirmation", appointment_reminder: "Appointment reminder", appointment_cancellation: "Cancellation", appointment_rescheduled: "Rescheduled appointment", birthday: "Birthday message" };
// Shows the window a registration-date campaign targets, so the approver sees it.
function audienceLabel(audience: string, params?: Record<string, string> | null) {
  const label = audiences[audience] ?? "Broadcast";
  const from = params?.registered_from, to = params?.registered_to;
  return audience === "registered_between" && from && to ? `Patients registered ${from} to ${to}` : label;
}
const dateTime = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" });
const empty = "card text-sm text-text-secondary";
const rows = "divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface-elevated text-sm";

async function CampaignList({ isDoctor, approvals }: { isDoctor: boolean; approvals: boolean }) {
  const db = await getSupabaseServer();
  const columns = "id,reference,audience,audience_params,message_template,status,recipient_count,segment_total,created_at";
  let query = db.from(isDoctor ? "doctor_sms_campaigns" : "sms_campaigns").select(isDoctor ? columns + ",snapshot_sha256,estimated_credits" : columns);
  if (approvals) query = query.eq("status", "draft");
  const { data, error } = await query.order("created_at", { ascending: approvals }).limit(25)
    .returns<{ id: string; reference: string; audience: string; audience_params?: Record<string, string> | null; message_template: string; status: string; recipient_count: number; segment_total: number; created_at: string; estimated_credits?: number; snapshot_sha256?: string }[]>();
  if (error) return <p role="alert">Campaigns could not be loaded. Refresh to try again.</p>;
  if (!data?.length) return <p className={empty}>{approvals ? "No campaigns are waiting for approval." : "No campaigns yet."}</p>;
  return <ul className={rows}>{data.map(c => <li key={c.id} className="p-4 space-y-2">
    <div className="flex flex-wrap items-baseline justify-between gap-2"><strong>{c.reference}</strong><span>{statusLabels[c.status]}</span></div>
    <p className="whitespace-pre-wrap break-words">{c.message_template}</p>
    <p className="text-text-secondary">{audienceLabel(c.audience, c.audience_params)} · {c.recipient_count} recipients · {c.segment_total} SMS parts
      {isDoctor && c.estimated_credits !== undefined && ` · ${c.estimated_credits} credits`} · {dateTime.format(new Date(c.created_at))}</p>
    <CampaignActions campaign={c} isDoctor={isDoctor} />
  </li>)}</ul>;
}

async function History({ review }: { review: boolean }) {
  const db = await getSupabaseServer();
  let query = db.from("clinical_sms_history").select("id,purpose,status,phone_ending,updated_at");
  query = review ? query.eq("status", "needs_review") : query.neq("status", "draft");
  const { data, error } = await query.order("updated_at", { ascending: review }).limit(50);
  return <>{error ? <p role="alert">Message history could not be loaded.</p> : data?.length ? <ul className={rows}>{data.map(d =>
    <li key={d.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
      <div><strong>{purposeLabels[d.purpose] ?? "Message"}</strong> · •••{d.phone_ending}
        <p className="text-text-secondary">{dateTime.format(new Date(d.updated_at))} · {statusLabels[d.status] ?? "Status unavailable"}</p></div>
      {review && <ReviewActions id={d.id} />}
    </li>)}</ul> : <p className={empty}>{review ? "No deliveries need a decision." : "No message delivery updates yet."}</p>}</>;
}

async function EarlierBroadcasts() {
  const db = await getSupabaseServer();
  const { data, error } = await db.from("sms_broadcasts").select("id,audience,accepted_count,recipient_count,sent_at").order("sent_at", { ascending: false }).limit(10);
  if (error) return <p role="alert">Earlier broadcasts could not be loaded.</p>;
  if (!data?.length) return null;
  return <section><h3 className="section-title mb-2">Earlier broadcasts</h3><ul className={rows}>{data.map(b => <li className="p-4" key={b.id}>
    {dateTime.format(new Date(b.sent_at))} · {audiences[b.audience] ?? "Broadcast"} · {b.accepted_count} of {b.recipient_count} accepted
  </li>)}</ul></section>;
}

export default async function MessagesPage({ searchParams }: { searchParams: Promise<{ section?: string; medicalAidPatient?: string }> }) {
  let session;
  try { session = await requireRole(["doctor", "staff"]); }
  catch (err) { if (err instanceof AuthError) notFound(); throw err; }
  const doctor = session.role === "doctor";
  const visible: Section[] = doctor ? ["compose", "history", "campaigns", "approvals", "automations", "settings"] : ["compose", "history", "campaigns"];
  const params = await searchParams;
  const requested = params.section as Section;
  const section = visible.includes(requested) ? requested : "compose";
  const db = await getSupabaseServer();
  const today = localDateOf(new Date());
  const editSettings = doctor && (section === "settings" || section === "automations");
  const [availability, closures, settings, patient] = await Promise.all([
    db.from("clinical_sms_availability").select("sms_enabled,medical_aid_available").maybeSingle(),
    section === "compose" ? db.from("practice_closures").select("id,starts_on,ends_on,reason").gte("ends_on", today).order("starts_on").limit(20) : null,
    editSettings ? db.from("doctor_sms_settings").select("sms_enabled,daily_credit_limit,monthly_credit_limit,max_campaign_credits,low_credit_threshold,reminders_enabled,reminder_offsets_minutes,confirmations_enabled,birthday_enabled,birthday_send_time,birthday_template,medical_aid_daily_cap").maybeSingle<SettingsValues & { medical_aid_daily_cap: number }>() : null,
    section === "compose" && params.medicalAidPatient && /^[a-f0-9-]{36}$/i.test(params.medicalAidPatient) ? db.from("patients").select("id,first_names,surname,file_number").eq("id", params.medicalAidPatient).eq("status","active").is("archived_at",null).maybeSingle() : null,
  ]);
  // PostgREST code only (PGRST205 = view missing, i.e. migrations not applied).
  if (availability.error) console.error("[messages] SMS availability could not be read", availability.error.code);
  const available = smsConfig().enabled && availability.data?.sms_enabled === true;
  return <div className="mx-auto max-w-5xl space-y-5">
    <header className="flex flex-wrap items-baseline justify-between gap-2"><h1 className="text-3xl font-semibold heading-tight">Messages</h1>
      <p className="text-sm text-text-secondary">{availability.error ? "Messaging availability unknown" : available ? "SMS sending available" : "SMS sending unavailable"}</p></header>
    <nav aria-label="Message sections" className="flex flex-wrap gap-x-4 gap-y-1 border-b border-border-subtle">{visible.map(key =>
      <Link prefetch={false} key={key} href={key === "compose" ? "/messages" : `/messages?section=${key}`} aria-current={key === section ? "page" : undefined}
        className={`py-2 text-sm border-b-2 ${key === section ? "text-accent-teal border-accent-teal font-semibold" : "border-transparent text-text-secondary hover:text-text-primary"}`}>{sections[key]}</Link>)}</nav>
    {section === "compose" ? <>
      {closures?.error && <p role="alert">Practice closures could not be loaded.</p>}
      {params.medicalAidPatient && !patient?.data && <p role="alert">That patient file could not be opened. Search for the patient below.</p>}
      <SmsComposer key={patient?.data?.id ?? "compose"} initialPatient={patient?.data ?? null} routineAvailable={available && availability.data?.medical_aid_available === true} defaultDate={addDays(today, 1)} isDoctor={doctor} closures={(closures?.data ?? []).map(c => ({ id: c.id, label: [c.starts_on, c.ends_on !== c.starts_on && c.ends_on].filter(Boolean).join(" to ") + " · " + c.reason }))} />
    </> : <section className="space-y-4"><h2 className="section-title">{sections[section]}</h2>
      {section === "history" && <><History review={false} /><EarlierBroadcasts /></>}
      {(section === "campaigns" || section === "approvals") && <CampaignList isDoctor={doctor} approvals={section === "approvals"} />}
      {section === "approvals" && <><h3 className="section-title">Delivery review</h3><p className="text-sm text-text-secondary">Check the provider delivery record before retrying a message. A retry may reach the patient twice.</p><History review /></>}
      {section === "settings" && <><StatusPanel />{settings?.data && <MedicalAidAuthority initial={settings.data.medical_aid_daily_cap} />}</>}
      {editSettings && (settings?.data ? <SettingsForm key={section} initial={settings.data} automations={section === "automations"} /> : <p role="alert">Settings could not be loaded.</p>)}
    </section>}
  </div>;
}
