import { z } from "zod";
import { normalizeSaMobile } from "@/lib/booking/phone";
import { isLocalDate } from "@/lib/booking/slots";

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
  startsAt: z.string().datetime({ offset: true }),
  name: z.string().trim().min(2, "Please enter your full name.").max(120),
  phone: z
    .string()
    .trim()
    .transform((v, ctx) => {
      const e164 = normalizeSaMobile(v);
      if (!e164) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Please enter a South African cellphone number, e.g. 082 123 4567." });
        return z.NEVER;
      }
      return e164;
    }),
  email: z
    .string()
    .trim()
    .max(254)
    .email("Please check your email address.")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  existingPatient: z.boolean(),
  consent: z.literal(true, { errorMap: () => ({ message: "Please agree so we can confirm by SMS." }) }),
  // Honeypot: real people never see or fill this field.
  website: z.string().max(0).optional(),
});

export const CancelAppointmentPayload = z.object({
  reason: z.string().trim().max(300).optional(),
  notifyPatient: z.boolean().default(true),
});

export const ClosurePayload = z
  .object({
    startsOn: localDate,
    endsOn: localDate,
    locationId: z.string().uuid().nullable(),
    reason: z.string().trim().min(2, "Give a short reason, e.g. Theatre day.").max(200),
  })
  .refine((v) => v.endsOn >= v.startsOn, { message: "The end date is before the start date.", path: ["endsOn"] });

export const SmsAudience = z.enum(["appointments_on_date", "active_patients", "custom_numbers"]);

export const SmsBroadcastPayload = z
  .object({
    audience: SmsAudience,
    date: localDate.optional(),
    numbers: z.string().max(40_000).optional(),
    message: z.string().trim().min(1, "Write a message.").max(918, "Keep the message under 918 characters (6 SMS parts)."),
    dryRun: z.boolean(),
    // On a real send, the count the person confirmed: refused if the audience
    // changed in between.
    expectedRecipients: z.number().int().nonnegative().optional(),
  })
  .refine((v) => v.audience !== "appointments_on_date" || !!v.date, { message: "Choose a date.", path: ["date"] })
  .refine((v) => v.audience !== "custom_numbers" || !!v.numbers?.trim(), {
    message: "Paste at least one cellphone number.",
    path: ["numbers"],
  });
