import Link from "next/link";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { bookingEnabled } from "@/lib/notify/config";
import { hashManageToken, isManageTokenShape } from "@/lib/booking/data";
import { formatDate, formatTime } from "@/lib/booking/slots";
import { BookingClosed } from "../../_components/closed";
import { CancelButton } from "./_components/cancel-button";

export const dynamic = "force-dynamic";

type Row = {
  reference: string;
  status: "booked" | "cancelled";
  starts_at: string;
  ends_at: string;
  first_name: string;
  type_slug: string;
  type_name: string;
  location_slug: string;
  location_name: string;
  location_address: string;
  location_phone: string | null;
};

// The link in the patient's SMS/email. Shows their own appointment (first name
// only) and lets them cancel; changing a time is cancel-and-rebook.
export default async function ManageAppointmentPage({ params }: { params: Promise<{ token: string }> }) {
  if (!bookingEnabled()) return <BookingClosed />;
  const { token } = await params;

  let row: Row | null = null;
  if (isManageTokenShape(token)) {
    const { data } = await getSupabaseAdmin()
      .rpc("read_appointment_by_token", { p_token_sha256: hashManageToken(token) })
      .maybeSingle();
    row = (data as Row | null) ?? null;
  }

  if (!row) {
    return (
      <div className="card max-w-xl space-y-2">
        <h1 className="text-xl font-semibold">Appointment not found</h1>
        <p className="text-sm text-text-secondary">Check the link in your SMS, or call the rooms on 016 420 3160.</p>
      </div>
    );
  }

  const past = new Date(row.starts_at).getTime() <= Date.now();
  const rebook = `/book/${row.location_slug}/${row.type_slug}`;

  return (
    <div className="card max-w-xl space-y-4">
      <div>
        <p className="text-sm text-text-secondary">{row.first_name ? `Hello ${row.first_name}` : "Your appointment"}</p>
        <h1 className="text-xl font-semibold">
          {row.status === "cancelled" ? "This appointment is cancelled" : past ? "This appointment has passed" : "Your appointment"}
        </h1>
      </div>
      <dl className="grid grid-cols-[90px_1fr] gap-y-2 text-sm">
        <dt className="text-text-secondary">What</dt>
        <dd>{row.type_name} (in person)</dd>
        <dt className="text-text-secondary">When</dt>
        <dd className={row.status === "cancelled" ? "line-through text-text-secondary" : ""}>
          {formatDate(row.starts_at)}, {formatTime(row.starts_at)} &ndash; {formatTime(row.ends_at)}
        </dd>
        <dt className="text-text-secondary">Where</dt>
        <dd>
          {row.location_name}
          <span className="block text-text-secondary">{row.location_address}</span>
        </dd>
        <dt className="text-text-secondary">Reference</dt>
        <dd className="font-mono">{row.reference}</dd>
      </dl>
      {row.status === "booked" && !past ? (
        <div className="space-y-2 border-t border-border-subtle pt-4">
          <p className="text-sm text-text-secondary">
            Need a different time? Cancel this one, then choose a new time.
          </p>
          <CancelButton token={token} rebookHref={rebook} />
        </div>
      ) : (
        <Link className="btn-primary" href={rebook}>Book a new appointment</Link>
      )}
      {row.location_phone ? (
        <p className="text-xs text-text-secondary">Questions? Call the rooms on {row.location_phone}.</p>
      ) : null}
    </div>
  );
}
