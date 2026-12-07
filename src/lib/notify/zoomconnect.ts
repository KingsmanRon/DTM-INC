// Zoom Connect (zoomconnect.com) SMS gateway, REST API v1.
//
//   POST https://www.zoomconnect.com/api/rest/v1/sms/send-bulk
//   headers: email, token, Content-Type: application/json
//   body:    { "sendSmsRequests": [ { "recipientNumber": "+27...", "message": "..." } ] }
//
// Each recipient gets its own message, so personalised bulk sends (first name,
// appointment time) go out in one request per batch. A 2xx means Zoom Connect
// accepted the batch for delivery; delivery reports live in the Zoom Connect
// dashboard. Phone numbers and message text are never logged here.
import "server-only";
import type { SmsConfig } from "@/lib/notify/config";

export const ZOOMCONNECT_BULK_URL = "https://www.zoomconnect.com/api/rest/v1/sms/send-bulk";
const BATCH_SIZE = 100;
const TIMEOUT_MS = 15_000;

export type SmsMessage = { recipientNumber: string; message: string };
export type SmsSendResult = {
  status: "sent" | "partial" | "failed" | "not_configured";
  accepted: number;
  failed: number;
};

export async function sendSms(
  messages: SmsMessage[],
  config: SmsConfig,
  fetchImpl: typeof fetch = fetch
): Promise<SmsSendResult> {
  if (!config.enabled) return { status: "not_configured", accepted: 0, failed: messages.length };
  if (messages.length === 0) return { status: "sent", accepted: 0, failed: 0 };

  let accepted = 0;
  let failed = 0;
  for (let i = 0; i < messages.length; i += BATCH_SIZE) {
    const batch = messages.slice(i, i + BATCH_SIZE);
    try {
      const res = await fetchImpl(ZOOMCONNECT_BULK_URL, {
        method: "POST",
        headers: {
          email: config.email,
          token: config.token,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ sendSmsRequests: batch }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) accepted += batch.length;
      else {
        failed += batch.length;
        console.error("[zoomconnect] batch rejected", { status: res.status, size: batch.length });
      }
    } catch (err) {
      failed += batch.length;
      console.error("[zoomconnect] batch failed", { size: batch.length, error: (err as Error).name });
    }
  }
  const status = failed === 0 ? "sent" : accepted === 0 ? "failed" : "partial";
  return { status, accepted, failed };
}
