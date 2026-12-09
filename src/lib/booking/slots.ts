// Free-time calculation for in-person booking. Pure: no I/O, no clock reads
// except the `now` the caller passes, so it is unit-tested directly.
//
// The rules mirror book_appointment() in the booking migration, which re-checks
// every booking in the database:
//   * a slot lies wholly inside one consulting window of its weekday;
//   * slots step by the appointment's duration from the window's opening time;
//   * no slot on a closed day;
//   * no slot overlapping a booked appointment (one doctor, all rooms);
//   * a slot starts at least MIN_NOTICE_MINUTES from now and within the horizon.

export const PRACTICE_TIME_ZONE = "Africa/Johannesburg";
// South Africa keeps UTC+02:00 all year (no daylight saving), so local wall
// time converts to an instant with a fixed offset. The database uses the
// Africa/Johannesburg zone itself, and the two agree.
const SAST_OFFSET_MINUTES = 120;

export const BOOKING_RULES = {
  minNoticeMinutes: 120,
  horizonDays: 60,
  maxDaysPerRequest: 42,
} as const;

export type HoursWindow = { isoWeekday: number; opensAt: string; closesAt: string };
export type ClosedRange = { startsOn: string; endsOn: string };
export type BusyInterval = { startsAt: string | Date; endsAt: string | Date };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// "2026-12-14" -> [2026, 12, 14]. Callers pass validated YYYY-MM-DD strings.
function ymd(date: string): [number, number, number] {
  return [Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))];
}

export function isLocalDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = ymd(value);
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

function parseClock(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5) || 0);
}

// Instant for a practice-local date at `minutes` past local midnight.
export function localInstant(date: string, minutes: number): Date {
  const [y, m, d] = ymd(date);
  return new Date(Date.UTC(y, m - 1, d, 0, minutes - SAST_OFFSET_MINUTES));
}

// Practice-local calendar date of an instant.
export function localDateOf(instant: Date): string {
  return new Date(instant.getTime() + SAST_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = ymd(date);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const utc = (v: string) => {
    const [y, m, d] = ymd(v);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((utc(to) - utc(from)) / 86_400_000);
}

// ISO weekday: 1 = Monday ... 7 = Sunday.
export function isoWeekday(date: string): number {
  const [y, m, d] = ymd(date);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 ? 7 : day;
}

export type SlotInput = {
  from: string; // first practice-local date, inclusive
  to: string; // last practice-local date, inclusive
  durationMinutes: number;
  windows: HoursWindow[];
  closures: ClosedRange[];
  busy: BusyInterval[];
  now: Date;
  minNoticeMinutes?: number;
  horizonDays?: number;
};

// Map of practice-local date -> ISO start instants of free slots, for every
// date in the range (an empty list for a date with nothing free).
export function computeSlots(input: SlotInput): Record<string, string[]> {
  const minNotice = input.minNoticeMinutes ?? BOOKING_RULES.minNoticeMinutes;
  const horizon = input.horizonDays ?? BOOKING_RULES.horizonDays;
  const earliest = input.now.getTime() + minNotice * 60_000;
  const lastDate = addDays(localDateOf(input.now), horizon);
  const duration = input.durationMinutes;
  const busy = input.busy.map((b) => ({
    start: new Date(b.startsAt).getTime(),
    end: new Date(b.endsAt).getTime(),
  }));

  const out: Record<string, string[]> = {};
  const span = daysBetween(input.from, input.to);
  for (let i = 0; i <= span; i++) {
    const date = addDays(input.from, i);
    const free: string[] = [];
    out[date] = free;
    if (date > lastDate) continue;
    if (input.closures.some((c) => date >= c.startsOn && date <= c.endsOn)) continue;

    const weekday = isoWeekday(date);
    const seen = new Set<number>();
    const windows = input.windows
      .filter((w) => w.isoWeekday === weekday)
      .sort((a, b) => parseClock(a.opensAt) - parseClock(b.opensAt));
    for (const w of windows) {
      const opens = parseClock(w.opensAt);
      const closes = parseClock(w.closesAt);
      for (let start = opens; start + duration <= closes; start += duration) {
        const startMs = localInstant(date, start).getTime();
        const endMs = startMs + duration * 60_000;
        if (startMs < earliest || seen.has(startMs)) continue;
        if (busy.some((b) => b.start < endMs && b.end > startMs)) continue;
        seen.add(startMs);
        free.push(new Date(startMs).toISOString());
      }
    }
    free.sort();
  }
  return out;
}

const timeFormat = new Intl.DateTimeFormat("en-ZA", {
  timeZone: PRACTICE_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateFormat = new Intl.DateTimeFormat("en-ZA", {
  timeZone: PRACTICE_TIME_ZONE,
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const shortDateFormat = new Intl.DateTimeFormat("en-ZA", {
  timeZone: PRACTICE_TIME_ZONE,
  weekday: "short",
  day: "numeric",
  month: "short",
});

export const formatTime = (instant: string | Date) => timeFormat.format(new Date(instant));
export const formatDate = (instant: string | Date) => dateFormat.format(new Date(instant));
export const formatShortDate = (instant: string | Date) => shortDateFormat.format(new Date(instant));
