import { describe, expect, it } from "vitest";
import { EXCLUSION_REASONS, buildRecipients, type CandidateRow } from "@/lib/notify/recipients";

const rates = { ZA: 1, BW: 2 };
const row = (phone: string | null, over: Partial<CandidateRow> = {}): CandidateRow => ({
  phone,
  patientId: null,
  values: { first_name: "Thandi" },
  allowed: true,
  ...over,
});

describe("buildRecipients", () => {
  it("puts every row in exactly one bucket: nothing is silently dropped", () => {
    const rows = [
      row("082 555 0001"), // eligible
      row("+27825550001"), // duplicate of the first
      row("not a number"), // invalid
      row(null), // invalid (empty)
      row("011 555 0001"), // landline
      row("+1 202 555 0123"), // unsupported country
      row("+263 71 234 5678"), // ZW: supported, but no credit rate configured
      row("082 555 0002"), // opted out
      row("082 555 0003", { allowed: false }), // preference off
      row("+267 71 123 456"), // BW eligible at 2 credits
    ];
    const r = buildRecipients(rows, "Hi {first_name}, the rooms are closed on Friday.", rates, new Set(["+27825550002"]));
    expect(r.considered).toBe(rows.length);
    expect(r.eligible.map((e) => e.e164)).toEqual(["+27825550001", "+26771123456"]);
    expect(r.excluded).toEqual({
      invalid: 2,
      unavailable: 0,
      no_guardian: 0,
      not_mobile: 1,
      unsupported_country: 1,
      no_sms_rate: 1,
      duplicate: 1,
      opted_out: 1,
      preference_off: 1,
      too_long: 0,
    });
    const total = r.eligible.length + EXCLUSION_REASONS.reduce((n, k) => n + r.excluded[k], 0);
    expect(total).toBe(r.considered);
    expect(r.segmentTotal).toBe(2);
    expect(r.estimatedCredits).toBe(3);
    expect(r.eligible[0]!.body).toBe("Hi Thandi, the rooms are closed on Friday.");
  });

  it("excludes messages longer than six parts instead of truncating them", () => {
    const r = buildRecipients([row("082 555 0001")], "x".repeat(153 * 6 + 1), rates, new Set());
    expect(r.eligible).toHaveLength(0);
    expect(r.excluded.too_long).toBe(1);
  });

  it("counts multi-part and UCS-2 messages per part", () => {
    const long = buildRecipients([row("082 555 0001")], "a".repeat(161), rates, new Set());
    expect(long.segmentTotal).toBe(2);
    const emoji = buildRecipients([row("082 555 0001")], "Happy birthday 🎉", rates, new Set());
    expect(emoji.eligible[0]!.segments).toBe(1);
  });

  it("patients who share one number (siblings on a parent's phone) get one message", () => {
    const r = buildRecipients(
      [row("082 555 0009", { patientId: "child-1" }), row("082 555 0009", { patientId: "child-2" })],
      "The rooms are closed.",
      rates,
      new Set()
    );
    expect(r.eligible).toHaveLength(1);
    expect(r.excluded.duplicate).toBe(1);
  });
});
