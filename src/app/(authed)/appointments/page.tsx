import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { bookingEnabled, smsConfig } from "@/lib/notify/config";
import { formatMobile } from "@/lib/notify/phone";
import { addDays, formatDate, formatTime, isLocalDate, localDateOf, localInstant } from "@/lib/booking/slots";
import { AppointmentRowActions, ClosureForm, RemoveClosureButton, RescheduleAction } from "./_components/appointment-actions";

export const dynamic = "force-dynamic";

type Row = {
  id: string;
  reference: string;
  starts_at: string;
  ends_at: string;
  status: "booked" | "cancelled";
  patient_name: string;
  patient_phone: string;
  patient_email: string | null;
  is_existing_patient: boolean;
  suggested_patient_id: string | null;
  confirmation_sms_status: string | null;
  booked_via: "public" | "reception";
  cancelled_via: string | null;
  cancel_reason: string | null;
  appointment_types: { name: string } | null;
  booking_locations: { name: string } | null;
};

type Closure = {
  id: string;
  starts_on: string;
  ends_on: string;
  reason: string;
  booking_locations: { name: string } | null;
};

const SMS_LABEL: Record<string, string> = {
  queued: "SMS queued", capped: "SMS limit reached", unsupported: "SMS unavailable for this number",
  sent: "SMS sent",
  failed: "SMS failed",
  not_configured: "SMS unavailable",
};

// Reception's day list of in-person appointments booked online, plus the days
// blocked for booking. Doctor + staff (same audience as patient demographics).
export default async function AppointmentsPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }

  const today = localDateOf(new Date());
  const { date: wanted } = await searchParams;
  const date = wanted && isLocalDate(wanted) ? wanted : today;

  const supabase = await getSupabaseServer();
  const [{ data: rows, error: listError }, { data: closures, error: closureError }, { data: locations, error: locationError }, { count: upcoming }] = await Promise.all([
    supabase
      .from("appointments")
      .select(
        "id, reference, starts_at, ends_at, status, patient_name, patient_phone, patient_email, is_existing_patient, " +
          "suggested_patient_id, confirmation_sms_status, booked_via, cancelled_via, cancel_reason, " +
          "appointment_types(name), booking_locations(name)"
      )
      .gte("starts_at", localInstant(date, 0).toISOString())
      .lt("starts_at", localInstant(addDays(date, 1), 0).toISOString())
      .order("starts_at", { ascending: true })
      .returns<Row[]>(),
    supabase
      .from("practice_closures")
      .select("id, starts_on, ends_on, reason, booking_locations(name)")
      .gte("ends_on", today)
      .order("starts_on", { ascending: true })
      .limit(50)
      .returns<Closure[]>(),
    supabase.from("booking_locations").select("id, name").eq("active", true).order("display_order"),
    supabase
      .from("appointments")
      .select("id", { count: "exact", head: true })
      .eq("status", "booked")
      .gte("starts_at", new Date().toISOString())
      .lt("starts_at", localInstant(addDays(today, 7), 0).toISOString()),
  ]);

  const list = rows ?? [];
  const booked = list.filter((r) => r.status === "booked");
  const cancelled = list.filter((r) => r.status === "cancelled");
  const closedToday = (closures ?? []).filter((c) => date >= c.starts_on && date <= c.ends_on);
  const smsReady = smsConfig().enabled;

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-semibold heading-tight mb-1">Appointments</h1>
          <p className="text-text-secondary text-sm max-w-2xl">
            {upcoming !== null && `${upcoming} booked in the next 7 days. `}
            {bookingEnabled() ? <Link href="/book" className="text-accent-teal">Open public booking</Link> : "Public online booking is currently closed."}
          </p>
        </div>
        <details className="max-w-sm"><summary className="btn-primary cursor-pointer">New appointment</summary>
          <div className="mt-2 space-y-2 text-sm"><p>For an accepted referral, open the referral and choose its booking action.</p>
            <Link prefetch={false} className="btn-secondary" href="/referrals">Open referrals</Link>
            <p className="text-text-secondary">General telephone and walk-in booking is currently unavailable here.</p></div>
        </details>
      </section>
      <section aria-label="Daily schedule" className="space-y-4">
        <form className="flex flex-wrap items-center gap-2" action="/appointments">
          <Link className="btn-secondary !h-10 !w-10 !p-0 !rounded-full" href={`/appointments?date=${addDays(date, -1)}`} prefetch={false} aria-label="Previous day"><svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5l-5 5 5 5" /></svg></Link>
          <input key={date} aria-label="Schedule date" type="date" name="date" defaultValue={date} className="input !w-auto" />
          <button className="btn-secondary">Go</button>
          <Link className="btn-secondary !h-10 !w-10 !p-0 !rounded-full" href={`/appointments?date=${addDays(date, 1)}`} prefetch={false} aria-label="Next day"><svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M8 5l5 5-5 5" /></svg></Link>
          {date !== today ? <Link className="btn-secondary" href="/appointments" prefetch={false}>Today</Link> : null}
        </form>
        <h2 className="section-title">
          {formatDate(`${date}T10:00:00Z`)}{" "}
          <span className="text-text-secondary font-normal">{!listError && `· ${booked.length} booked · ${cancelled.length} cancelled`}</span>
        </h2>
        {closedToday.length > 0 ? (
          <p className="text-sm text-state-warning rounded-lg border border-state-warning/30 bg-state-warning/10 px-3 py-2">
            Blocked for online booking: {closedToday.map((c) => c.reason).join(", ")}
          </p>
        ) : null}
        {listError ? <p className="card text-sm" role="alert">The schedule could not be loaded. Refresh to try again.</p> : booked.length === 0 ? (
          <p className="card text-text-secondary text-sm text-center !py-10">No booked appointments on this day.</p>
        ) : (
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden">
            {booked.map((r) => (
              <li key={r.id} className="flex flex-col gap-2 px-5 py-4 transition-colors hover:bg-bg-primary/60 lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0 break-words">
                  <div className="font-medium">
                    <span className="font-mono mr-3 text-accent-teal">{formatTime(r.starts_at)}</span>
                    {r.patient_name}
                    <span className="ml-2 text-xs px-2 py-0.5 rounded-full border border-border-subtle text-text-secondary">
                      Booked · {r.is_existing_patient ? "Existing patient" : "New patient"}
                    </span>
                  </div>
                  <div className="text-xs text-text-secondary mt-1">
                    {r.booked_via === "reception" ? "Booked by reception" : "Booked online"} · {r.appointment_types?.name} · {r.booking_locations?.name} · {formatMobile(r.patient_phone)}
                    {r.patient_email ? ` · ${r.patient_email}` : ""} · <span className="font-mono">{r.reference}</span>
                    {r.confirmation_sms_status ? ` · ${SMS_LABEL[r.confirmation_sms_status] ?? r.confirmation_sms_status}` : ""}
                  </div>
                  {r.suggested_patient_id ? (
                    <Link href={`/patients/${r.suggested_patient_id}`} prefetch={false} className="text-xs text-accent-teal">
                      Possible patient file (same cellphone)
                    </Link>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2 max-w-full">
                  <RescheduleAction id={r.id} reference={r.reference} smsReady={smsReady} />
                  <AppointmentRowActions id={r.id} reference={r.reference} smsReady={smsReady} />
                </div>
              </li>
            ))}
          </ul>
        )}
        {cancelled.length > 0 ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-text-secondary">Cancelled ({cancelled.length})</summary>
            <ul className="mt-2 space-y-1 text-text-secondary">
              {cancelled.map((r) => (
                <li key={r.id}>
                  <span className="font-mono">{formatTime(r.starts_at)}</span> {r.patient_name} · {r.reference} ·{" "}
                  {r.cancelled_via === "patient" ? "cancelled by patient" : `cancelled by practice${r.cancel_reason ? `: ${r.cancel_reason}` : ""}`}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      <section className="space-y-2">
        <h2 className="section-title">Practice closures</h2>
        <p className="text-sm text-text-secondary max-w-2xl">
          Theatre days, leave and public holidays. Patients can&rsquo;t book these days online. Appointments already booked
          stay: cancel them above if needed.
        </p>
        {closureError && <p role="alert">Closures could not be loaded.</p>}
        {!closureError && !closures?.length && <p className="text-sm text-text-secondary">No upcoming closures.</p>}
        {(closures ?? []).length > 0 ? (
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden text-sm">
            {(closures ?? []).map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                <span>
                  {c.starts_on === c.ends_on ? c.starts_on : `${c.starts_on} to ${c.ends_on}`} · {c.reason}
                  <span className="text-text-secondary"> · {c.booking_locations?.name ?? "All rooms"}</span>
                </span>
                <RemoveClosureButton id={c.id} />
              </li>
            ))}
          </ul>
        ) : null}
        <details className="card !p-4"><summary className="cursor-pointer font-medium">Add a closure</summary>
        {locationError ? <p role="alert">Rooms could not be loaded. Refresh before adding a closure.</p> : <ClosureForm today={today} locations={(locations ?? []) as { id: string; name: string }[]} />}
        </details>
      </section>
    </div>
  );
}
