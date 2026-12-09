// Phone numbers for SMS: parse what patients and reception type, keep only
// valid mobile numbers, return E.164 and the ISO country.
//
// Accepted countries: South Africa and the neighbouring countries patients
// commonly travel from. Whether a country can actually *receive* SMS from the
// practice is a separate, configurable decision (messaging_settings.credit_rates
// in the database): a valid Zimbabwean number can book, but gets no SMS until
// the doctor adds a ZW credit rate.
//
// Uses libphonenumber-js's full metadata so landlines are told apart from
// mobiles: a landline cannot receive an SMS.
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";

export const SUPPORTED_PHONE_COUNTRIES = ["ZA", "BW", "LS", "SZ", "NA", "ZW", "MZ"] as const;
export type SupportedCountry = (typeof SUPPORTED_PHONE_COUNTRIES)[number];

export type ParsedMobile = { e164: string; country: SupportedCountry };
export type PhoneProblem = "empty" | "invalid" | "not_mobile" | "unsupported_country";

export function parseMobile(
  input: string | null | undefined,
  defaultCountry: CountryCode = "ZA"
): { ok: true; value: ParsedMobile } | { ok: false; problem: PhoneProblem } {
  const raw = (input ?? "").trim();
  if (!raw) return { ok: false, problem: "empty" };
  // "0027..." is how some South Africans write the international prefix.
  const cleaned = raw.startsWith("00") ? `+${raw.slice(2)}` : raw;
  const parsed = parsePhoneNumberFromString(cleaned, defaultCountry);
  if (!parsed || !parsed.isValid()) return { ok: false, problem: "invalid" };
  const type = parsed.getType();
  if (type !== "MOBILE" && type !== "FIXED_LINE_OR_MOBILE") return { ok: false, problem: "not_mobile" };
  const country = parsed.country;
  if (!country || !(SUPPORTED_PHONE_COUNTRIES as readonly string[]).includes(country)) {
    return { ok: false, problem: "unsupported_country" };
  }
  return { ok: true, value: { e164: parsed.number, country: country as SupportedCountry } };
}

export function normalizeMobile(input: string | null | undefined): string | null {
  const r = parseMobile(input);
  return r.ok ? r.value.e164 : null;
}

// "+27821234567" -> "082 123 4567"; other countries in international format.
export function formatMobile(e164: string): string {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return e164;
  return parsed.country === "ZA" ? parsed.formatNational() : parsed.formatInternational();
}

// Last three digits only, for screens and logs that must not show the number.
export function maskPhone(e164: string): string {
  return e164.length > 4 ? `${"•".repeat(Math.max(0, e164.length - 3))}${e164.slice(-3)}` : "•••";
}
