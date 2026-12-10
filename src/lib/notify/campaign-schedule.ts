// When a campaign may start, as approve_sms_campaign enforces it: no later
// than 18:00 practice time (Africa/Johannesburg, UTC+02:00 all year) and
// within 90 days. Client-safe: the approval form uses these.
import { addDays, localDateOf } from "@/lib/booking/slots";

export const CAMPAIGN_LATEST_START = "18:00";
const DEFAULT_START = "08:00";
const MAX_DAYS_AHEAD = 90;
const LOCAL_INPUT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;

/** Practice wall-clock time of an instant, as "HH:mm:ss.sss". */
function localTimeOf(instant: Date): string {
  return new Date(instant.getTime() + 120 * 60_000).toISOString().slice(11, 23);
}

/** Whether a campaign approved at `now` may start straight away. */
export function canStartNow(now: Date): boolean {
  return localTimeOf(now) <= `${CAMPAIGN_LATEST_START}:00.000`;
}

/** The suggested later start, as a datetime-local value: 08:00 today if that is still ahead, else 08:00 tomorrow. */
export function defaultLaterStart(now: Date): string {
  const today = localDateOf(now);
  const day = localTimeOf(now) < `${DEFAULT_START}:00.000` ? today : addDays(today, 1);
  return `${day}T${DEFAULT_START}`;
}

/** The datetime-local input's bounds (practice time). */
export function laterStartBounds(now: Date): { min: string; max: string } {
  const today = localDateOf(now);
  return { min: `${today}T00:00`, max: `${addDays(today, MAX_DAYS_AHEAD)}T${CAMPAIGN_LATEST_START}` };
}

/**
 * Checks a datetime-local value (practice time) and turns it into the
 * ISO 8601 instant the approval API takes. Returns a message the doctor can
 * act on when the time cannot be used.
 */
export function campaignStart(local: string, now: Date): { ok: true; iso: string } | { ok: false; message: string } {
  const m = LOCAL_INPUT.exec(local);
  const [date, time] = [m?.[1], m?.[2]];
  if (!date || !time) return { ok: false, message: "Choose the date and time to start sending." };
  const iso = `${date}T${time}:00+02:00`;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return { ok: false, message: "Choose the date and time to start sending." };
  if (time > CAMPAIGN_LATEST_START) {
    return { ok: false, message: `Choose a start time no later than ${CAMPAIGN_LATEST_START}, so the campaign finishes the same day.` };
  }
  if (at <= now.getTime()) return { ok: false, message: "Choose a time that is still to come." };
  if (at > now.getTime() + MAX_DAYS_AHEAD * 86_400_000) return { ok: false, message: "Choose a time within the next 90 days." };
  return { ok: true, iso };
}

/** "Fri, 11 Dec 2026, 08:00" for a datetime-local value (practice time). */
export function describeLocalStart(local: string): string {
  const at = new Date(`${local}:00+02:00`);
  return new Intl.DateTimeFormat("en-ZA", {
    weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
    hour12: false, timeZone: "Africa/Johannesburg",
  }).format(at);
}
