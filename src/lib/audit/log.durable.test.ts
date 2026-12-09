import { beforeEach, describe, expect, it, vi } from "vitest";

const admin = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: admin.get }));
vi.mock("@/lib/supabase/log", () => ({ logSupabaseCall: () => {} }));

type Outcome = { error: { code?: string; message: string } | null };
let rpcOutcome: Outcome;
let outboxOutcome: Outcome;
let rpc: ReturnType<typeof vi.fn<(...a: unknown[]) => Promise<Outcome>>>;
let outboxInsert: ReturnType<typeof vi.fn<(t: string, row: unknown) => Promise<Outcome>>>;

const event = {
  actorUserId: "22222222-2222-4222-8222-222222222222",
  actorRole: "staff" as const,
  action: "document_download" as const,
  patientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  metadata: { kind: "pdf_export" },
};

// Fresh module per test: the circuit breaker is module state.
async function load() {
  vi.resetModules();
  return import("./log");
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  rpcOutcome = { error: null };
  outboxOutcome = { error: null };
  rpc = vi.fn(async () => rpcOutcome);
  outboxInsert = vi.fn(async () => outboxOutcome);
  admin.get.mockReturnValue({ rpc, from: (t: string) => ({ insert: (row: unknown) => outboxInsert(t, row) }) });
});

describe("writeAuditDurable", () => {
  it("is true when the hash chain accepts the event, without touching the outbox", async () => {
    const { writeAuditDurable } = await load();
    expect(await writeAuditDurable({ ...event })).toBe(true);
    expect(rpc).toHaveBeenCalledWith("write_audit_entry_atomic", expect.objectContaining({ p_action: "document_download" }));
    expect(outboxInsert).not.toHaveBeenCalled();
  });
  it("is true when the chain fails but the outbox persists the event", async () => {
    rpcOutcome = { error: { code: "XX000", message: "boom" } };
    const { writeAuditDurable } = await load();
    expect(await writeAuditDurable({ ...event })).toBe(true);
    expect(outboxInsert).toHaveBeenCalledWith("audit_log_outbox", expect.objectContaining({ reason: "non_transient" }));
  });
  it("is false when neither the chain nor the outbox persisted the event", async () => {
    rpcOutcome = { error: { code: "XX000", message: "boom" } };
    outboxOutcome = { error: { message: "outbox down" } };
    const { writeAuditDurable } = await load();
    expect(await writeAuditDurable({ ...event })).toBe(false);
  });
  it("is false (never throws) when the database client itself throws", async () => {
    admin.get.mockImplementation(() => { throw new Error("no service key"); });
    const { writeAuditDurable } = await load();
    expect(await writeAuditDurable({ ...event })).toBe(false);
  });
  it("uses the outbox while the circuit is open, and reports its outcome", async () => {
    rpcOutcome = { error: { code: "XX000", message: "boom" } };
    const { writeAuditDurable } = await load();
    await writeAuditDurable({ ...event }); // opens the circuit
    rpc.mockClear(); outboxInsert.mockClear();
    outboxOutcome = { error: { message: "outbox down" } };
    expect(await writeAuditDurable({ ...event })).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(outboxInsert).toHaveBeenCalledWith("audit_log_outbox", expect.objectContaining({ reason: "circuit_open" }));
  });
});

describe("writeAudit (unchanged contract)", () => {
  it("still resolves without a value and never rejects when both chain and outbox fail", async () => {
    rpcOutcome = { error: { code: "XX000", message: "boom" } };
    outboxOutcome = { error: { message: "outbox down" } };
    const { writeAudit } = await load();
    await expect(writeAudit({ ...event })).resolves.toBeUndefined();
    expect(outboxInsert).toHaveBeenCalledTimes(1);
  });
  it("still writes to the chain once on success", async () => {
    const { writeAudit } = await load();
    await expect(writeAudit({ ...event })).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(outboxInsert).not.toHaveBeenCalled();
  });
});
