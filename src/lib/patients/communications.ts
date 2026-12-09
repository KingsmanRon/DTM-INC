// Reads a patient's communication controls for the staff profile: the
// preferences (defaults when there is no row), whether the patient is a minor,
// the active verified guardian, and the practice-wide birthday switches.
// Uses the caller's RLS-bound client: doctor and staff only.
import type { SupabaseClient } from "@supabase/supabase-js";
import { formatMobile } from "@/lib/notify/phone";
import {
  DEFAULT_PREFERENCES,
  isMinorOn,
  practiceToday,
  type CommunicationPreferences,
} from "@/lib/validation/communications";

export type GuardianView = {
  full_name: string;
  phone_display: string;
  relationship: "parent" | "legal_guardian";
  verification_method: "identity_document_and_birth_certificate" | "identity_document_and_court_order";
  verified_at: string;
};

export type PatientCommunications = {
  preferences: CommunicationPreferences;
  is_minor: boolean;
  guardian: GuardianView | null;
  practice: { sms_enabled: boolean; birthday_enabled: boolean; birthday_minor_policy: "guardian" | "skip" };
};

export async function getPatientCommunications(
  supabase: SupabaseClient,
  patientId: string,
): Promise<{ data: PatientCommunications | null; error: string | null }> {
  const [patient, prefs, guardian, settings] = await Promise.all([
    supabase.from("patients").select("id, is_minor, date_of_birth").eq("id", patientId).maybeSingle(),
    supabase
      .from("patient_communication_preferences")
      .select("sms_appointments, sms_announcements, sms_birthday, email_appointments")
      .eq("patient_id", patientId)
      .maybeSingle(),
    supabase
      .from("patient_sms_guardians")
      .select("full_name, phone_e164, relationship, verification_method, verified_at")
      .eq("patient_id", patientId)
      .is("revoked_at", null)
      .maybeSingle(),
    supabase.from("messaging_settings").select("sms_enabled, birthday_enabled, birthday_minor_policy").eq("id", 1).maybeSingle(),
  ]);
  const failed = [patient, prefs, guardian, settings].find((r) => r.error);
  if (failed?.error) return { data: null, error: failed.error.message };
  if (!patient.data) return { data: null, error: null };

  const p = patient.data as { is_minor: boolean | null; date_of_birth: string | null };
  const g = guardian.data as (Omit<GuardianView, "phone_display"> & { phone_e164: string }) | null;
  const s = settings.data as PatientCommunications["practice"] | null;
  return {
    data: {
      preferences: { ...DEFAULT_PREFERENCES, ...((prefs.data as CommunicationPreferences | null) ?? {}) },
      is_minor: isMinorOn(p.is_minor, p.date_of_birth, practiceToday()),
      guardian: g
        ? {
            full_name: g.full_name,
            phone_display: formatMobile(g.phone_e164),
            relationship: g.relationship,
            verification_method: g.verification_method,
            verified_at: g.verified_at,
          }
        : null,
      // Missing settings read as everything off: nothing is sent.
      practice: s ?? { sms_enabled: false, birthday_enabled: false, birthday_minor_policy: "guardian" },
    },
    error: null,
  };
}
