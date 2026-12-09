// POST /api/v1/appointments/:id/reschedule — reception moves an appointment.
// Doctor + staff. The database checks the new time (hours, closures, other
// bookings, 366-day horizon), audits the move and makes queued reminders for
// the old time stale; reminders for the new time are planned by the worker.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { firstNameOf } from "@/lib/notify/sms-text";
import { getPracticeName } from "@/lib/booking/data";
import { rescheduledSms } from "@/lib/booking/messages";
import { queueAppointmentSms } from "@/lib/booking/notify";
import { RescheduleAppointmentPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError(404, "not_found");
    const input = await parseJson(req, RescheduleAppointmentPayload);
    const supabase = await getSupabaseServer();

    const { data, error } = await supabase
      .rpc("reschedule_appointment", {
        p_appointment_id: id,
        p_new_starts_at: new Date(input.startsAt).toISOString(),
        p_reason: input.reason ?? null,
      })
      .maybeSingle();
    if (error || !data) {
      if (error?.code === "PT409") return jsonError(409, "slot_unavailable", "That time is not available, or the appointment can no longer be moved.");
      if (error?.code === "22023") return jsonError(422, "invalid_time", "Choose a different time within the rooms' hours.");
      if (error?.code === "PT404" || error?.code === "42501" || !error) return jsonError(404, "not_found");
      console.error("[appointments] reschedule failed", error.code);
      return jsonError(500, "reschedule_failed", "The appointment could not be moved. Please try again.");
    }
    const moved = data as {
      id: string;
      reference: string;
      starts_at: string;
      ends_at: string;
      patient_phone: string;
      patient_id: string | null;
      location_name: string;
    };

    let sms: string = "skipped";
    if (input.notifyPatient) {
      const { data: appt } = await supabase.from("appointments").select("patient_name").eq("id", moved.id).maybeSingle();
      sms = await queueAppointmentSms(getSupabaseAdmin(), {
        purpose: "appointment_rescheduled",
        dedupeKey: `appt:${moved.id}:rescheduled:${Date.parse(moved.starts_at) / 1000}`,
        phone: moved.patient_phone,
        body: rescheduledSms({
          practiceName: await getPracticeName(),
          firstName: firstNameOf((appt?.patient_name as string | undefined) ?? ""),
          startsAt: moved.starts_at,
          locationName: moved.location_name,
          reference: moved.reference,
        }),
        appointmentId: moved.id,
        patientId: moved.patient_id,
      });
    }
    return jsonOk({ ok: true, reference: moved.reference, startsAt: moved.starts_at, endsAt: moved.ends_at, sms });
  } catch (err) {
    return handleRouteError(err);
  }
}
