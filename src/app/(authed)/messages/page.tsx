import { notFound } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { smsConfig } from "@/lib/notify/config";
import { addDays, localDateOf } from "@/lib/booking/slots";
import { SmsComposer } from "./_components/sms-composer";

export const dynamic = "force-dynamic";

type Broadcast = {
  id: string;
  audience: string;
  audience_date: string | null;
  message_template: string;
  recipient_count: number;
  accepted_count: number;
  failed_count: number;
  sent_at: string;
  app_users: { full_name: string } | null;
};

const AUDIENCE_LABEL: Record<string, string> = {
  appointments_on_date: "Appointments on",
  active_patients: "All active patients",
  custom_numbers: "Pasted numbers",
};
const dateTime = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" });

// Bulk SMS through Zoom Connect: appointment reminders, closures, practice
// notices. Doctor + staff.
export default async function MessagesPage() {
  try {
    await requireRole(["doctor", "staff"]);
  } catch (err) {
    if (err instanceof AuthError) notFound();
    throw err;
  }

  const supabase = await getSupabaseServer();
  const { data } = await supabase
    .from("sms_broadcasts")
    .select("id, audience, audience_date, message_template, recipient_count, accepted_count, failed_count, sent_at, app_users(full_name)")
    .order("sent_at", { ascending: false })
    .limit(20)
    .returns<Broadcast[]>();

  const tomorrow = addDays(localDateOf(new Date()), 1);

  return (
    <div className="space-y-6">
      <section>
        <h1 className="text-3xl font-semibold heading-tight mb-1">Messages</h1>
        <p className="text-text-secondary text-sm max-w-2xl">
          Send one SMS to many patients through Zoom Connect: appointment reminders, a closed day, a change of rooms.
          Each patient gets their own copy with their name and appointment time filled in.
        </p>
      </section>

      <SmsComposer defaultDate={tomorrow} configured={smsConfig().enabled} />

      <section className="space-y-2">
        <h2 className="section-title">Sent</h2>
        {(data ?? []).length === 0 ? (
          <p className="card text-text-secondary text-sm text-center !py-10">Nothing sent yet.</p>
        ) : (
          <ul className="bg-surface-elevated border border-border-subtle rounded-xl divide-y divide-border-subtle overflow-hidden text-sm">
            {(data ?? []).map((b) => (
              <li key={b.id} className="px-5 py-4 space-y-1.5">
                <div className="flex flex-wrap justify-between gap-2 text-xs text-text-secondary">
                  <span>
                    {AUDIENCE_LABEL[b.audience] ?? b.audience}
                    {b.audience_date ? ` ${b.audience_date}` : ""} · {b.accepted_count}/{b.recipient_count} accepted
                    {b.failed_count ? ` · ${b.failed_count} failed` : ""}
                  </span>
                  <span>{dateTime.format(new Date(b.sent_at))}{b.app_users ? ` · ${b.app_users.full_name}` : ""}</span>
                </div>
                <p className="whitespace-pre-wrap">{b.message_template}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
