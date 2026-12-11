// Outbox worker behaviour with a fake database and a fake provider. No
// network, no real numbers: the provider is an in-memory SmsProvider.
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { practiceClock, runCommunicationsTick } from "@/lib/notify/outbox";
import type { OutgoingSms, SmsProvider, SubmitResult } from "@/lib/notify/sms-provider";

type Rpc = (args: Record<string, unknown>) => { data?: unknown; error?: { code: string } | null };

function fakeAdmin(rpcs: Record<string, Rpc>, settings: Record<string, unknown> = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const row = {
    sms_enabled: true,
    reminders_enabled: false,
    birthday_enabled: false,
    birthday_send_time: "09:00",
    birthday_template: "Happy birthday {first_name}",
    ...settings,
  };
  const admin = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
    }),
    rpc: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push({ name, args });
      const fn = rpcs[name];
      const out = fn ? fn(args) : { data: null };
      return { data: out.data ?? null, error: out.error ?? null };
    },
  } as unknown as SupabaseClient;
  return { admin, calls, names: () => calls.map((c) => c.name) };
}

function claimed(n: number, token = "tok-1") {
  return Array.from({ length: n }, (_, i) => ({
    id: `d${i}`,
    recipient_e164: `+2782555${String(i).padStart(4, "0")}`,
    body: `x${i}`,
    segments: 1,
    claim_token: token,
    budget_blocked: false,
  }));
}

function provider(over: Partial<SmsProvider> = {}): SmsProvider & { submitted: OutgoingSms[][] } {
  const submitted: OutgoingSms[][] = [];
  return {
    id: "fake",
    configured: true,
    maxBatch: 100,
    submitted,
    submit: vi.fn(async (m: OutgoingSms[]): Promise<SubmitResult> => {
      submitted.push(m);
      return { halt: null, outcomes: m.map((x) => ({ id: x.dispatchId, outcome: "submitted", provider_message_id: `p-${x.dispatchId}` })) };
    }),
    findByReference: vi.fn(async () => null),
    getMessage: vi.fn(async () => null),
    getBalance: vi.fn(async () => 100),
    ...over,
  } as SmsProvider & { submitted: OutgoingSms[][] };
}

const deadline = () => Date.now() + 60_000;

describe("runCommunicationsTick: sending", () => {
  it("records per-message outcomes from a partially accepted batch", async () => {
    let claimCalls = 0;
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: claimCalls++ === 0 ? claimed(3) : [] }),
      record_sms_results: () => ({ data: 3 }),
    });
    const p = provider({
      submit: vi.fn(async (m: OutgoingSms[]) => ({
        halt: null,
        outcomes: [
          { id: m[0]!.dispatchId, outcome: "submitted" as const, provider_message_id: "p0" },
          { id: m[1]!.dispatchId, outcome: "rejected" as const, error: "invalid number" },
          { id: m[2]!.dispatchId, outcome: "unknown" as const, error: "no_message_id" },
        ],
      })),
    });
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(r).toMatchObject({ claimed: 3, submitted: 1, rejected: 1, unknown: 1, halted: null });
    const rec = db.calls.find((c) => c.name === "record_sms_results")!;
    expect(rec.args.p_claim_token).toBe("tok-1");
    expect((rec.args.p_results as { outcome: string }[]).map((o) => o.outcome)).toEqual(["submitted", "rejected", "unknown"]);
  });

  it.each(["insufficient_credits", "auth", "rate_limited"] as const)(
    "stops claiming after a %s halt and records the released messages",
    async (halt) => {
      const db = fakeAdmin({
        claim_sms_dispatches: () => ({ data: claimed(100) }),
        record_sms_results: () => ({ data: 100 }),
      });
      const p = provider({
        submit: vi.fn(async (m: OutgoingSms[]) => ({
          halt,
          outcomes: m.map((x) => ({ id: x.dispatchId, outcome: "released" as const, error: halt })),
        })),
      });
      const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
      expect(r.halted).toBe(halt);
      expect(r.released).toBe(100);
      expect(db.names().filter((n) => n === "claim_sms_dispatches")).toHaveLength(1);
      expect(db.names()).toContain("record_sms_results");
    }
  );

  it("an unrecognised provider refusal holds the batch for review and stops claiming", async () => {
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: claimed(100) }),
      record_sms_results: () => ({ data: 100 }),
    });
    const p = provider({
      submit: vi.fn(async (m: OutgoingSms[]) => ({
        halt: "provider_rejected" as const,
        outcomes: m.map((x) => ({ id: x.dispatchId, outcome: "needs_review" as const, error: "http_400:BAD_REQUEST" })),
      })),
    });
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(r).toMatchObject({ halted: "provider_rejected", needs_review: 100, released: 0, rejected: 0 });
    expect(db.names().filter((n) => n === "claim_sms_dispatches")).toHaveLength(1);
    const rec = db.calls.find((c) => c.name === "record_sms_results")!;
    expect((rec.args.p_results as { outcome: string; error: string }[]).every((o) => o.outcome === "needs_review" && o.error === "http_400:BAD_REQUEST")).toBe(true);
  });

  it("interrupted dispatch: an adapter crash records nothing and never resubmits in the same tick", async () => {
    const db = fakeAdmin({ claim_sms_dispatches: () => ({ data: claimed(2) }) });
    const p = provider({ submit: vi.fn(async () => Promise.reject(new TypeError("boom"))) });
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(p.submit).toHaveBeenCalledTimes(1);
    expect(db.names()).not.toContain("record_sms_results");
    expect(r.errors).toContain("submit:TypeError");
    // The claims are left to expire into "unknown" and be reconciled.
  });

  it("interrupted dispatch: if recording the outcome fails, the worker stops instead of sending more", async () => {
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: claimed(100) }),
      record_sms_results: () => ({ error: { code: "57014" } }),
    });
    const p = provider();
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(p.submit).toHaveBeenCalledTimes(1);
    expect(r.errors).toContain("record:57014");
  });

  it("the kill switch claims nothing", async () => {
    const db = fakeAdmin({}, { sms_enabled: false });
    const p = provider();
    await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(db.names()).not.toContain("claim_sms_dispatches");
    expect(p.submit).not.toHaveBeenCalled();
  });

  it("an unconfigured provider claims nothing and says so", async () => {
    const db = fakeAdmin({});
    const p = provider({ configured: false });
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(r.halted).toBe("not_configured");
    expect(db.names()).not.toContain("claim_sms_dispatches");
  });

  it("does not claim when too little time is left to finish a batch", async () => {
    const db = fakeAdmin({ claim_sms_dispatches: () => ({ data: claimed(1) }) });
    await runCommunicationsTick({ admin: db.admin, provider: provider(), practiceName: "P", deadline: Date.now() + 5_000 });
    expect(db.names()).not.toContain("claim_sms_dispatches");
  });

  it("reports a spend-limit block from the database", async () => {
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: [{ id: null, recipient_e164: null, body: null, claim_token: null, budget_blocked: true }] }),
    });
    const p = provider();
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    expect(r.budgetBlocked).toBe(true);
    expect(p.submit).not.toHaveBeenCalled();
  });
});

describe("runCommunicationsTick: reconciliation and polling", () => {
  it("settles unknown messages by reference: found, not found, provider unavailable", async () => {
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: [] }),
      sms_dispatches_to_reconcile: () => ({ data: [{ id: "a", reconcile_checks: 0 }, { id: "b", reconcile_checks: 1 }, { id: "c", reconcile_checks: 0 }] }),
      settle_sms_lookup: () => ({ data: "ok" }),
    });
    const p = provider({
      findByReference: vi.fn(async (ref: string) => {
        if (ref === "a") return { messageId: "pa", status: "DELIVERED" as const, credits: 1 };
        if (ref === "b") return null;
        throw new Error("http_503");
      }),
    });
    const r = await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    const recs = db.calls.filter((c) => c.name === "settle_sms_lookup").map((c) => c.args);
    expect(recs).toEqual([
      { p_id: "a", p_checks: 0, p_credits: 1, p_found: true, p_provider_message_id: "pa", p_provider_status: "DELIVERED" },
      { p_id: "b", p_checks: 1, p_credits: null, p_found: false, p_provider_message_id: null, p_provider_status: null },
    ]);
    // "c" could not be checked: it stays unknown for the next tick, never resent.
    expect(r.reconciled).toBe(2);
    expect(r.errors).toContain("reconcile_lookup:http_503");
    expect(p.submit).not.toHaveBeenCalled();
  });

  it("applies final polled statuses with an idempotent event key and skips non-final ones", async () => {
    const db = fakeAdmin({
      claim_sms_dispatches: () => ({ data: [] }),
      sms_dispatches_to_poll: () => ({ data: [{ id: "a", provider_message_id: "pa" }, { id: "b", provider_message_id: "pb" }] }),
    });
    const p = provider({
      getMessage: vi.fn(async (id: string) =>
        id === "pa" ? { messageId: "pa", status: "DELIVERED" as const, credits: 2 } : { messageId: "pb", status: "PENDING" as const, credits: null }
      ),
    });
    await runCommunicationsTick({ admin: db.admin, provider: p, practiceName: "P", deadline: deadline() });
    const applied = db.calls.filter((c) => c.name === "apply_sms_status").map((c) => c.args);
    expect(applied).toEqual([
      { p_provider_message_id: "pa", p_provider_status: "DELIVERED", p_credits: 2, p_source: "poll", p_event_key: "poll:a:DELIVERED:2" },
    ]);
    expect(db.calls.filter((c) => c.name === "touch_sms_dispatch")).toHaveLength(2);
  });

  it("send_only mode (inline after a booking) only sends", async () => {
    const db = fakeAdmin({ claim_sms_dispatches: () => ({ data: [] }) }, { reminders_enabled: true, birthday_enabled: true, birthday_send_time: "00:00" });
    await runCommunicationsTick({ admin: db.admin, provider: provider(), practiceName: "P", deadline: deadline(), mode: "send_only" });
    expect(db.names()).toEqual(["claim_sms_dispatches"]);
  });
});

describe("practiceClock", () => {
  it("is Africa/Johannesburg time (UTC+2)", () => {
    expect(practiceClock(new Date("2026-12-31T22:30:00Z"))).toEqual({ date: "2027-01-01", hhmm: "00:30", year: 2027 });
  });
});
