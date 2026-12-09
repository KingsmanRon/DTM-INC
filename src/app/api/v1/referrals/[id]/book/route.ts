// POST /api/v1/referrals/:id/book — book the first appointment for an
// accepted referral. Booking never waits for a patient file: a referral that
// is not yet linked is booked under the referral's name and number, and the
// link follows at onboarding. book_referral_appointment() checks the time
// (hours, closures, other bookings) and moves the referral to
// appointment_booked in the same transaction.
//
// The confirmation SMS carries the date, rooms, reference and the manage link
// only: nothing from the referral itself.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { firstNameOf } from "@/lib/notify/sms-text";
import { getPracticeName, newManageToken, siteUrl } from "@/lib/booking/data";
import { confirmationSms } from "@/lib/booking/messages";
import { queueAppointmentSms } from "@/lib/booking/notify";
import { BookReferralPayload } from "@/lib/referrals/schema";
import { referralRpcError } from "@/lib/referrals/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Booked = {
  id: string;
  reference: string;
  starts_at: string;
  ends_at: string;
  type_name: string;
  location_name: string;
  location_address: string;
  location_phone: string | null;
};

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!UUID.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, BookReferralPayload);
    const supabase = await getSupabaseServer();

    const { data: ref } = await supabase
      .from("referrals")
      .select("patient_given_name, patient_family_name, patient_phone, patient_id")
      .eq("id", id)
      .maybeSingle<{ patient_given_name: string; patient_family_name: string; patient_phone: string | null; patient_id: string | null }>();
    if (!ref) return jsonError(404, "not_found");
    const phone = input.phone ?? ref.patient_phone;
    if (!phone) return jsonError(422, "phone_required", "Add the patient's cellphone number to book.");

    const { token, sha256 } = newManageToken();
    const { data, error } = await supabase
      .rpc("book_referral_appointment", {
        p_referral_id: id,
        p_location_slug: input.location,
        p_type_slug: input.type,
        p_starts_at: new Date(input.startsAt).toISOString(),
        p_patient_phone: phone,
        p_patient_email: input.email ?? null,
        p_manage_token_sha256: sha256,
      })
      .maybeSingle<Booked>();
    if (error || !data) {
      if (error?.message === "slot_unavailable") {
        return jsonError(409, "slot_unavailable", "That time is not available. Choose another time.");
      }
      return referralRpcError(error, "booking_failed");
    }

    let sms: string = "skipped";
    if (input.sendSms) {
      sms = await queueAppointmentSms(getSupabaseAdmin(), {
        purpose: "booking_confirmation",
        dedupeKey: `appt:${data.id}:confirmation`,
        phone,
        body: confirmationSms({
          firstName: firstNameOf(ref.patient_given_name),
          reference: data.reference,
          startsAt: data.starts_at,
          typeName: data.type_name,
          locationName: data.location_name,
          locationAddress: data.location_address,
          locationPhone: data.location_phone,
          practiceName: await getPracticeName(),
          manageUrl: `${siteUrl()}/book/manage#${token}`,
        }),
        appointmentId: data.id,
        patientId: ref.patient_id,
      });
    }
    return jsonOk({ reference: data.reference, startsAt: data.starts_at, locationName: data.location_name, sms }, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
