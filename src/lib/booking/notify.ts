// Appointment SMS go through the outbox (src/lib/notify/outbox.ts): a request
// queues the message with a dedupe key and the worker sends it. Nothing here
// waits for Zoom Connect, and a failed SMS never undoes the appointment.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { smsConfig } from "@/lib/notify/config";
import { enqueueSms, type EnqueueOutcome, type SmsPurpose } from "@/lib/notify/outbox";
import { sendQueuedSoon } from "@/lib/notify/runner";

// appointments.confirmation_sms_status and audit metadata vocabulary.
export type AppointmentSmsStatus = "queued" | "capped" | "unsupported" | "failed" | "not_configured";

export function smsStatusOf(outcome: EnqueueOutcome): AppointmentSmsStatus {
  switch (outcome) {
    case "queued":
    case "duplicate":
      return "queued";
    case "capped_daily":
    case "capped_per_number":
      return "capped";
    case "unsupported_country":
      return "unsupported";
    default:
      return "failed";
  }
}

export async function queueAppointmentSms(
  admin: SupabaseClient,
  m: { purpose: SmsPurpose; dedupeKey: string; phone: string; body: string; appointmentId: string; patientId?: string | null }
): Promise<AppointmentSmsStatus> {
  // Without credentials nothing is queued: a message held for days and sent
  // when SMS is switched on would be stale.
  if (!smsConfig().enabled) return "not_configured";
  const status = smsStatusOf(await enqueueSms(admin, { ...m, patientId: m.patientId ?? null }));
  if (status === "queued") sendQueuedSoon();
  return status;
}
