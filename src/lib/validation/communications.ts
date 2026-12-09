// Staff-facing communication controls on the patient profile: SMS/e-mail
// preferences (birthday SMS is opt-in) and the verified parent or legal
// guardian who may receive a minor's birthday SMS.
import { z } from "zod";
import { parseMobile } from "@/lib/notify/phone";

export const CommunicationPreferencesPayload = z
  .object({
    sms_appointments: z.boolean(),
    sms_announcements: z.boolean(),
    sms_birthday: z.boolean(),
    email_appointments: z.boolean(),
  })
  .strict();
export type CommunicationPreferences = z.infer<typeof CommunicationPreferencesPayload>;

// The defaults a patient has with no preferences row (see the migration):
// birthday messages are opt-in.
export const DEFAULT_PREFERENCES: CommunicationPreferences = {
  sms_appointments: true,
  sms_announcements: true,
  sms_birthday: false,
  email_appointments: true,
};

export const GUARDIAN_RELATIONSHIPS = ["parent", "legal_guardian"] as const;
export const GUARDIAN_VERIFICATION_METHODS = [
  "identity_document_and_birth_certificate",
  "identity_document_and_court_order",
] as const;

export const SmsGuardianPayload = z
  .object({
    full_name: z
      .string()
      .transform((v) => v.trim().replace(/\s+/g, " "))
      .pipe(z.string().min(2, "Enter the guardian's full name.").max(120, "Use at most 120 characters.")),
    phone: z.string().transform((v, ctx) => {
      const r = parseMobile(v);
      if (!r.ok) {
        ctx.addIssue({ code: "custom", message: "Enter the guardian's South African or other supported mobile number." });
        return z.NEVER;
      }
      return r.value.e164;
    }),
    relationship: z.enum(GUARDIAN_RELATIONSHIPS, { error: "Select the relationship." }),
    verification_method: z.enum(GUARDIAN_VERIFICATION_METHODS, { error: "Select the documents you checked." }),
    // The staff member confirms they saw the documents. Copies are not kept.
    documents_checked: z.literal(true, { error: "Confirm that you checked the documents." }),
  })
  .strict();
export type SmsGuardianInput = z.infer<typeof SmsGuardianPayload>;

// Mirrors public.patient_is_minor: flagged as a minor, or under 18 on `on`
// when the date of birth is known. `on` and the date of birth are YYYY-MM-DD.
export function isMinorOn(isMinor: boolean | null | undefined, dateOfBirth: string | null | undefined, on: string): boolean {
  if (isMinor) return true;
  if (!dateOfBirth) return false;
  const [y, m, d] = on.split("-").map(Number) as [number, number, number];
  // As Postgres's date - interval '18 years': 29 February becomes 28 February.
  const lastDay = new Date(Date.UTC(y - 18, m, 0)).getUTCDate();
  const eighteenth = new Date(Date.UTC(y - 18, m - 1, Math.min(d, lastDay))).toISOString().slice(0, 10);
  return dateOfBirth > eighteenth;
}

// Today's date in the practice's time zone, YYYY-MM-DD.
export function practiceToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(now);
}
