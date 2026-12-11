import { z } from "zod";
import { offsetDateTime } from "@/lib/validation/datetime";
import { parseMobile } from "@/lib/notify/phone";
import { daysBetween, isLocalDate, localDateOf } from "@/lib/booking/slots";

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(60);
const localDate = z.string().refine(isLocalDate, "Use a date like 2026-12-08.");

export const AvailabilityQuery = z.object({
  location: slug,
  type: slug,
  from: localDate,
  to: localDate,
});

export const BookAppointmentPayload = z.object({
  location: slug,
  type: slug,
  startsAt: offsetDateTime(),
  name: z.string().trim().min(2, "Please enter your full name.").max(120),
  phone: z
    .string()
    .trim()
    .max(40)
    .transform((v, ctx) => {
      const r = parseMobile(v);
      if (!r.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            r.problem === "not_mobile"
              ? "Please enter a cellphone number: a landline cannot receive the SMS."
              : r.problem === "unsupported_country"
                ? "Please enter a cellphone number from South Africa or a neighbouring country."
                : "Please enter a cellphone number, e.g. 082 123 4567.",
        });
        return z.NEVER;
      }
      return r.value.e164;
    }),
  email: z
    .string()
    .trim()
    .max(254)
    .email("Please check your email address.")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  existingPatient: z.boolean(),
  consent: z.literal(true, { error: "Please agree so we can confirm by SMS." }),
  // Honeypot: real people never see or fill this field.
  website: z.string().max(0).optional(),
});

const manageToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const ManageTokenPayload = z.object({ token: manageToken });
export const ManageReschedulePayload = z.object({ token: manageToken, startsAt: offsetDateTime() });

export const RescheduleAppointmentPayload = z.object({
  startsAt: offsetDateTime(),
  reason: z.string().trim().max(300).optional(),
  notifyPatient: z.boolean().default(true),
});

export const CancelAppointmentPayload = z.object({
  reason: z.string().trim().max(300).optional(),
  notifyPatient: z.boolean().default(true),
});

export const ClosurePayload = z
  .object({
    startsOn: localDate,
    endsOn: localDate,
    locationId: z.guid().nullable(),
    reason: z.string().trim().min(2, "Give a short reason, e.g. Theatre day.").max(200),
  })
  .refine((v) => v.endsOn >= v.startsOn, { message: "The end date is before the start date.", path: ["endsOn"] });

const uuid = z.string().uuid();

// Campaign = resolve -> preview -> create (draft snapshot) -> doctor approves.
export const CampaignPayload = z
  .object({
    audience: z.enum(["appointments_on_date", "appointments_in_closure", "active_patients", "selected_numbers", "registered_patients", "registered_between"]),
    patientIds: z.array(uuid).min(1).max(50).refine(ids => new Set(ids).size === ids.length, "Choose each patient once.").optional(),
    date: localDate.optional(),
    closureId: uuid.optional(),
    numbers: z.string().max(4_000).optional(),
    registeredFrom: localDate.optional(),
    registeredTo: localDate.optional(),
    message: z.string().trim().min(1, "Write a message.").max(918, "Keep the message under 918 characters (6 SMS parts)."),
    dryRun: z.boolean(),
  })
  .refine(v => v.audience !== "registered_patients" || !/\{(?!first_name\})[^{}]+\}/.test(v.message), {
    message: "Only {first_name} is available for registered patients.", path: ["message"],
  })
  .refine(v => v.audience !== "registered_between" || !/\{(?!first_name\})[^{}]+\}/.test(v.message), {
    message: "Only {first_name} is available for this audience.", path: ["message"],
  })
  .refine(v => v.audience === "registered_between"
    ? !!v.registeredFrom && !!v.registeredTo
    : v.registeredFrom === undefined && v.registeredTo === undefined, {
    message: "Choose the first and last registration dates.", path: ["registeredFrom"],
  })
  .refine(v => !v.registeredFrom || !v.registeredTo || v.registeredFrom <= v.registeredTo, {
    message: "The last date is before the first date.", path: ["registeredTo"],
  })
  .refine(v => !v.registeredTo || v.registeredTo <= localDateOf(new Date()), {
    message: "Registration dates cannot be in the future.", path: ["registeredTo"],
  })
  .refine(v => !v.registeredFrom || !v.registeredTo || daysBetween(v.registeredFrom, v.registeredTo) <= 366, {
    message: "Choose a range of at most one year.", path: ["registeredFrom"],
  })
  .refine(v => (v.audience === "registered_patients") === !!v.patientIds, { message: "Choose between one and 50 patients.", path: ["patientIds"] })
  .refine((v) => v.audience !== "appointments_on_date" || !!v.date, { message: "Choose a date.", path: ["date"] })
  .refine((v) => v.audience !== "appointments_in_closure" || !!v.closureId, { message: "Choose a closure.", path: ["closureId"] })
  .refine((v) => v.audience !== "selected_numbers" || !!v.numbers?.trim(), {
    message: "Paste at least one cellphone number.",
    path: ["numbers"],
  });

export const ApproveCampaignPayload = z.object({
  snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/),
  recipientCount: z.number().int().nonnegative(),
  segmentTotal: z.number().int().nonnegative(),
  estimatedCredits: z.number().nonnegative(),
  scheduledFor: offsetDateTime().optional(),
});

export const ResolveDispatchPayload = z.object({ resolution: z.enum(["requeue", "mark_failed"]) });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const MessagingSettingsPayload = z
  .object({
    sms_enabled: z.boolean(),
    credit_rates: z.record(z.string().regex(/^[A-Z]{2}$/), z.number().positive().max(20)),
    daily_credit_limit: z.number().nonnegative().max(1_000_000),
    monthly_credit_limit: z.number().nonnegative().max(10_000_000),
    max_campaign_credits: z.number().nonnegative().max(1_000_000),
    low_credit_threshold: z.number().nonnegative().max(1_000_000),
    max_campaign_recipients: z.number().int().min(1).max(20_000),
    public_confirmations_per_day: z.number().int().nonnegative().max(10_000),
    confirmations_per_number_per_day: z.number().int().nonnegative().max(20),
    birthday_enabled: z.boolean(),
    birthday_send_time: hhmm,
    birthday_template: z.string().trim().min(1).max(459),
    birthday_leap_policy: z.enum(["feb28", "mar1"]),
    birthday_minor_policy: z.enum(["guardian", "skip"]),
    reminders_enabled: z.boolean(),
    reminder_offsets_minutes: z.array(z.number().int().min(60).max(10_080)).min(1).max(2),
    confirmations_enabled: z.boolean(),
  })
  .partial()
  .strict();
