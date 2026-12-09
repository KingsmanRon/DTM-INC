import { describe, expect, it } from "vitest";
import {
  CreateReferralPayload,
  IntakeSubmitPayload,
  IssueInvitationPayload,
  LinkPayload,
  NEXT_STATUSES,
  REFERRAL_STATUSES,
  TransitionPayload,
  UploadIntentPayload,
} from "./schema";

const TOKEN = "A".repeat(43);
const base = { patient_given_name: "Test", patient_family_name: "Patient", referrer_name: "Dr Example" };

describe("referral payloads", () => {
  it("normalises the patient cellphone to E.164 and drops empty strings", () => {
    const r = CreateReferralPayload.parse({
      source: "reception_phone",
      fields: { ...base, patient_phone: "082 000 0001", patient_email: "", patient_date_of_birth: "" },
    });
    expect(r.fields.patient_phone).toBe("+27820000001");
    expect(r.fields.patient_email).toBeUndefined();
    expect(r.fields.patient_date_of_birth).toBeUndefined();
    expect(r.fields.urgency).toBe("routine");
  });

  it("refuses sources reception cannot record and unknown fields", () => {
    expect(CreateReferralPayload.safeParse({ source: "access", fields: base }).success).toBe(false);
    expect(CreateReferralPayload.safeParse({ source: "referrer_intake", fields: base }).success).toBe(false);
    expect(CreateReferralPayload.safeParse({ source: "reception_email", fields: { ...base, patient_id: "x" } }).success).toBe(false);
  });

  it("refuses a landline or unsupported country as the patient cellphone", () => {
    const r = CreateReferralPayload.safeParse({ source: "reception_phone", fields: { ...base, patient_phone: "+1 202 555 0123" } });
    expect(r.success).toBe(false);
  });

  it("the referrer link cannot set who referred", () => {
    const ok = IntakeSubmitPayload.safeParse({ token: TOKEN, fields: { patient_given_name: "A", patient_family_name: "B" } });
    expect(ok.success).toBe(true);
    const spoof = IntakeSubmitPayload.safeParse({
      token: TOKEN,
      fields: { patient_given_name: "A", patient_family_name: "B", referrer_name: "Someone else" },
    });
    expect(spoof.success).toBe(false);
  });

  it("refuses malformed tokens", () => {
    expect(IntakeSubmitPayload.safeParse({ token: "short", fields: { patient_given_name: "A", patient_family_name: "B" } }).success).toBe(false);
    expect(IntakeSubmitPayload.safeParse({ token: `${"A".repeat(42)}/`, fields: { patient_given_name: "A", patient_family_name: "B" } }).success).toBe(false);
  });

  it("limits uploads to PDF and photos under 10 MB", () => {
    expect(UploadIntentPayload.safeParse({ filename: "a.pdf", mime: "application/pdf", size: 1000 }).success).toBe(true);
    expect(UploadIntentPayload.safeParse({ filename: "a.html", mime: "text/html", size: 1000 }).success).toBe(false);
    expect(UploadIntentPayload.safeParse({ filename: "a.svg", mime: "image/svg+xml", size: 1000 }).success).toBe(false);
    expect(UploadIntentPayload.safeParse({ filename: "a.pdf", mime: "application/pdf", size: 10 * 1024 * 1024 + 1 }).success).toBe(false);
    expect(UploadIntentPayload.safeParse({ filename: "a.pdf", mime: "application/pdf", size: 0 }).success).toBe(false);
  });

  it("caps invitations at 30 days and 50 uses, and never for self-referral", () => {
    expect(IssueInvitationPayload.parse({ referrerName: "Dr Example" })).toMatchObject({ maxUses: 1, validDays: 14, referrerType: "gp" });
    expect(IssueInvitationPayload.safeParse({ referrerName: "Dr Example", validDays: 31 }).success).toBe(false);
    expect(IssueInvitationPayload.safeParse({ referrerName: "Dr Example", maxUses: 51 }).success).toBe(false);
    expect(IssueInvitationPayload.safeParse({ referrerName: "Dr Example", referrerType: "self" }).success).toBe(false);
  });

  it("linking needs an explicit patient or an explicit awaiting-onboarding choice", () => {
    expect(LinkPayload.safeParse({}).success).toBe(false);
    expect(LinkPayload.safeParse({ awaitingOnboarding: false }).success).toBe(false);
    expect(LinkPayload.safeParse({ patientId: "not-a-uuid" }).success).toBe(false);
    expect(LinkPayload.safeParse({ awaitingOnboarding: true }).success).toBe(true);
  });

  it("transitions name a known status", () => {
    expect(TransitionPayload.safeParse({ to: "accepted" }).success).toBe(true);
    expect(TransitionPayload.safeParse({ to: "deleted" }).success).toBe(false);
  });

  it("the offered moves mirror referral_transition_allowed()", () => {
    // Pairs from the migration; booking is its own function, not a pick.
    const allowed = new Set([
      "received>under_review", "received>awaiting_information", "received>accepted", "received>declined",
      "under_review>awaiting_information", "under_review>accepted", "under_review>declined",
      "awaiting_information>under_review", "awaiting_information>accepted", "awaiting_information>declined",
      "accepted>completed", "appointment_booked>completed",
    ]);
    const offered = new Set(REFERRAL_STATUSES.flatMap((f) => NEXT_STATUSES[f].map((t) => `${f}>${t}`)));
    expect(offered).toEqual(allowed);
  });
});
