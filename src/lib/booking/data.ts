// Server-side reads and writes for the public booking pages. These run with
// the service-role client because the patient has no session; every write and
// every appointment read goes through a booking function (see the booking
// migration), never the tables, and nothing here returns other patients' data.
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { PublicEnv } from "@/lib/env";
import {
  BOOKING_RULES,
  addDays,
  computeSlots,
  localDateOf,
  type ClosedRange,
  type HoursWindow,
} from "@/lib/booking/slots";

export type BookingLocation = {
  id: string;
  slug: string;
  name: string;
  address: string;
  phone: string | null;
};
export type AppointmentType = {
  id: string;
  slug: string;
  name: string;
  description: string;
  duration_minutes: number;
};

export const FALLBACK_PRACTICE_NAME = "Dr. Thomas Mtshali Inc.";

export function siteUrl(): string {
  return (PublicEnv.siteUrl || PublicEnv.appUrl).replace(/\/$/, "");
}

export function newManageToken(): { token: string; sha256: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, sha256: hashManageToken(token) };
}

export function hashManageToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isManageTokenShape(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

export async function getPracticeName(): Promise<string> {
  try {
    const { data } = await getSupabaseAdmin()
      .from("practice_settings")
      .select("practice_name")
      .eq("id", 1)
      .maybeSingle();
    return (data?.practice_name as string | undefined) || FALLBACK_PRACTICE_NAME;
  } catch {
    return FALLBACK_PRACTICE_NAME;
  }
}

export async function getBookableLocations(): Promise<BookingLocation[]> {
  const { data, error } = await getSupabaseAdmin()
    .from("booking_locations")
    .select("id, slug, name, address, phone")
    .eq("active", true)
    .order("display_order", { ascending: true });
  if (error) throw new Error(`booking_locations_unavailable: ${error.message}`);
  return (data ?? []) as BookingLocation[];
}

export async function getBookableTypes(): Promise<AppointmentType[]> {
  const { data, error } = await getSupabaseAdmin()
    .from("appointment_types")
    .select("id, slug, name, description, duration_minutes")
    .eq("active", true)
    .order("display_order", { ascending: true });
  if (error) throw new Error(`appointment_types_unavailable: ${error.message}`);
  return (data ?? []) as AppointmentType[];
}

export async function getLocation(slug: string): Promise<BookingLocation | null> {
  const all = await getBookableLocations();
  return all.find((l) => l.slug === slug) ?? null;
}

export async function getType(slug: string): Promise<AppointmentType | null> {
  const all = await getBookableTypes();
  return all.find((t) => t.slug === slug) ?? null;
}

// Free slots per practice-local date, from..to inclusive (clamped to
// BOOKING_RULES.maxDaysPerRequest days).
export async function getAvailability(args: {
  location: BookingLocation;
  type: AppointmentType;
  from: string;
  to: string;
  now?: Date;
}): Promise<Record<string, string[]>> {
  const now = args.now ?? new Date();
  const today = localDateOf(now);
  const from = args.from < today ? today : args.from;
  const maxTo = addDays(from, BOOKING_RULES.maxDaysPerRequest - 1);
  const to = args.to > maxTo ? maxTo : args.to;
  if (to < from) return {};

  const admin = getSupabaseAdmin();
  const [hours, closures, busy] = await Promise.all([
    admin
      .from("practice_hours")
      .select("iso_weekday, opens_at, closes_at")
      .eq("location_id", args.location.id),
    admin
      .from("practice_closures")
      .select("starts_on, ends_on, location_id")
      .lte("starts_on", to)
      .gte("ends_on", from),
    admin.rpc("booking_busy_intervals", {
      // A day either side covers appointments that straddle the range edges.
      p_from: new Date(`${addDays(from, -1)}T00:00:00Z`).toISOString(),
      p_to: new Date(`${addDays(to, 2)}T00:00:00Z`).toISOString(),
    }),
  ]);
  if (hours.error) throw new Error(`practice_hours_unavailable: ${hours.error.message}`);
  if (closures.error) throw new Error(`practice_closures_unavailable: ${closures.error.message}`);
  if (busy.error) throw new Error(`booking_busy_unavailable: ${busy.error.message}`);

  const windows: HoursWindow[] = (hours.data ?? []).map((h) => ({
    isoWeekday: h.iso_weekday as number,
    opensAt: h.opens_at as string,
    closesAt: h.closes_at as string,
  }));
  const closed: ClosedRange[] = (closures.data ?? [])
    .filter((c) => c.location_id === null || c.location_id === args.location.id)
    .map((c) => ({ startsOn: c.starts_on as string, endsOn: c.ends_on as string }));
  const busyRows = (busy.data ?? []) as { starts_at: string; ends_at: string }[];

  return computeSlots({
    from,
    to,
    durationMinutes: args.type.duration_minutes,
    windows,
    closures: closed,
    busy: busyRows.map((b) => ({ startsAt: b.starts_at, endsAt: b.ends_at })),
    now,
  });
}
