import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const db = vi.hoisted(() => ({
  begin: vi.fn(), finish: vi.fn(), tick: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({ insert: () => ({ select: () => ({ single: db.begin }) }) }),
    rpc: db.finish,
  }),
}));
vi.mock("@/lib/notify/runner", () => ({ runTickNow: db.tick }));
const request = (token?: string) => new NextRequest("https://dtm.example/api/v1/internal/communications/tick", {
  headers: token ? { authorization: "Bearer " + token } : {},
});

describe("scheduled communications heartbeat", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("CRON_SECRET", "synthetic-only");
    db.begin.mockResolvedValue({ data: { id: "run-1" }, error: null });
    db.finish.mockResolvedValue({ error: null });
    db.tick.mockResolvedValue({ claimed: 1, submitted: 0, rejected: 0, released: 1, halted: "insufficient_credits", errors: [] });
  });
  afterEach(() => vi.unstubAllEnvs());
  it.each([undefined, "invalid"])("rejects an unauthorised request before touching the database", async token => {
    expect((await GET(request(token))).status).toBe(401);
    expect(db.begin).not.toHaveBeenCalled();
    expect(db.tick).not.toHaveBeenCalled();
  });
  it("records a released provider batch as an unsuccessful run", async () => {
    const response = await GET(request("synthetic-only"));
    expect(response.status).toBe(503);
    expect(db.finish).toHaveBeenCalledWith("finish_communication_worker_run", expect.objectContaining({
      p_ok: false, p_claimed: 1, p_submitted: 0, p_released: 1, p_halt: "insufficient_credits",
    }));
  });
  it("counts messages held for review as failed and records the provider_rejected halt", async () => {
    db.tick.mockResolvedValue({ claimed: 3, submitted: 0, rejected: 1, needs_review: 2, released: 0, halted: "provider_rejected", errors: [] });
    expect((await GET(request("synthetic-only"))).status).toBe(503);
    expect(db.finish).toHaveBeenCalledWith("finish_communication_worker_run", expect.objectContaining({
      p_ok: false, p_claimed: 3, p_failed: 3, p_halt: "provider_rejected",
    }));
  });
  it("does not dispatch if persistent telemetry is unavailable", async () => {
    db.begin.mockResolvedValue({ data: null, error: {} });
    expect((await GET(request("synthetic-only"))).status).toBe(503);
    expect(db.tick).not.toHaveBeenCalled();
  });
  it("records an exception and returns a generic response", async () => {
    db.tick.mockRejectedValue(new Error("private fixture text"));
    const res = await GET(request("synthetic-only"));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("private fixture text");
    expect(db.finish).toHaveBeenCalledWith("finish_communication_worker_run", expect.objectContaining({p_ok: false}));
  });
});
