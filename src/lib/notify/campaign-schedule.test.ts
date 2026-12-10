import { describe, expect, it } from "vitest";
import { campaignStart, canStartNow, defaultLaterStart, describeLocalStart, laterStartBounds } from "@/lib/notify/campaign-schedule";

// Instants in UTC; the practice is two hours ahead (Africa/Johannesburg).
const at = (iso: string) => new Date(iso);

describe("canStartNow", () => {
  it("allows a start up to 18:00 practice time", () => {
    expect(canStartNow(at("2026-12-10T06:00:00Z"))).toBe(true); // 08:00
    expect(canStartNow(at("2026-12-10T16:00:00Z"))).toBe(true); // 18:00:00
  });
  it("refuses a start after 18:00 practice time", () => {
    expect(canStartNow(at("2026-12-10T16:00:00.001Z"))).toBe(false);
    expect(canStartNow(at("2026-12-10T16:00:01Z"))).toBe(false); // 18:00:01
    expect(canStartNow(at("2026-12-10T19:30:00Z"))).toBe(false); // 21:30
  });
});

describe("defaultLaterStart", () => {
  it("suggests 08:00 tomorrow once the morning has started", () => {
    expect(defaultLaterStart(at("2026-12-10T19:30:00Z"))).toBe("2026-12-11T08:00");
    expect(defaultLaterStart(at("2026-12-31T21:59:00Z"))).toBe("2027-01-01T08:00"); // 23:59 on 31 Dec
  });
  it("suggests 08:00 today before 08:00", () => {
    expect(defaultLaterStart(at("2026-12-10T22:30:00Z"))).toBe("2026-12-11T08:00"); // 00:30 on the 11th
    expect(defaultLaterStart(at("2026-12-10T04:00:00Z"))).toBe("2026-12-10T08:00"); // 06:00
  });
});

describe("campaignStart", () => {
  const now = at("2026-12-10T19:30:00Z"); // 21:30 practice time
  it("turns a practice-time choice into an instant with the +02:00 offset", () => {
    const r = campaignStart("2026-12-11T08:00", now);
    expect(r).toEqual({ ok: true, iso: "2026-12-11T08:00:00+02:00" });
    if (r.ok) expect(new Date(r.iso).toISOString()).toBe("2026-12-11T06:00:00.000Z");
  });
  it("accepts 18:00 and refuses anything later", () => {
    expect(campaignStart("2026-12-11T18:00", now).ok).toBe(true);
    const late = campaignStart("2026-12-11T18:01", now);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.message).toMatch(/no later than 18:00/);
  });
  it("refuses times already past, beyond 90 days, or missing", () => {
    expect(campaignStart("2026-12-10T09:00", now).ok).toBe(false);
    expect(campaignStart("2027-03-10T08:00", now).ok).toBe(true);
    expect(campaignStart("2027-03-11T08:00", now).ok).toBe(false);
    expect(campaignStart("", now).ok).toBe(false);
    expect(campaignStart("2026-12-11 08:00", now).ok).toBe(false);
  });
});

describe("laterStartBounds", () => {
  it("runs from today to 18:00 ninety days ahead", () => {
    expect(laterStartBounds(at("2026-12-10T19:30:00Z"))).toEqual({ min: "2026-12-10T00:00", max: "2027-03-10T18:00" });
  });
});

describe("describeLocalStart", () => {
  it("reads the choice back in practice time", () => {
    const text = describeLocalStart("2026-12-11T08:00");
    expect(text).toContain("11");
    expect(text).toContain("Dec");
    expect(text).toContain("08:00");
  });
});
