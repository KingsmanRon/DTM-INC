// Referral payloads and labels: import-safe from client components and routes.
// The database re-checks every field (referrals table constraints); these
// schemas give the form a clear message first.
import { z } from "zod";
import { offsetDateTime } from "@/lib/validation/datetime";
import { parseMobile } from "@/lib/notify/phone";

export const REFERRAL_STATUSES = [
  "received",
  "under_review",
  "awaiting_information",
  "accepted",
  "declined",
  "appointment_booked",
  "completed",
] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

export const STATUS_LABEL: Record<ReferralStatus, string> = {
  received: "Received",
  under_review: "Under review",
  awaiting_information: "Awaiting information",
  accepted: "Accepted",
  declined: "Declined",
  appointment_booked: "Appointment booked",
  completed: "Completed",
};

export const LINK_LABEL: Record<string, string> = {
  unlinked: "Not linked",
  awaiting_onboarding: "Awaiting onboarding",
  linked: "Linked to patient file",
};

export const SOURCE_LABEL: Record<string, string> = {
  reception_phone: "Phoned in",
  reception_email: "Emailed",
  reception_in_person: "Handed in",
  referrer_intake: "Referrer link",
  access: "ACCESS",
};

// Mirrors referral_transition_allowed(): the UI only offers what the
// database will accept. Booking moves accepted → appointment_booked through
// its own function; it is not a transition reception picks.
export const NEXT_STATUSES: Record<ReferralStatus, ReferralStatus[]> = {
  received: ["under_review", "awaiting_information", "accepted", "declined"],
  under_review: ["awaiting_information", "accepted", "declined"],
  awaiting_information: ["under_review", "accepted", "declined"],
  accepted: ["completed"],
  declined: [],
  appointment_booked: ["completed"],
  completed: [],
};

export const REFERRAL_DOCUMENT_MIME = ["application/pdf", "image/jpeg", "image/png", "image/heic", "image/webp"] as const;
export const MAX_REFERRAL_DOCUMENT_BYTES = 10 * 1024 * 1024;

const trimmed = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the date format YYYY-MM-DD.")
  .refine((v) => !Number.isNaN(Date.parse(v)) && v >= "1900-01-01" && v <= "2100-01-01", "Enter a real date.");
const optionalDate = z
  .union([isoDate, z.literal("")])
  .optional()
  .transform((v) => (v ? v : undefined));
const optionalMobile = z
  .string()
  .trim()
  .max(40)
  .optional()
  .transform((v, ctx) => {
    if (!v) return undefined;
    const r = parseMobile(v);
    if (!r.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Enter a cellphone number (South Africa or a neighbouring country)." });
      return z.NEVER;
    }
    return r.value.e164;
  });
const optionalEmail = z
  .union([z.string().trim().email().max(254), z.literal("")])
  .optional()
  .transform((v) => (v ? v.toLowerCase() : undefined));

// What the referral is about. Clinical content stays in DTM and never goes
// into an SMS.
const PatientAndReason = {
  patient_given_name: trimmed(200),
  patient_family_name: trimmed(200),
  patient_date_of_birth: optionalDate,
  patient_identifier: optionalText(100),
  patient_phone: optionalMobile,
  patient_email: optionalEmail,
  reason: optionalText(4000),
  requested_service: optionalText(120),
  urgency: z.enum(["routine", "soon", "urgent"]).default("routine"),
  referral_date: optionalDate,
};

// Reception records who referred; a referrer link carries it in the invitation.
export const ReferralFields = z
  .object({
    ...PatientAndReason,
    referrer_type: z.enum(["gp", "specialist", "self", "other"]).default("gp"),
    referrer_name: trimmed(200),
    referrer_practice: optionalText(200),
    referrer_phone: optionalText(40),
    referrer_email: optionalEmail,
  })
  .strict();
export type ReferralFieldsInput = z.input<typeof ReferralFields>;

export const IntakeFields = z.object(PatientAndReason).strict();

export const CreateReferralPayload = z
  .object({
    source: z.enum(["reception_phone", "reception_email", "reception_in_person"]),
    fields: ReferralFields,
  })
  .strict();

export const TransitionPayload = z
  .object({
    to: z.enum(REFERRAL_STATUSES),
    note: optionalText(1000),
  })
  .strict();

export const LinkPayload = z.union([
  z.object({ patientId: z.guid() }).strict(),
  z.object({ awaitingOnboarding: z.literal(true) }).strict(),
]);

export const BookReferralPayload = z
  .object({
    location: z.string().trim().min(1).max(80),
    type: z.string().trim().min(1).max(80),
    startsAt: offsetDateTime(),
    phone: optionalMobile,
    email: optionalEmail,
    sendSms: z.boolean().default(true),
  })
  .strict();

export const UploadIntentPayload = z
  .object({
    filename: z.string().trim().min(1).max(300),
    mime: z.enum(REFERRAL_DOCUMENT_MIME),
    size: z.number().int().min(1).max(MAX_REFERRAL_DOCUMENT_BYTES),
  })
  .strict();

export const FinalizeUploadPayload = z
  .object({
    intentId: z.string().uuid(),
    storageKey: z.string().min(1).max(300),
  })
  .strict();

export const ReviewDocumentPayload = z.object({ decision: z.enum(["release", "reject"]) }).strict();

export const IssueInvitationPayload = z
  .object({
    referrerName: z.string().trim().min(2).max(200),
    referrerPractice: optionalText(200),
    referrerType: z.enum(["gp", "specialist", "other"]).default("gp"),
    referrerEmail: optionalEmail,
    referrerPhone: optionalMobile,
    maxUses: z.number().int().min(1).max(50).default(1),
    validDays: z.number().int().min(1).max(30).default(14),
  })
  .strict();

// A referrer token: 32 random bytes, base64url. Travels in the URL fragment
// and request bodies only.
export const REFERRER_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const Token = z.string().regex(REFERRER_TOKEN);

export const IntakeTokenPayload = z.object({ token: Token }).strict();
export const IntakeSubmitPayload = z.object({ token: Token, fields: IntakeFields }).strict();
export const IntakeUploadPayload = UploadIntentPayload.extend({ token: Token, referralId: z.string().uuid() }).strict();
export const IntakeFinalizePayload = FinalizeUploadPayload.extend({ token: Token }).strict();
