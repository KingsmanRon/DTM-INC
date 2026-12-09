// The patient's manage link. The token is the only credential and only its
// sha256 is stored. New links carry it in the URL fragment (/book/manage#…)
// and the page sends it in a POST body, so it never appears in a URL that a
// server, proxy or Referer header can record. Links sent before this change
// (/book/manage/<token>) keep working, served with no-store and no-referrer.
import "server-only";
import type { NextRequest } from "next/server";
import { clientIp, jsonError, jsonOk } from "@/lib/api/http";
import { writeAudit } from "@/lib/audit/log";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { getPracticeName, hashManageToken, isManageTokenShape } from "@/lib/booking/data";
import { rescheduledSms } from "@/lib/booking/messages";
import { firstNameOf } from "@/lib/notify/sms-text";
import { queueAppointmentSms } from "@/lib/booking/notify";

export type ManagedAppointment = {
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

const NO_STORE = { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } };
const NOT_FOUND = "We couldn't find that appointment. Check the link in your SMS, or call the rooms.";

export async function readByToken(token: string): Promise<ManagedAppointment | null> {
  if (!isManageTokenShape(token)) return null;
  const { data } = await getSupabaseAdmin()
    .rpc("read_appointment_by_token", { p_token_sha256: hashManageToken(token) })
    .maybeSingle();
  return (data as ManagedAppointment | null) ?? null;
}

// Guessing tokens is infeasible (256 bits); the limit stops scripted abuse.
async function limited(req: NextRequest, scope: string, limit: number): Promise<boolean> {
  return !(await consumeRateLimit(getSupabaseAdmin(), scope, clientIp(req), limit, 600, false));
}

export async function lookupResponse(req: NextRequest, token: string) {
  if (await limited(req, "manage_read", 60)) return jsonError(429, "rate_limited", "Too many requests. Please wait a few minutes.");
  const row = await readByToken(token);
  if (!row) return jsonError(404, "not_found", NOT_FOUND);
  const canChange = row.status === "booked" && new Date(row.starts_at).getTime() > Date.now();
  return jsonOk({ appointment: row, canChange }, NO_STORE);
}

export async function cancelResponse(req: NextRequest, token: string) {
  if (await limited(req, "manage_write", 20)) return jsonError(429, "rate_limited", "Too many requests. Please wait a few minutes.");
  if (!isManageTokenShape(token)) return jsonError(404, "not_found", NOT_FOUND);
  const { data, error } = await getSupabaseAdmin()
    .rpc("cancel_appointment_by_token", { p_token_sha256: hashManageToken(token) })
    .maybeSingle();
  if (error || !data) {
    if (error?.code === "PT409") return jsonError(409, "not_cancellable", "This appointment is already cancelled or has already started.");
    if (error?.code === "PT404" || !error) return jsonError(404, "not_found", NOT_FOUND);
    console.error("[booking] cancel_appointment_by_token failed", error.code);
    return jsonError(500, "cancel_failed", "We couldn't cancel right now. Please call the rooms.");
  }
  const row = data as { id: string; reference: string; starts_at: string };
  await writeAudit({
    actorUserId: null,
    actorRole: null,
    action: "appointment_cancelled",
    entityType: "appointment",
    entityId: row.id,
    metadata: { reference: row.reference, via: "patient", starts_at: row.starts_at },
    ipAddress: clientIp(req),
    userAgent: req.headers.get("user-agent"),
  });
  return jsonOk({ ok: true, reference: row.reference }, NO_STORE);
}

export async function rescheduleResponse(req: NextRequest, token: string, startsAt: string) {
  if (await limited(req, "manage_write", 20)) return jsonError(429, "rate_limited", "Too many requests. Please wait a few minutes.");
  if (!isManageTokenShape(token)) return jsonError(404, "not_found", NOT_FOUND);
  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .rpc("reschedule_appointment_by_token", {
      p_token_sha256: hashManageToken(token),
      p_new_starts_at: new Date(startsAt).toISOString(),
    })
    .maybeSingle();
  if (error || !data) {
    if (error?.code === "PT429") {
      return jsonError(409, "reschedule_limit", "This appointment has already been moved twice. Please call the rooms to change it.");
    }
    if (error?.code === "PT409") {
      return jsonError(409, "slot_unavailable", "That time is no longer available, or the appointment is too close to move online.");
    }
    if (error?.code === "22023") return jsonError(422, "invalid_time", "Choose a different time.");
    if (error?.code === "PT404" || !error) return jsonError(404, "not_found", NOT_FOUND);
    console.error("[booking] reschedule_appointment_by_token failed", error.code);
    return jsonError(500, "reschedule_failed", "We couldn't move the appointment right now. Please call the rooms.");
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
  const row = await readByToken(token);
  const sms = await queueAppointmentSms(admin, {
    purpose: "appointment_rescheduled",
    dedupeKey: `appt:${moved.id}:rescheduled:${Date.parse(moved.starts_at) / 1000}`,
    phone: moved.patient_phone,
    body: rescheduledSms({
      practiceName: await getPracticeName(),
      firstName: firstNameOf(row?.first_name ?? ""),
      startsAt: moved.starts_at,
      locationName: moved.location_name,
      reference: moved.reference,
    }),
    appointmentId: moved.id,
    patientId: moved.patient_id,
  });
  return jsonOk({ ok: true, reference: moved.reference, startsAt: moved.starts_at, endsAt: moved.ends_at, sms }, NO_STORE);
}
