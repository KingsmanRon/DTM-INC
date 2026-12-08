// Messaging configuration. Read here rather than in getServerEnv() on purpose,
// like the ACCESS integration: a missing or mistyped messaging variable turns
// that channel off (status "not_configured"); it never stops the EHR booting.
//
//   ZOOMCONNECT_EMAIL     Zoom Connect account email (REST API "email" header)
//   ZOOMCONNECT_TOKEN     Zoom Connect REST API token ("token" header)
//   ZOOMCONNECT_API_BASE  Optional. One of the two documented base URLs (see
//                         zoomconnect.ts); anything else turns SMS off.
//   RESEND_API_KEY        Resend API key (re_...)
//   BOOKING_EMAIL_FROM    Sender on a domain verified in Resend,
//                         e.g. "Dr T Mtshali Inc. <bookings@example.co.za>"
//   BOOKING_EMAIL_REPLY_TO  Optional reply-to, e.g. the practice inbox
//   BOOKING_ENABLED       "true" opens the public /book pages
import "server-only";

export type SmsConfig =
  | { enabled: true; email: string; token: string; baseUrl?: string }
  | { enabled: false; reason?: "missing_credentials" | "invalid_base_url" };

const ZOOMCONNECT_BASES = ["https://www.zoomconnect.com/app/api/rest/v1", "https://www.zoomconnect.com/api/rest/v1"];
export type EmailConfig =
  | { enabled: true; apiKey: string; from: string; replyTo: string | null }
  | { enabled: false };

type Env = Record<string, string | undefined>;

export function smsConfig(env: Env = process.env): SmsConfig {
  const email = env.ZOOMCONNECT_EMAIL?.trim();
  const token = env.ZOOMCONNECT_TOKEN?.trim();
  if (!email || !token) return { enabled: false, reason: "missing_credentials" };
  const base = env.ZOOMCONNECT_API_BASE?.trim().replace(/\/+$/, "");
  if (base && !ZOOMCONNECT_BASES.includes(base)) return { enabled: false, reason: "invalid_base_url" };
  return base ? { enabled: true, email, token, baseUrl: base } : { enabled: true, email, token };
}

export function emailConfig(env: Env = process.env): EmailConfig {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.BOOKING_EMAIL_FROM?.trim();
  if (!apiKey || !from) return { enabled: false };
  return { enabled: true, apiKey, from, replyTo: env.BOOKING_EMAIL_REPLY_TO?.trim() || null };
}

export function bookingEnabled(env: Env = process.env): boolean {
  return env.BOOKING_ENABLED?.trim() === "true";
}
