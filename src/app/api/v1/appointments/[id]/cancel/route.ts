// POST /api/v1/appointments/:id/cancel — reception cancels an appointment and,
// by default, tells the patient by SMS. Doctor + staff.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { clientIp, handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { queueAppointmentSms } from "@/lib/booking/notify";
import { firstNameOf } from "@/lib/notify/sms-text";
import { getPracticeName, siteUrl } from "@/lib/booking/data";
import { practiceCancellationSms } from "@/lib/booking/messages";
import { CancelAppointmentPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id } = await params;
    const input = await parseJson(req, CancelAppointmentPayload);
    const supabase = await getSupabaseServer();

    const { data: appt } = await supabase
      .from("appointments")
      .select("patient_name, patient_phone, patient_id, starts_at, booking_locations(phone)")
      .eq("id", id)
      .maybeSingle();

    const { data, error } = await supabase
      .rpc("cancel_appointment", { p_appointment_id: id, p_reason: input.reason ?? null })
      .maybeSingle();
    if (error || !data) {
      if (error?.code === "PT409") return jsonError(409, "already_cancelled", "This appointment is already cancelled.");
      if (error?.code === "PT404" || error?.code === "42501") return jsonError(404, "not_found");
      if (error?.code === "22023") return jsonError(422, "invalid_request", "Keep the reason under 300 characters.");
      return jsonError(500, "cancel_failed", "The appointment could not be cancelled. Please try again.");
    }
    const row = data as { id: string; reference: string; starts_at: string };

    let sms: string = "skipped";
    if (input.notifyPatient && appt) {
      const location = appt.booking_locations as unknown as { phone: string | null } | null;
      // Queued reminders for this appointment were already made stale by the
      // database when its status changed (appointments_settle_queued_sms).
      sms = await queueAppointmentSms(getSupabaseAdmin(), {
        purpose: "appointment_cancellation",
        dedupeKey: `appt:${row.id}:cancelled`,
        phone: appt.patient_phone as string,
        body: practiceCancellationSms({
          practiceName: await getPracticeName(),
          firstName: firstNameOf(appt.patient_name as string),
          startsAt: row.starts_at,
          reference: row.reference,
          bookUrl: `${siteUrl()}/book`,
          phone: location?.phone ?? null,
        }),
        appointmentId: row.id,
        patientId: (appt.patient_id as string | null) ?? null,
      });
    }

    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "appointment_cancelled",
      entityType: "appointment",
      entityId: row.id,
      metadata: { reference: row.reference, via: "practice", starts_at: row.starts_at, patient_sms: sms },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });
    return jsonOk({ ok: true, reference: row.reference, sms });
  } catch (err) {
    return handleRouteError(err);
  }
}
