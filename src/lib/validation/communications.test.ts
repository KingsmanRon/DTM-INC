import { describe, expect, it } from "vitest";
import { CommunicationPreferencesPayload, DEFAULT_PREFERENCES, SmsGuardianPayload, isMinorOn, practiceToday } from "./communications";

const guardian = {
  full_name: "  Test   Guardian ",
  phone: "082 123 4567",
  relationship: "parent",
  verification_method: "identity_document_and_birth_certificate",
  documents_checked: true,
};

describe("communication preferences", () => {
  it("defaults birthday SMS to off", () => {
    expect(DEFAULT_PREFERENCES.sms_birthday).toBe(false);
  });
  it("needs all four booleans and nothing else", () => {
    expect(CommunicationPreferencesPayload.safeParse({ ...DEFAULT_PREFERENCES }).success).toBe(true);
    expect(CommunicationPreferencesPayload.safeParse({ sms_birthday: true }).success).toBe(false);
    expect(CommunicationPreferencesPayload.safeParse({ ...DEFAULT_PREFERENCES, sms_birthday: "yes" }).success).toBe(false);
    expect(CommunicationPreferencesPayload.safeParse({ ...DEFAULT_PREFERENCES, patient_id: "x" }).success).toBe(false);
  });
});

describe("verified guardian payload", () => {
  it("normalises the name and stores the mobile as E.164", () => {
    const r = SmsGuardianPayload.parse(guardian);
    expect(r.full_name).toBe("Test Guardian");
    expect(r.phone).toBe("+27821234567");
  });
  it("requires the staff member to confirm the documents were checked", () => {
    expect(SmsGuardianPayload.safeParse({ ...guardian, documents_checked: false }).success).toBe(false);
    expect(SmsGuardianPayload.safeParse({ ...guardian, documents_checked: undefined }).success).toBe(false);
  });
  it.each([
    ["landline", { phone: "011 123 4567" }],
    ["unsupported country", { phone: "+44 7700 900123" }],
    ["empty phone", { phone: "" }],
    ["one-letter name", { full_name: " A " }],
    ["other relationship", { relationship: "aunt" }],
    ["unknown verification", { verification_method: "phone_call" }],
    ["extra field", { verified_by: "someone" }],
  ])("refuses %s", (_label, change) => {
    expect(SmsGuardianPayload.safeParse({ ...guardian, ...change }).success).toBe(false);
  });
});

describe("isMinorOn (mirrors public.patient_is_minor)", () => {
  it("trusts the minor flag", () => {
    expect(isMinorOn(true, null, "2026-12-09")).toBe(true);
    expect(isMinorOn(true, "1980-01-01", "2026-12-09")).toBe(true);
  });
  it("uses the date of birth when the flag is stale", () => {
    expect(isMinorOn(false, "2008-12-10", "2026-12-09")).toBe(true);
    expect(isMinorOn(false, "2008-12-09", "2026-12-09")).toBe(false);
    expect(isMinorOn(false, null, "2026-12-09")).toBe(false);
  });
  it("treats 29 February like Postgres (date - 18 years gives 28 February)", () => {
    expect(isMinorOn(false, "2010-02-28", "2028-02-29")).toBe(false);
    expect(isMinorOn(false, "2010-03-01", "2028-02-29")).toBe(true);
  });
  it("takes today in Johannesburg", () => {
    expect(practiceToday(new Date("2026-12-08T22:30:00Z"))).toBe("2026-12-09");
  });
});
