// Resend (resend.com) transactional email.
//
//   POST https://api.resend.com/emails
//   Authorization: Bearer <RESEND_API_KEY>
//   body: { from, to: [..], subject, html, text, reply_to? }
//
// The sender must be on a domain verified in the Resend dashboard.
import "server-only";
import type { EmailConfig } from "@/lib/notify/config";

export const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 15_000;

export type EmailMessage = { to: string; subject: string; html: string; text: string };
export type EmailSendResult = "sent" | "failed" | "not_configured";

export async function sendEmail(
  message: EmailMessage,
  config: EmailConfig,
  fetchImpl: typeof fetch = fetch
): Promise<EmailSendResult> {
  if (!config.enabled) return "not_configured";
  try {
    const res = await fetchImpl(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: config.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(config.replyTo ? { reply_to: config.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return "sent";
    console.error("[resend] email rejected", { status: res.status });
    return "failed";
  } catch (err) {
    console.error("[resend] email failed", { error: (err as Error).name });
    return "failed";
  }
}
