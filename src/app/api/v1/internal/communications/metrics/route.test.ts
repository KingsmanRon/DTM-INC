import { NextRequest } from "next/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const deps = vi.hoisted(() => ({ balance: vi.fn(), health: vi.fn() }));
vi.mock("@/lib/notify/runner", () => ({ getSmsProvider: () => ({ getBalance: deps.balance }) }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({ rpc: () => ({ single: deps.health }) }) }));

const request = (token: string) => new NextRequest("https://test.example/metrics", { headers: { authorization: "Bearer " + token } });
describe("communications monitor", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("COMMUNICATIONS_MONITOR_SECRET", "fixture-monitor");
    deps.health.mockResolvedValue({ data: {
      last_success: null, consecutive_failures: 3, oldest_overdue_at: null, manual_review: 1,
      provider_auth: false, credit_halt: false, low_credit_threshold: 100,
    } });
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  it("refuses a bad monitoring token before consulting the provider", async () => {
    expect((await GET(request("wrong"))).status).toBe(401);
    expect(deps.health).not.toHaveBeenCalled();
  });
  it("exports only fixed numeric metrics and distinguishes no heartbeat and low credits", async () => {
    deps.balance.mockResolvedValue(99);
    const res = await GET(request("fixture-monitor"));
    const metrics = await res.text();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(metrics.trim().split("\n").every(line => /^dtm_communications_[a-z_]+ \d+(\.\d+)?$/.test(line))).toBe(true);
    expect(metrics).toContain("last_success_timestamp_seconds 0\n");
    expect(metrics).toContain("low_credits 1\n");
    expect(metrics).toContain("manual_review 1\n");
  });
  it("distinguishes a balance at the threshold from failed provider authentication", async () => {
    deps.balance.mockResolvedValueOnce(100).mockRejectedValueOnce(new Error("http_401"));
    expect(await (await GET(request("fixture-monitor"))).text()).toContain("low_credits 0\n");
    const failure = await (await GET(request("fixture-monitor"))).text();
    expect(failure).toContain("provider_auth_failure 1\n");
    expect(failure).toContain("balance_unavailable 1\n");
  });
});
