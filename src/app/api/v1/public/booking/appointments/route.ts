// POST /api/v1/public/booking/appointments — a patient books an in-person
// appointment (public, no session).
//
// 1. Validate, and re-check the time against current availability (notice
//    period, horizon, closures, other bookings).
// 2. book_appointment() writes the row; the database re-checks everything and
//    its exclusion constraint settles two patients racing for one time.
// 3. Confirm by SMS (Zoom Connect) and, if given, email (Resend). A failed
//    message never undoes the booking: reception sees the status.
// 4. Audit without patient details: reference, type, rooms and time only.
import type { NextRequest } from "next/server";
import { clientIp, handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { writeAudit } from "@/lib/audit/log";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { bookingEnabled, emailConfig, smsConfig } from "@/lib/notify/config";
import { sendSms } from "@/lib/notify/zoomconnect";
import { sendEmail } from "@/lib/notify/resend";
import { firstNameOf } from "@/lib/notify/sms-text";
import {
  getAvailability,
  getLocation,
  getPracticeName,
  getType,
  newManageToken,
  siteUrl,
} from "@/lib/booking/data";
import { confirmationEmail, confirmationSms } from "@/lib/booking/messages";
import { localDateOf } from "@/lib/booking/slots";
import { allowRequest } from "@/lib/booking/rate-limit";
import { BookAppointmentPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

const TAKEN = "That time was just taken. Please choose another time.";

export async function POST(req: NextRequest) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  try {
    if (!allowRequest(`book:${clientIp(req) ?? "unknown"}`, 8, 10 * 60_000)) {
      return jsonError(429, "rate_limited", "Too many booking attempts. Please wait a few minutes or call the rooms.");
    }
    const input = await parseJson(req, BookAppointmentPayload);

    const [location, type] = await Promise.all([getLocation(input.location), getType(input.type)]);
    if (!location || !type) return jsonError(404, "not_found", "That appointment is not available for booking.");

    const startsAt = new Date(input.startsAt).toISOString();
    const day = localDateOf(new Date(startsAt));
    const free = await getAvailability({ location, type, from: day, to: day });
    if (!(free[day] ?? []).includes(startsAt)) return jsonError(409, "slot_unavailable", TAKEN);

    const { token, sha256 } = newManageToken();
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .rpc("book_appointment", {
        p_location_slug: location.slug,
        p_type_slug: type.slug,
        p_starts_at: startsAt,
        p_patient_name: input.name,
        p_patient_phone: input.phone,
        p_patient_email: input.email ?? null,
        p_is_existing_patient: input.existingPatient,
        p_manage_token_sha256: sha256,
      })
      .maybeSingle();

    if (error || !data) {
      if (error?.code === "PT409") return jsonError(409, "slot_unavailable", TAKEN);
      if (error?.code === "PT429") {
        return jsonError(
          409,
          "too_many_bookings",
          "This cellphone number already has two upcoming appointments. Please call the rooms to book another."
        );
      }
      if (error?.code === "PT404") return jsonError(404, "not_found", "That appointment is not available for booking.");
      console.error("[booking] book_appointment failed", error?.code);
      return jsonError(500, "booking_failed", "We couldn't book this appointment. Please try again or call the rooms.");
    }

    const booked = data as Booked;
    const manageUrl = `${siteUrl()}/book/manage/${token}`;
    const details = {
      firstName: firstNameOf(input.name),
      reference: booked.reference,
      startsAt: booked.starts_at,
      typeName: booked.type_name,
      locationName: booked.location_name,
      locationAddress: booked.location_address,
      locationPhone: booked.location_phone,
      practiceName: await getPracticeName(),
      manageUrl,
    };

    const [sms, email] = await Promise.all([
      sendSms([{ recipientNumber: input.phone, message: confirmationSms(details) }], smsConfig()),
      input.email ? sendEmail({ to: input.email, ...confirmationEmail(details) }, emailConfig()) : Promise.resolve("no_email" as const),
    ]);
    const smsStatus = sms.status === "not_configured" ? "not_configured" : sms.accepted > 0 ? "sent" : "failed";
    await admin.rpc("set_appointment_confirmation_status", {
      p_appointment_id: booked.id,
      p_sms_status: smsStatus,
      p_email_status: email,
    });

    await writeAudit({
      actorUserId: null,
      actorRole: null,
      action: "appointment_booked",
      entityType: "appointment",
      entityId: booked.id,
      metadata: {
        reference: booked.reference,
        via: "online",
        type: type.slug,
        location: location.slug,
        starts_at: booked.starts_at,
        confirmation_sms: smsStatus,
        confirmation_email: email,
      },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });

    return jsonOk({
      reference: booked.reference,
      startsAt: booked.starts_at,
      endsAt: booked.ends_at,
      typeName: booked.type_name,
      locationName: booked.location_name,
      locationAddress: booked.location_address,
      locationPhone: booked.location_phone,
      manageUrl,
      smsSent: smsStatus === "sent",
      emailSent: email === "sent",
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
