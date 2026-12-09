// Abuse and resource controls for patient document PDF export.
//
// Two shared, database-backed limits (existing consume_rate_limit RPC — an
// atomic upsert-and-increment under a row lock, so concurrent requests on any
// instance can't both slip under a limit) plus one per-instance memory guard.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { consumeRateLimit } from "@/lib/security/rate-limit";

// 1. Requests: 10 exports per user per 5 minutes. Fails CLOSED.
export const EXPORT_REQUEST_LIMIT = 10;
export const EXPORT_REQUEST_WINDOW_S = 300;

// 2. Documents extracted: 100 per user per clock hour (fixed window). Fails CLOSED.
export const EXPORT_DOCUMENT_BUDGET = 100;
export const EXPORT_DOCUMENT_WINDOW_S = 3600;

// 3. Concurrent exports per serverless instance (bounds peak memory; Fluid
//    compute can run several requests in one instance).
export const MAX_CONCURRENT_EXPORTS_PER_INSTANCE = 2;
// Safety net: a slot is always returned even if a stream is never consumed.
export const EXPORT_SLOT_MAX_HOLD_MS = 120_000;

// Keyed by user, not IP: the whole practice shares one public IP.
const userKey = (userId: string) => `user:${userId}`;

export function consumeExportRequest(admin: SupabaseClient, userId: string): Promise<boolean> {
  return consumeRateLimit(admin, "document-pdf-export", userKey(userId), EXPORT_REQUEST_LIMIT, EXPORT_REQUEST_WINDOW_S, true);
}

// Consumes one unit per document. Each unit is an atomic increment checked
// against the budget, so every document ever released corresponds to a
// distinct count ≤ EXPORT_DOCUMENT_BUDGET in that window: concurrent requests
// cannot exceed it in total. Stops at the first refusal; units already taken
// by a refused request are forfeited (errs towards under-serving, never over).
export async function consumeDocumentBudget(admin: SupabaseClient, userId: string, documents: number): Promise<boolean> {
  for (let i = 0; i < documents; i++) {
    const ok = await consumeRateLimit(admin, "document-pdf-export-docs", userKey(userId), EXPORT_DOCUMENT_BUDGET, EXPORT_DOCUMENT_WINDOW_S, true);
    if (!ok) return false;
  }
  return true;
}

let activeExports = 0;

export function activeExportCount(): number {
  return activeExports;
}

// Returns a release function, or null when this instance is at capacity.
// Release is idempotent and also fires automatically after the hold limit.
export function tryAcquireExportSlot(): (() => void) | null {
  if (activeExports >= MAX_CONCURRENT_EXPORTS_PER_INSTANCE) return null;
  activeExports++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    activeExports--;
  };
  const timer = setTimeout(release, EXPORT_SLOT_MAX_HOLD_MS);
  (timer as { unref?: () => void }).unref?.();
  return release;
}
