// Wiring for the outbox worker: production clients and configuration.
import "server-only";
import { after } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { smsConfig } from "@/lib/notify/config";
import { getPracticeName } from "@/lib/booking/data";
import { runCommunicationsTick, type TickReport } from "@/lib/notify/outbox";
import { createZoomConnectProvider } from "@/lib/notify/zoomconnect";
import type { SmsProvider } from "@/lib/notify/sms-provider";

// The one place that decides which SMS provider is used.
export function getSmsProvider(): SmsProvider {
  return createZoomConnectProvider(smsConfig());
}

export async function runTickNow(budgetMs: number, mode: "full" | "send_only" = "full"): Promise<TickReport> {
  return runCommunicationsTick({
    admin: getSupabaseAdmin(),
    provider: getSmsProvider(),
    practiceName: await getPracticeName(),
    deadline: Date.now() + budgetMs,
    mode,
  });
}

// After the response is sent, try to deliver what this request queued. If
// this does not happen (cold start, timeout), the scheduled tick sends it.
export function sendQueuedSoon(): void {
  after(async () => {
    try {
      await runTickNow(25_000, "send_only");
    } catch (err) {
      console.error("[outbox] inline send failed", { error: (err as Error).name });
    }
  });
}
