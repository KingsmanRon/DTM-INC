// SMS length and template helpers. Client-safe (used by the composer preview).
//
// GSM 03.38 text fits 160 characters in one SMS and 153 per part when split;
// anything outside that alphabet (emoji, curly quotes, many accents) switches
// the whole message to UCS-2: 70 characters, 67 per part. Zoom Connect bills
// per part, so the composer shows the count before sending.

const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENDED = "^{}\\[~]|€\f";

export type SmsLength = { encoding: "GSM-7" | "UCS-2"; units: number; parts: number };

export function smsLength(text: string): SmsLength {
  let units = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) units += 1;
    else if (GSM_EXTENDED.includes(ch)) units += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (!gsm) {
    // UCS-2 counts UTF-16 code units (an emoji is two).
    const u = text.length;
    return { encoding: "UCS-2", units: u, parts: u === 0 ? 0 : u <= 70 ? 1 : Math.ceil(u / 67) };
  }
  return { encoding: "GSM-7", units, parts: units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153) };
}

export const TEMPLATE_FIELDS = ["first_name", "date", "time", "rooms", "reference"] as const;
export type TemplateField = (typeof TEMPLATE_FIELDS)[number];

// Replace {first_name} etc. Unknown placeholders are left as typed so the
// preview shows the mistake; a missing value becomes an empty string and the
// leftover double spaces are tidied.
export function fillTemplate(template: string, values: Partial<Record<TemplateField, string>>): string {
  return template
    .replace(/\{(\w+)\}/g, (whole, key: string) =>
      (TEMPLATE_FIELDS as readonly string[]).includes(key) ? (values[key as TemplateField] ?? "") : whole
    )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([,.!?])/g, "$1")
    .trim();
}

// "THANDI grace" -> "Thandi"
export function firstNameOf(fullName: string | null | undefined): string {
  const first = (fullName ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first) return "";
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}
