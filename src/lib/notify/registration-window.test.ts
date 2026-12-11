// Registration-date campaign audience: SAST window boundaries, paging,
// preferences, and request validation. Synthetic data only.
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildRecipients, loadAudience } from "@/lib/notify/recipients";
import { toAudience } from "@/lib/notify/campaigns";
import { CampaignPayload } from "@/lib/validation/booking";
import { localDateOf } from "@/lib/booking/slots";

vi.mock("server-only", () => ({}));

type Page = { patient_id: string; first_names: string; phone: string; is_minor: boolean; sms_announcements: boolean };

function rpcDouble(pages: Page[][]) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    return { data: pages[calls.length - 1] ?? [], error: null };
  });
  return { client: { rpc } as unknown as SupabaseClient, calls };
}

const patient = (n: number, over: Partial<Page> = {}): Page => ({
  patient_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  first_names: `Synthetic ${n}`,
  phone: `+2782${String(n).padStart(7, "0")}`,
  is_minor: false,
  sms_announcements: true,
  ...over,
});

describe("registered_between audience", () => {
  it("queries whole SAST days, inclusive of the last day, and records the window", async () => {
    const admin = rpcDouble([[patient(1), patient(2, { sms_announcements: false })]]);
    const { rows, params } = await loadAudience({} as SupabaseClient, admin.client,
      toAudience({ audience: "registered_between", registeredFrom: "2026-10-01", registeredTo: "2026-10-31", message: "Hi" }));

    expect(admin.calls).toHaveLength(1);
    expect(admin.calls[0]!.fn).toBe("registration_window_recipients");
    expect(admin.calls[0]!.args).toMatchObject({
      p_from: "2026-09-30T22:00:00.000Z", // 00:00 SAST on 1 October
      p_to: "2026-10-31T22:00:00.000Z", // 00:00 SAST on 1 November
      p_after: null,
      p_limit: 1000,
    });
    expect(params).toEqual({ registered_from: "2026-10-01", registered_to: "2026-10-31" });

    const r = buildRecipients(rows, "Dr Mtshali's rooms: Hi {first_name}", { ZA: 1 }, new Set(["+27820000003"]));
    expect(r.eligible).toHaveLength(1);
    expect(r.eligible[0]!.body).toBe("Dr Mtshali's rooms: Hi Synthetic");
    expect(r.excluded.preference_off).toBe(1);
  });

  it("pages through large windows by patient id", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => patient(i + 1));
    const admin = rpcDouble([full, [patient(1001)]]);
    const { rows } = await loadAudience({} as SupabaseClient, admin.client,
      { audience: "registered_between", from: "2026-10-01", to: "2026-10-31" });
    expect(rows).toHaveLength(1001);
    expect(admin.calls[1]!.args.p_after).toBe(full[999]!.patient_id);
  });

  it("leaves the all-active-patients audience unchanged", async () => {
    const admin = rpcDouble([[patient(1)]]);
    const { params } = await loadAudience({} as SupabaseClient, admin.client, { audience: "active_patients" });
    expect(admin.calls[0]!.fn).toBe("announcement_recipients");
    expect(params).toEqual({});
  });
});

describe("CampaignPayload for registered_between", () => {
  const base = { audience: "registered_between", message: "Dr Mtshali's rooms: Hi {first_name}", dryRun: true } as const;
  const today = localDateOf(new Date());

  it("accepts a past window", () => {
    expect(CampaignPayload.safeParse({ ...base, registeredFrom: "2026-10-01", registeredTo: "2026-10-31" }).success).toBe(true);
  });
  it.each([
    [{}, "Choose the first and last registration dates."],
    [{ registeredFrom: "2026-10-31", registeredTo: "2026-10-01" }, "The last date is before the first date."],
    [{ registeredFrom: "2024-01-01", registeredTo: "2025-12-31" }, "Choose a range of at most one year."],
    [{ registeredFrom: "2026-10-01", registeredTo: "2999-01-01" }, "Registration dates cannot be in the future."],
  ])("rejects %j", (dates, message) => {
    const r = CampaignPayload.safeParse({ ...base, ...dates });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map(i => i.message)).toContain(message);
  });
  it("allows today as the last day", () => {
    expect(CampaignPayload.safeParse({ ...base, registeredFrom: today, registeredTo: today }).success).toBe(true);
  });
  it("only offers {first_name}", () => {
    const r = CampaignPayload.safeParse({ ...base, message: "Hi {date}", registeredFrom: "2026-10-01", registeredTo: "2026-10-31" });
    expect(r.error!.issues.map(i => i.message)).toContain("Only {first_name} is available for this audience.");
  });
  it("rejects registration dates on other audiences", () => {
    const r = CampaignPayload.safeParse({ ...base, audience: "active_patients", registeredFrom: "2026-10-01", registeredTo: "2026-10-31" });
    expect(r.success).toBe(false);
  });
});
