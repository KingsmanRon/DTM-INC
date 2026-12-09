// Column lists for the native referral pages (doctor + staff, RLS-checked).
import type { ReferralStatus } from "@/lib/referrals/schema";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const LIST_SELECT =
  "id, reference, legacy_reference, source, status, link_status, urgency, patient_given_name, patient_family_name, " +
  "patient_date_of_birth, referrer_name, referrer_practice, requested_service, suggested_patient_id, received_at, status_changed_at";

export type ReferralListRow = {
  id: string;
  reference: string;
  legacy_reference: string | null;
  source: string;
  status: ReferralStatus;
  link_status: string;
  urgency: "routine" | "soon" | "urgent";
  patient_given_name: string;
  patient_family_name: string;
  patient_date_of_birth: string | null;
  referrer_name: string;
  referrer_practice: string | null;
  requested_service: string | null;
  suggested_patient_id: string | null;
  received_at: string;
  status_changed_at: string;
};

export const DETAIL_SELECT =
  LIST_SELECT +
  ", patient_identifier, patient_phone, patient_email, referrer_type, referrer_phone, referrer_email, reason, " +
  "referral_date, patient_id, appointment_id, information_request, decline_reason, legacy_access_inbox_id";

export type ReferralDetailRow = ReferralListRow & {
  patient_identifier: string | null;
  patient_phone: string | null;
  patient_email: string | null;
  referrer_type: string;
  referrer_phone: string | null;
  referrer_email: string | null;
  reason: string | null;
  referral_date: string | null;
  patient_id: string | null;
  appointment_id: string | null;
  information_request: string | null;
  decline_reason: string | null;
  legacy_access_inbox_id: string | null;
};

export const dateTime = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" });

export function urgencyClass(u: string): string {
  return u === "urgent" ? "text-state-danger font-medium" : u === "soon" ? "text-state-warning" : "text-text-secondary";
}
