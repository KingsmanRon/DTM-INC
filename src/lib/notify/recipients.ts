// Who a bulk SMS goes to. Reads run under the caller's own session (RLS:
// doctor + staff), so this never sees more than the person sending could.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeSaMobile } from "@/lib/booking/phone";
import { addDays, formatDate, formatTime, localInstant } from "@/lib/booking/slots";
import { firstNameOf, type TemplateField } from "@/lib/notify/sms-text";

export const MAX_BULK_RECIPIENTS = 5_000;

export type Recipient = { number: string; values: Partial<Record<TemplateField, string>> };
export type RecipientList = { recipients: Recipient[]; invalid: number; duplicates: number };

type Audience =
  | { audience: "appointments_on_date"; date: string }
  | { audience: "active_patients" }
  | { audience: "custom_numbers"; numbers: string };

function collect(rows: { phone: string | null; values: Recipient["values"] }[]): RecipientList {
  const seen = new Set<string>();
  const recipients: Recipient[] = [];
  let invalid = 0;
  let duplicates = 0;
  for (const row of rows) {
    const number = normalizeSaMobile(row.phone);
    if (!number) {
      invalid++;
      continue;
    }
    if (seen.has(number)) {
      duplicates++;
      continue;
    }
    seen.add(number);
    recipients.push({ number, values: row.values });
  }
  return { recipients, invalid, duplicates };
}

export async function resolveRecipients(supabase: SupabaseClient, input: Audience): Promise<RecipientList> {
  if (input.audience === "appointments_on_date") {
    const { data, error } = await supabase
      .from("appointments")
      .select("patient_name, patient_phone, starts_at, reference, booking_locations(name)")
      .eq("status", "booked")
      .gte("starts_at", localInstant(input.date, 0).toISOString())
      .lt("starts_at", localInstant(addDays(input.date, 1), 0).toISOString())
      .order("starts_at", { ascending: true });
    if (error) throw new Error(`appointments_unavailable: ${error.message}`);
    return collect(
      (data ?? []).map((a) => ({
        phone: a.patient_phone as string,
        values: {
          first_name: firstNameOf(a.patient_name as string),
          date: formatDate(a.starts_at as string),
          time: formatTime(a.starts_at as string),
          rooms: (a.booking_locations as unknown as { name: string } | null)?.name ?? "",
          reference: a.reference as string,
        },
      }))
    );
  }

  if (input.audience === "active_patients") {
    const rows: { phone: string | null; values: Recipient["values"] }[] = [];
    const page = 1000;
    for (let from = 0; from < MAX_BULK_RECIPIENTS * 2; from += page) {
      const { data, error } = await supabase
        .from("patients")
        .select("first_names, phone")
        .eq("status", "active")
        .order("created_at", { ascending: true })
        .range(from, from + page - 1);
      if (error) throw new Error(`patients_unavailable: ${error.message}`);
      for (const p of data ?? []) {
        rows.push({ phone: p.phone as string, values: { first_name: firstNameOf(p.first_names as string) } });
      }
      if (!data || data.length < page) break;
    }
    return collect(rows);
  }

  const lines = input.numbers.split(/[\n,;]+/).map((l) => l.trim()).filter(Boolean);
  return collect(lines.map((phone) => ({ phone, values: { first_name: "there" } })));
}
