import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { LINK_LABEL, SOURCE_LABEL, STATUS_LABEL } from "@/lib/referrals/schema";
import { LIST_SELECT, dateTime, urgencyClass, type ReferralListRow } from "./_lib";

export const dynamic = "force-dynamic";

// Every referral, whatever its source: phoned, emailed or handed in, sent
// through a referrer link, or delivered by ACCESS. Doctor + staff only.
export default async function ReferralInboxPage() {
  try {
    await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }

  const supabase = await getSupabaseServer();
  const [open, toBook, booked, closed, quarantined] = await Promise.all([
    supabase.from("referrals").select(LIST_SELECT).in("status", ["received", "under_review", "awaiting_information"])
      .order("received_at", { ascending: true }).limit(200).returns<ReferralListRow[]>(),
    supabase.from("referrals").select(LIST_SELECT).eq("status", "accepted")
      .order("status_changed_at", { ascending: true }).limit(200).returns<ReferralListRow[]>(),
    supabase.from("referrals").select(LIST_SELECT).eq("status", "appointment_booked").neq("link_status", "linked")
      .order("status_changed_at", { ascending: false }).limit(100).returns<ReferralListRow[]>(),
    supabase.from("referrals").select(LIST_SELECT).in("status", ["declined", "completed"])
      .order("status_changed_at", { ascending: false }).limit(20).returns<ReferralListRow[]>(),
    supabase.from("referral_documents").select("referral_id").eq("status", "quarantined").limit(500)
      .returns<{ referral_id: string }[]>(),
  ]);
  const held = new Set((quarantined.data ?? []).map((d) => d.referral_id));

  return (
    <div className="space-y-6">
      <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold mb-1">Referrals</h1>
          <p className="text-text-secondary text-sm max-w-2xl">
            Review each referral, accept or decline it, and book the first appointment. A new patient is linked to a
            file after in-person onboarding; that never holds up booking.
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/referrals/invitations" prefetch={false} className="btn-secondary text-sm">Referrer links</Link>
          <Link href="/referrals/new" prefetch={false} className="btn-primary text-sm">Record a referral</Link>
        </div>
      </section>

      <Group title="To review" rows={open.data ?? []} held={held} empty="No referrals are waiting for review." />
      <Group title="Accepted: book the first appointment" rows={toBook.data ?? []} held={held} empty="Nothing to book." />
      <Group title="Booked, patient file not yet linked" rows={booked.data ?? []} held={held} empty="Nothing waiting for onboarding." />
      {(closed.data ?? []).length ? <Group title="Recently closed" rows={closed.data ?? []} held={held} empty="" /> : null}
    </div>
  );
}

function Group({ title, rows, held, empty }: { title: string; rows: ReferralListRow[]; held: Set<string>; empty: string }) {
  return (
    <section className="space-y-2" aria-label={title}>
      <h2 className="section-title">
        {title} <span className="text-text-secondary font-normal">({rows.length})</span>
      </h2>
      {rows.length === 0 ? (
        <p className="card text-text-secondary text-sm">{empty}</p>
      ) : (
        <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden">
          {rows.map((r) => (
            <li key={r.id}>
              <Link
                href={`/referrals/${r.id}`}
                prefetch={false}
                className="flex flex-col gap-1 px-4 py-3 hover:bg-bg-primary transition-colors sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="font-medium break-words">
                    {r.patient_family_name}, {r.patient_given_name}
                    {r.patient_date_of_birth ? (
                      <span className="text-text-secondary font-normal text-sm"> born {r.patient_date_of_birth}</span>
                    ) : null}
                  </div>
                  <div className="text-xs text-text-secondary">
                    From {r.referrer_name}
                    {r.referrer_practice ? `, ${r.referrer_practice}` : ""} · {SOURCE_LABEL[r.source] ?? r.source}
                    {r.requested_service ? ` · ${r.requested_service}` : ""}
                    {r.suggested_patient_id && r.link_status !== "linked" ? " · possible existing file" : ""}
                    {held.has(r.id) ? " · document to check" : ""}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary sm:shrink-0">
                  {r.urgency !== "routine" ? <span className={urgencyClass(r.urgency)}>{r.urgency === "urgent" ? "Urgent" : "Soon"}</span> : null}
                  <span>{STATUS_LABEL[r.status]}</span>
                  {r.status !== "declined" ? <span>· {LINK_LABEL[r.link_status]}</span> : null}
                  <span className="font-mono">{r.reference}</span>
                  <span>{dateTime.format(new Date(r.received_at))}</span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
