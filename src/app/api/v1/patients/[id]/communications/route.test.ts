import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ server: vi.fn(), role: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ getSupabaseServer: mocks.server }));
vi.mock("@/lib/audit/log", () => ({ writeAudit: mocks.audit }));
vi.mock("@/lib/auth/session", () => ({
  requireRole: mocks.role,
  authErrorResponse: (error: unknown) => { throw error; },
}));
import { GET, PUT } from "./route";
import { DELETE, PUT as PUT_GUARDIAN } from "./guardian/route";

const patient = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const prefs = { sms_appointments: true, sms_announcements: false, sms_birthday: true, email_appointments: true };
const guardian = {
  full_name: "Test Guardian", phone: "0821234567", relationship: "legal_guardian",
  verification_method: "identity_document_and_court_order", documents_checked: true,
};
let rpc: ReturnType<typeof vi.fn>;
let rpcError: { code: string; message: string } | null;
let tables: Record<string, unknown>;

function query(table: string) {
  const q = {
    select: vi.fn(() => q), eq: vi.fn(() => q), is: vi.fn(() => q),
    maybeSingle: vi.fn(async () => ({ data: tables[table] ?? null, error: null })),
  };
  return q;
}

beforeEach(() => {
  vi.clearAllMocks();
  rpcError = null;
  rpc = vi.fn(async () => ({ data: null, error: rpcError }));
  tables = {
    patients: { id: patient, is_minor: true, date_of_birth: null },
    messaging_settings: { sms_enabled: false, birthday_enabled: false, birthday_minor_policy: "guardian" },
  };
  mocks.role.mockResolvedValue({ userId: "u1", role: "staff" });
  mocks.server.mockResolvedValue({ from: query, rpc });
});

const ctx = (id = patient) => ({ params: Promise.resolve({ id }) });
const req = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/x", {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", "user-agent": "vitest" },
  });

describe("GET communications", () => {
  it("returns defaults (birthday off), minor status and the practice switches, and logs the read", async () => {
    const res = await GET(req("GET"), ctx());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.preferences.sms_birthday).toBe(false);
    expect(body.is_minor).toBe(true);
    expect(body.guardian).toBeNull();
    expect(body.practice.birthday_enabled).toBe(false);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "patient_view", patientId: patient, metadata: { surface: "communications" } }));
  });
  it("shows the guardian's number formatted, not as stored", async () => {
    tables.patient_sms_guardians = { full_name: "G", phone_e164: "+27821234567", relationship: "parent",
      verification_method: "identity_document_and_birth_certificate", verified_at: "2026-12-01T08:00:00Z" };
    const body = await (await GET(req("GET"), ctx())).json();
    expect(body.guardian.phone_display).toBe("082 123 4567");
    expect(body.guardian.phone_e164).toBeUndefined();
  });
  it("404s for an unknown patient or a malformed id, without logging", async () => {
    tables.patients = null;
    expect((await GET(req("GET"), ctx())).status).toBe(404);
    expect((await GET(req("GET"), ctx("not-a-uuid"))).status).toBe(404);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("is for doctor and staff only", async () => {
    await GET(req("GET"), ctx());
    expect(mocks.role).toHaveBeenCalledWith(["doctor", "staff"]);
  });
});

describe("PUT preferences", () => {
  it("calls the audited RPC with every preference", async () => {
    expect((await PUT(req("PUT", prefs), ctx())).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("set_patient_communication_preferences", {
      p_patient_id: patient, p_sms_appointments: true, p_sms_announcements: false, p_sms_birthday: true, p_email_appointments: true,
    });
  });
  it("refuses a partial payload before the database", async () => {
    expect((await PUT(req("PUT", { sms_birthday: true }), ctx())).status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("maps a refused role to 404", async () => {
    rpcError = { code: "42501", message: "restricted" };
    expect((await PUT(req("PUT", prefs), ctx())).status).toBe(404);
  });
});

describe("verified guardian", () => {
  it("records the guardian with an E.164 number", async () => {
    const res = await PUT_GUARDIAN(req("PUT", guardian), ctx());
    expect(res.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("set_patient_sms_guardian", {
      p_patient_id: patient, p_full_name: "Test Guardian", p_phone_e164: "+27821234567",
      p_relationship: "legal_guardian", p_verification_method: "identity_document_and_court_order",
    });
    expect((await res.json()).guardian.phone_display).toBe("082 123 4567");
  });
  it("refuses without the documents confirmation", async () => {
    expect((await PUT_GUARDIAN(req("PUT", { ...guardian, documents_checked: false }), ctx())).status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("reports an adult patient as not a minor", async () => {
    rpcError = { code: "22023", message: "guardian contacts are for minors only" };
    const res = await PUT_GUARDIAN(req("PUT", guardian), ctx());
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("not_a_minor");
  });
  it("revokes the active guardian", async () => {
    expect((await DELETE(req("DELETE"), ctx())).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("revoke_patient_sms_guardian", { p_patient_id: patient });
  });
  it("says when there is nothing to revoke", async () => {
    rpcError = { code: "PT404", message: "no active guardian contact" };
    const res = await DELETE(req("DELETE"), ctx());
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("no_active_guardian");
  });
});
