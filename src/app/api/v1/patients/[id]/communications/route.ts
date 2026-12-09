// GET /api/v1/patients/:id/communications — the patient's SMS/e-mail
// preferences, minor status, verified guardian and the practice switches.
// PUT — replace the preferences (birthday SMS is opt-in). Doctor and staff.
//
// Writes go through set_patient_communication_preferences, which checks the
// role again and writes the audit row in the same transaction. Changing a
// preference here never sends anything: birthday SMS also need the practice
// switch (messaging_settings.birthday_enabled, off by default) and, for a
// minor, a verified guardian.
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { clientIp, handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { getPatientCommunications } from "@/lib/patients/communications";
import { CommunicationPreferencesPayload } from "@/lib/validation/communications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PatientId = z.guid();

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!PatientId.safeParse(id).success) return jsonError(404, "not_found");
    const supabase = await getSupabaseServer();
    const { data, error } = await getPatientCommunications(supabase, id);
    if (error) return jsonError(500, "db_error", "Could not load communication settings.");
    if (!data) return jsonError(404, "not_found");

    // The guardian's name and number are personal information: log the read.
    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "patient_view",
      entityType: "patient",
      entityId: id,
      patientId: id,
      metadata: { surface: "communications" },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });
    return jsonOk(data);
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!PatientId.safeParse(id).success) return jsonError(404, "not_found");
    const input = await parseJson(req, CommunicationPreferencesPayload);
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("set_patient_communication_preferences", {
      p_patient_id: id,
      p_sms_appointments: input.sms_appointments,
      p_sms_announcements: input.sms_announcements,
      p_sms_birthday: input.sms_birthday,
      p_email_appointments: input.email_appointments,
    });
    if (error) {
      // Forbidden reads as not found, as elsewhere (FR-2).
      if (error.code === "PT404" || error.code === "42501") return jsonError(404, "not_found");
      return jsonError(500, "update_failed", "Could not save the preferences.");
    }
    return jsonOk({ preferences: input });
  } catch (err) {
    return handleRouteError(err);
  }
}
