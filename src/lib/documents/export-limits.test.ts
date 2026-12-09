import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  EXPORT_DOCUMENT_BUDGET,
  EXPORT_SLOT_MAX_HOLD_MS,
  MAX_CONCURRENT_EXPORTS_PER_INSTANCE,
  activeExportCount,
  consumeDocumentBudget,
  consumeExportRequest,
  tryAcquireExportSlot,
} from "./export-limits";

// Emulates consume_rate_limit: an atomic increment-and-compare per bucket
// (the real function is one INSERT … ON CONFLICT DO UPDATE … RETURNING under a
// row lock). A random delay lets concurrent callers interleave.
function fakeLimiterDb(opts: { fail?: boolean } = {}) {
  const hits = new Map<string, number>();
  const rpc = vi.fn(async (_fn: string, args: { p_bucket: string; p_limit: number }) => {
    await new Promise((r) => setTimeout(r, Math.random() * 3));
    if (opts.fail) return { data: null, error: { code: "57014", message: "statement timeout" } };
    const n = (hits.get(args.p_bucket) ?? 0) + 1;
    hits.set(args.p_bucket, n);
    return { data: n <= args.p_limit, error: null };
  });
  return { admin: { rpc } as unknown as SupabaseClient, rpc, hits };
}

describe("limiters fail closed", () => {
  it("refuses an export request when the limiter is unavailable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { admin } = fakeLimiterDb({ fail: true });
    expect(await consumeExportRequest(admin, "u1")).toBe(false);
    expect(await consumeDocumentBudget(admin, "u1", 3)).toBe(false);
  });
  it("allows 10 requests per window and refuses the 11th", async () => {
    const { admin } = fakeLimiterDb();
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await consumeExportRequest(admin, "u1"));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(results[10]).toBe(false);
  });
  it("keeps users' budgets separate and never puts the raw user id in the bucket key", async () => {
    const { admin, hits } = fakeLimiterDb();
    expect(await consumeDocumentBudget(admin, "user-a", EXPORT_DOCUMENT_BUDGET)).toBe(true);
    expect(await consumeDocumentBudget(admin, "user-a", 1)).toBe(false);
    expect(await consumeDocumentBudget(admin, "user-b", 1)).toBe(true);
    for (const key of hits.keys()) expect(key).not.toContain("user-a");
  });
});

describe("hourly document budget under concurrency", () => {
  it("never releases more than 100 documents in total across concurrent requests", async () => {
    const { admin } = fakeLimiterDb();
    // 12 concurrent requests of 20 documents = 240 requested.
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => consumeDocumentBudget(admin, "u1", 20)));
    const granted = outcomes.filter(Boolean).length * 20;
    expect(granted).toBeLessThanOrEqual(EXPORT_DOCUMENT_BUDGET);
    expect(outcomes.some((ok) => !ok)).toBe(true);
  });
  it("stops charging at the first refusal", async () => {
    const { admin, rpc } = fakeLimiterDb();
    await consumeDocumentBudget(admin, "u1", 95);
    rpc.mockClear();
    expect(await consumeDocumentBudget(admin, "u1", 20)).toBe(false);
    expect(rpc).toHaveBeenCalledTimes(6); // 96..100 granted, 101 refused
  });
});

describe("per-instance export slots", () => {
  afterEach(() => vi.useRealTimers());
  it("allows a bounded number of concurrent exports and reuses released slots", () => {
    const held = Array.from({ length: MAX_CONCURRENT_EXPORTS_PER_INSTANCE }, () => tryAcquireExportSlot());
    expect(held.every(Boolean)).toBe(true);
    expect(tryAcquireExportSlot()).toBeNull();
    held[0]!();
    held[0]!(); // idempotent
    expect(activeExportCount()).toBe(MAX_CONCURRENT_EXPORTS_PER_INSTANCE - 1);
    const again = tryAcquireExportSlot();
    expect(again).not.toBeNull();
    again!(); held.slice(1).forEach((r) => r!());
    expect(activeExportCount()).toBe(0);
  });
  it("reclaims a slot whose stream is never consumed", () => {
    vi.useFakeTimers();
    const release = tryAcquireExportSlot();
    expect(activeExportCount()).toBe(1);
    vi.advanceTimersByTime(EXPORT_SLOT_MAX_HOLD_MS);
    expect(activeExportCount()).toBe(0);
    release!(); // late release does not go negative
    expect(activeExportCount()).toBe(0);
  });
});
