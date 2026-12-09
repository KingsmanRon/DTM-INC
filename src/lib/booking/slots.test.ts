import { describe, expect, it } from "vitest";
import { computeSlots, formatTime, isoWeekday, localDateOf, localInstant } from "@/lib/booking/slots";

// Monday 14 December 2026, practice weekday windows 08:00-13:00 and 14:00-16:00.
const MON = "2026-12-14";
const windows = [1, 2, 3, 4, 5].flatMap((d) => [
  { isoWeekday: d, opensAt: "08:00:00", closesAt: "13:00:00" },
  { isoWeekday: d, opensAt: "14:00:00", closesAt: "16:00:00" },
]);
const sunday = new Date("2026-12-13T08:00:00Z");

describe("time helpers", () => {
  it("converts practice-local wall time to UTC at +02:00", () => {
    expect(localInstant(MON, 8 * 60).toISOString()).toBe("2026-12-14T06:00:00.000Z");
    expect(localDateOf(new Date("2026-12-14T22:30:00Z"))).toBe("2026-12-15");
    expect(isoWeekday(MON)).toBe(1);
    expect(isoWeekday("2026-12-13")).toBe(7);
    expect(formatTime("2026-12-14T06:00:00Z")).toBe("08:00");
  });
});

describe("computeSlots", () => {
  it("steps by the duration inside each window and skips lunch", () => {
    const days = computeSlots({ from: MON, to: MON, durationMinutes: 30, windows, closures: [], busy: [], now: sunday });
    const times = (days[MON] ?? []).map(formatTime);
    expect(times[0]).toBe("08:00");
    expect(times).toContain("12:30");
    expect(times).not.toContain("13:00");
    expect(times).toContain("14:00");
    expect(times.at(-1)).toBe("15:30");
    expect(times).toHaveLength(14);
  });

  it("removes slots that overlap a booking of any length", () => {
    const busy = [{ startsAt: "2026-12-14T06:15:00Z", endsAt: "2026-12-14T06:30:00Z" }]; // 08:15-08:30
    const days = computeSlots({ from: MON, to: MON, durationMinutes: 30, windows, closures: [], busy, now: sunday });
    expect((days[MON] ?? []).map(formatTime)).not.toContain("08:00");
    expect((days[MON] ?? []).map(formatTime)).toContain("08:30");
  });

  it("closes blocked days and weekends", () => {
    const days = computeSlots({
      from: "2026-12-12",
      to: MON,
      durationMinutes: 15,
      windows,
      closures: [{ startsOn: MON, endsOn: MON }],
      busy: [],
      now: new Date("2026-12-11T08:00:00Z"),
    });
    expect(days["2026-12-12"]).toEqual([]);
    expect(days["2026-12-13"]).toEqual([]);
    expect(days[MON]).toEqual([]);
  });

  it("keeps the notice period and horizon", () => {
    const now = new Date("2026-12-14T07:10:00Z"); // 09:10 local
    const days = computeSlots({ from: MON, to: "2027-03-01", durationMinutes: 30, windows, closures: [], busy: [], now });
    expect((days[MON] ?? []).map(formatTime)[0]).toBe("11:30"); // 09:10 + 2h, next grid time
    expect(days["2027-03-01"]).toEqual([]); // beyond 60 days
  });
});
