// South African cellphone numbers, as typed by patients and as stored on
// patient files ("082 123 4567", "+27 82 123 4567", "0027821234567"), turned
// into the E.164 form Zoom Connect sends to (+27821234567).
//
// Only cellphones (06x, 07x, 08x) are accepted: a landline cannot receive the
// SMS confirmation.
const SA_MOBILE = /^\+27[6-8]\d{8}$/;

export function normalizeSaMobile(input: string | null | undefined): string | null {
  if (!input) return null;
  let digits = input.trim().replace(/[\s().-]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `27${digits.slice(1)}`;
  if (!/^\d+$/.test(digits)) return null;
  const e164 = `+${digits}`;
  return SA_MOBILE.test(e164) ? e164 : null;
}

// "+27821234567" -> "082 123 4567"
export function formatSaMobile(e164: string): string {
  if (!SA_MOBILE.test(e164)) return e164;
  const local = `0${e164.slice(3)}`;
  return `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`;
}
