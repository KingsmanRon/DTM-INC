import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { resolveSession } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { smsConfig } from "@/lib/notify/config";
import { formatMobile } from "@/lib/notify/phone";
import { getBookableLocations, getBookableTypes } from "@/lib/booking/data";
import { LINK_LABEL, SOURCE_LABEL, STATUS_LABEL } from "@/lib/referrals/schema";
import { DETAIL_SELECT, UUID, dateTime, urgencyClass, type ReferralDetailRow } from "../_lib";
import { ReferralWorkflow, type Candidate, type ReferralDocument } from "./_components/referral-workflow";

export const dynamic = "force-dynamic";

type Event = { id: number; at: string; actor_kind: string; event: string; from_status: string | null; to_status: string | null; note: string | null };

const EVENT_LABEL: Record<string, string> = {
  created: "Received",
  imported: "Imported from ACCESS",
  status_change: "Status changed",
  linked: "Linked to patient file",
  awaiting_onboarding: "Marked as awaiting onboarding",
  appointment_booked: "Appointment booked",
  appointment_cancelled: "Appointment cancelled",
  document_added: "Document added",
  document_released: "Document released",
  document_rejected: "Document rejected",
};

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label">{label}</dt>
      <dd className="break-words">{children}</dd>
    </div>
  );
}

export default async function ReferralPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await resolveSession();
  if (!session || (session.role !== "doctor" && session.role !== "staff")) notFound();
  const { id } = await params;
  if (!UUID.test(id)) notFound();

  const supabase = await getSupabaseServer();
  const { data: r } = await supabase.from("referrals").select(DETAIL_SELECT).eq("id", id).maybeSingle<ReferralDetailRow>();
  if (!r) {
    // Links to the old ACCESS inbox (/referrals/<inbox id>) still work.
    const { data: legacy } = await supabase.from("referrals").select("id").eq("legacy_access_inbox_id", id).maybeSingle();
    if (legacy) redirect(`/referrals/${legacy.id as string}`);
    notFound();
  }

  // POPIA access log, written by the database in the same call.
  const { error: viewErr } = await supabase.rpc("record_referral_view", { p_referral_id: r.id });
  if (viewErr) notFound();

  const open = r.status !== "declined" && r.link_status !== "linked";
  const [events, docs, candidates, patient, appointment, locations, types] = await Promise.all([
    supabase.from("referral_events").select("id, at, actor_kind, event, from_status, to_status, note")
      .eq("referral_id", r.id).order("at", { ascending: true }).limit(200).returns<Event[]>(),
    supabase.from("referral_documents").select("id, original_filename, mime_type, file_size, status, uploaded_via, uploaded_at")
      .eq("referral_id", r.id).neq("status", "rejected").order("uploaded_at", { ascending: true }).returns<ReferralDocument[]>(),
    open
      ? supabase.rpc("referral_patient_candidates", { p_referral_id: r.id }).then(({ data }) => ({ data: (data ?? []) as Candidate[] }))
      : Promise.resolve({ data: [] as Candidate[] }),
    r.patient_id
      ? supabase.from("patients").select("id, file_number, first_names, surname").eq("id", r.patient_id).maybeSingle()
      : Promise.resolve({ data: null }),
    r.appointment_id
      ? supabase.from("appointments").select("reference, starts_at, status").eq("id", r.appointment_id).maybeSingle()
      : Promise.resolve({ data: null }),
    r.status === "accepted" ? getBookableLocations() : Promise.resolve([]),
    r.status === "accepted" ? getBookableTypes() : Promise.resolve([]),
  ]);

  return (
    <div className="space-y-4">
      <Link href="/referrals" prefetch={false} className="text-sm text-text-secondary hover:text-accent-teal">← Referrals</Link>

      <header className="card space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
          <span className="font-mono">{r.reference}</span>
          {r.legacy_reference ? <span>· was {r.legacy_reference}</span> : null}
          <span>· {SOURCE_LABEL[r.source] ?? r.source}</span>
          <span>· {STATUS_LABEL[r.status]}</span>
          {r.status !== "declined" ? <span>· {LINK_LABEL[r.link_status]}</span> : null}
          {r.urgency !== "routine" ? <span className={urgencyClass(r.urgency)}>· {r.urgency === "urgent" ? "Urgent" : "Soon"}</span> : null}
        </div>
        <h1 className="text-2xl font-semibold break-words">{r.patient_family_name}, {r.patient_given_name}</h1>
        <p className="text-text-secondary text-sm">
          Referred by {r.referrer_name}
          {r.referrer_practice ? `, ${r.referrer_practice}` : ""}
          {r.requested_service ? ` for ${r.requested_service}` : ""}. Received {dateTime.format(new Date(r.received_at))}.
        </p>
      </header>

      <section className="card">
        <h2 className="section-title mb-4">Referral</h2>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Fact label="Date of birth">{r.patient_date_of_birth ?? "Not supplied"}</Fact>
          <Fact label="ID or passport number">{r.patient_identifier ?? "Not supplied"}</Fact>
          <Fact label="Cellphone">{r.patient_phone ? formatMobile(r.patient_phone) : "Not supplied"}</Fact>
          <Fact label="Email">{r.patient_email ?? "Not supplied"}</Fact>
          <Fact label="Referrer contact">
            {[r.referrer_phone, r.referrer_email].filter(Boolean).join(" · ") || "Not supplied"}
          </Fact>
          <Fact label="Referral date">{r.referral_date ?? "Not stated"}</Fact>
        </dl>
        {r.reason ? (
          <div className="mt-4">
            <div className="label">Reason given</div>
            <p className="whitespace-pre-wrap break-words">{r.reason}</p>
          </div>
        ) : null}
        {r.status === "awaiting_information" && r.information_request ? (
          <p className="mt-4 rounded-md bg-state-warning/10 px-3 py-2 text-sm"><span className="font-medium">Waiting for:</span> {r.information_request}</p>
        ) : null}
        {r.status === "declined" && r.decline_reason ? (
          <p className="mt-4 rounded-md bg-bg-primary px-3 py-2 text-sm"><span className="font-medium">Declined:</span> {r.decline_reason}</p>
        ) : null}
        {patient.data ? (
          <p className="mt-4 text-sm">
            Patient file:{" "}
            <Link href={`/patients/${patient.data.id as string}`} prefetch={false} className="text-accent-teal hover:underline">
              {patient.data.file_number as string} · {patient.data.surname as string}, {patient.data.first_names as string}
            </Link>
          </p>
        ) : null}
        {appointment.data ? (
          <p className="mt-2 text-sm">
            Appointment <span className="font-mono">{appointment.data.reference as string}</span>,{" "}
            {dateTime.format(new Date(appointment.data.starts_at as string))} ({appointment.data.status as string})
          </p>
        ) : null}
      </section>

      <ReferralWorkflow
        id={r.id}
        reference={r.reference}
        status={r.status}
        linkStatus={r.link_status}
        defaultPhone={r.patient_phone}
        candidates={candidates.data ?? []}
        suggestedId={r.suggested_patient_id}
        documents={docs.data ?? []}
        locations={locations.map((l) => ({ slug: l.slug, name: l.name }))}
        types={types.map((t) => ({ slug: t.slug, name: t.name, minutes: t.duration_minutes }))}
        smsReady={smsConfig().enabled}
      />

      <section className="card">
        <h2 className="section-title mb-3">History</h2>
        <ol className="space-y-2 text-sm">
          {(events.data ?? []).map((e) => (
            <li key={e.id} className="flex flex-col sm:flex-row sm:gap-3">
              <span className="text-xs text-text-secondary sm:w-44 sm:shrink-0">{dateTime.format(new Date(e.at))}</span>
              <span className="break-words">
                {EVENT_LABEL[e.event] ?? e.event}
                {e.to_status && e.event === "status_change" ? `: ${STATUS_LABEL[e.to_status as keyof typeof STATUS_LABEL] ?? e.to_status}` : ""}
                {e.actor_kind === "referrer" ? " (by the referrer)" : e.actor_kind === "access" ? " (ACCESS)" : ""}
                {e.note ? <span className="text-text-secondary"> — {e.note}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

