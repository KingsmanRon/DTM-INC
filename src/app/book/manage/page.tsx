import { bookingEnabled } from "@/lib/notify/config";
import { BookingClosed } from "../_components/closed";
import { ManageAppointment } from "./_components/manage-appointment";

export const dynamic = "force-dynamic";

// /book/manage#<token>: the link in the patient's SMS and email. The token is
// in the fragment, which browsers never send to the server; the page reads it
// and posts it to the manage APIs.
export default function ManagePage() {
  if (!bookingEnabled()) return <BookingClosed />;
  return <ManageAppointment />;
}
