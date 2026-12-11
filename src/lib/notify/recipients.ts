// Who a campaign goes to, and why everyone else does not.
//
// Every candidate row ends in exactly one bucket: eligible, or one of the
// exclusion reasons below. Nothing is silently dropped or truncated: the
// counts add up to the rows considered, and the person approving sees them.
//
//   invalid              not a parseable phone number
//   not_mobile           a landline: cannot receive SMS
//   unsupported_country  outside the countries DTM accepts
//   no_sms_rate          a supported country without a configured credit rate
//   duplicate            same number already in this campaign
//   opted_out            the number replied STOP / Zoom Connect opt-out / reception
//   preference_off       the patient turned this kind of SMS off
//   too_long             the personalised text exceeds 6 SMS parts
//
// Minors: announcements are service messages about the practice and go to
// the number on the file (deduplicated per number). That number is not
// assumed to be a guardian's: relationship messages (birthdays) go to a
// minor only through a verified guardian contact (due_birthday_patients).
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseMobile } from "@/lib/notify/phone";
import { fillTemplate, firstNameOf, smsLength, type TemplateField } from "@/lib/notify/sms-text";
import { addDays, formatDate, formatTime, localInstant } from "@/lib/booking/slots";

export const MAX_PASTED_NUMBERS = 50;

export const EXCLUSION_REASONS = [
  "unavailable",
  "no_guardian",
  "invalid",
  "not_mobile",
  "unsupported_country",
  "no_sms_rate",
  "duplicate",
  "opted_out",
  "preference_off",
  "too_long",
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export type CandidateRow = {
  exclusion?: "unavailable" | "no_guardian";
  phone: string | null;
  patientId: string | null;
  values: Partial<Record<TemplateField, string>>;
  // false when the patient's preference says no SMS of this kind.
  allowed: boolean;
};
export type ResolvedRecipient = { e164: string; country: string; body: string; segments: number; patient_id: string | null };
export type Resolution = {
  considered: number;
  eligible: ResolvedRecipient[];
  excluded: Record<ExclusionReason, number>;
  segmentTotal: number;
  estimatedCredits: number;
};

export function buildRecipients(
  rows: CandidateRow[],
  template: string,
  creditRates: Record<string, number>,
  optedOut: ReadonlySet<string>
): Resolution {
  const excluded = Object.fromEntries(EXCLUSION_REASONS.map((r) => [r, 0])) as Record<ExclusionReason, number>;
  const seen = new Set<string>();
  const eligible: ResolvedRecipient[] = [];
  let segmentTotal = 0;
  let estimatedCredits = 0;
  for (const row of rows) {
    if (row.exclusion) { excluded[row.exclusion]++; continue; }
    const parsed = parseMobile(row.phone);
    if (!parsed.ok) {
      excluded[parsed.problem === "empty" ? "invalid" : parsed.problem]++;
      continue;
    }
    const { e164, country } = parsed.value;
    const rate = creditRates[country];
    if (typeof rate !== "number" || !(rate > 0)) {
      excluded.no_sms_rate++;
      continue;
    }
    if (seen.has(e164)) {
      excluded.duplicate++;
      continue;
    }
    if (optedOut.has(e164)) {
      excluded.opted_out++;
      continue;
    }
    if (!row.allowed) {
      excluded.preference_off++;
      continue;
    }
    const body = fillTemplate(template, row.values);
    const segments = smsLength(body).parts;
    if (segments < 1 || segments > 6) {
      excluded.too_long++;
      continue;
    }
    seen.add(e164);
    segmentTotal += segments;
    estimatedCredits += segments * rate;
    eligible.push({ e164, country, body, segments, patient_id: row.patientId });
  }
  return { considered: rows.length, eligible, excluded, segmentTotal, estimatedCredits };
}

export type Audience =
  | { audience: "registered_patients"; patientIds: string[] }
  | { audience: "active_patients" }
  | { audience: "registered_between"; from: string; to: string }
  | { audience: "appointments_on_date"; date: string }
  | { audience: "appointments_in_closure"; closureId: string }
  | { audience: "selected_numbers"; numbers: string };

type ApptRow = {
  patient_name: string;
  patient_phone: string;
  patient_id: string | null;
  starts_at: string;
  reference: string;
  booking_locations: { name: string } | null;
};

async function appointmentRows(
  user: SupabaseClient,
  admin: SupabaseClient,
  fromIso: string,
  toIso: string,
  locationId: string | null
): Promise<CandidateRow[]> {
  const rows: ApptRow[] = [];
  for (let from = 0; ; from += 1000) {
    let q = user
      .from("appointments")
      .select("patient_name, patient_phone, patient_id, starts_at, reference, booking_locations(name)")
      .eq("status", "booked")
      .gte("starts_at", fromIso)
      .lt("starts_at", toIso)
      .order("starts_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (locationId) q = q.eq("location_id", locationId);
    const { data, error } = await q;
    if (error) throw new Error(`appointments_unavailable: ${error.code}`);
    rows.push(...((data ?? []) as unknown as ApptRow[]));
    if (!data || data.length < 1000) break;
  }
  // Appointment messages are about the patient's own booking: the
  // sms_appointments preference applies to linked files.
  const ids = [...new Set(rows.map((r) => r.patient_id).filter((x): x is string => !!x))];
  const off = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await admin
      .from("patient_communication_preferences")
      .select("patient_id")
      .in("patient_id", ids.slice(i, i + 500))
      .eq("sms_appointments", false);
    if (error) throw new Error(`preferences_unavailable: ${error.code}`);
    for (const p of data ?? []) off.add(p.patient_id as string);
  }
  return rows.map((a) => ({
    phone: a.patient_phone,
    patientId: a.patient_id,
    allowed: !a.patient_id || !off.has(a.patient_id),
    values: {
      first_name: firstNameOf(a.patient_name),
      date: formatDate(a.starts_at),
      time: formatTime(a.starts_at),
      rooms: a.booking_locations?.name ?? "",
      reference: a.reference,
    },
  }));
}

// Loads the audience. `user` reads under the caller's session (RLS); `admin`
// reads the server-only lists (announcement recipients, opt-outs).
export async function loadAudience(
  user: SupabaseClient,
  admin: SupabaseClient,
  input: Audience
): Promise<{ rows: CandidateRow[]; params: Record<string, string> }> {
  if (input.audience === "registered_patients") {
    const { data, error } = await admin.rpc("registered_sms_contacts", { p_ids: input.patientIds });
    if (error || data?.length !== input.patientIds.length) throw new Error("registered_contacts_unavailable");
    type Contact = { patient_id: string; first_names: string | null; phone: string | null; allowed: boolean; exclusion: "unavailable" | "no_guardian" | null };
    const rows = (data as Contact[]).map(p => ({
      phone: p.phone, patientId: p.patient_id, allowed: p.allowed, exclusion: p.exclusion ?? undefined,
      values: { first_name: firstNameOf(p.first_names ?? "") },
    }));
    return { rows, params: {} };
  }
  if (input.audience === "active_patients" || input.audience === "registered_between") {
    // Registration windows are practice-local days, inclusive at both ends.
    const window = input.audience === "registered_between"
      ? { p_from: localInstant(input.from, 0).toISOString(), p_to: localInstant(addDays(input.to, 1), 0).toISOString() }
      : null;
    const rows: CandidateRow[] = [];
    let after: string | null = null;
    for (;;) {
      const { data, error } = window
        ? await admin.rpc("registration_window_recipients", { ...window, p_after: after, p_limit: 1000 })
        : await admin.rpc("announcement_recipients", { p_after: after, p_limit: 1000 });
      if (error) throw new Error(`patients_unavailable: ${error.code}`);
      const page = (data ?? []) as { patient_id: string; first_names: string; phone: string; sms_announcements: boolean }[];
      for (const p of page) {
        rows.push({ phone: p.phone, patientId: p.patient_id, allowed: p.sms_announcements, values: { first_name: firstNameOf(p.first_names) } });
      }
      if (page.length < 1000) break;
      after = page[page.length - 1]!.patient_id;
    }
    return { rows, params: input.audience === "registered_between" ? { registered_from: input.from, registered_to: input.to } : {} };
  }
  if (input.audience === "appointments_on_date") {
    const rows = await appointmentRows(
      user,
      admin,
      localInstant(input.date, 0).toISOString(),
      localInstant(addDays(input.date, 1), 0).toISOString(),
      null
    );
    return { rows, params: { date: input.date } };
  }
  if (input.audience === "appointments_in_closure") {
    const { data, error } = await user
      .from("practice_closures")
      .select("id, starts_on, ends_on, location_id")
      .eq("id", input.closureId)
      .maybeSingle();
    if (error) throw new Error(`closure_unavailable: ${error.code}`);
    if (!data) throw new Error("closure_not_found");
    const rows = await appointmentRows(
      user,
      admin,
      localInstant(data.starts_on as string, 0).toISOString(),
      localInstant(addDays(data.ends_on as string, 1), 0).toISOString(),
      (data.location_id as string | null) ?? null
    );
    return { rows, params: { closure_id: data.id as string, starts_on: data.starts_on as string, ends_on: data.ends_on as string } };
  }
  const lines = input.numbers.split(/[\n,;]+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > MAX_PASTED_NUMBERS) throw new Error("too_many_pasted_numbers");
  return { rows: lines.map((phone) => ({ phone, patientId: null, allowed: true, values: {} })), params: {} };
}

export async function loadOptOuts(admin: SupabaseClient): Promise<Set<string>> {
  const out = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("sms_opt_outs").select("phone_e164").order("phone_e164").range(from, from + 999);
    if (error) throw new Error(`opt_outs_unavailable: ${error.code}`);
    for (const r of data ?? []) out.add(r.phone_e164 as string);
    if (!data || data.length < 1000) break;
  }
  return out;
}
