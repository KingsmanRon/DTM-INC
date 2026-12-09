// Zoom Connect (zoomconnect.com) adapter for the provider-neutral SmsProvider
// contract (src/lib/notify/sms-provider.ts). The verified API contract, with
// sources, is in docs/hardening/04-zoomconnect-api-contract.md. In short:
//
//   base     https://www.zoomconnect.com/app/api/rest/v1   (Swagger / interactive API)
//   POST     /sms/send-bulk  { sendSmsRequests: [{ recipientNumber, message, dataField }] }
//            -> 200/201 { sendSmsResponses: [{ messageId, error }] }, one per request, in order
//   GET      /messages/all?dataField=&type=OUTBOUND -> { webServiceMessages: [{ messageId, messageStatus, creditCost, userDataField }] }
//   GET      /messages/{id}  -> WebServiceMessage
//   GET      /account/balance -> { creditBalance }
//   auth     headers "email" and "token"; errors as RestErrorDTO { code, status, message, developerMessage }
//
// HTTP 200 does NOT mean every message was accepted: each message has its
// own response with either a messageId or an error, and is judged alone.
//
// Zoom Connect has no idempotency key. Every message carries its outbox
// dispatch id as dataField, so a send whose outcome is unknown (timeout,
// 5xx, unreadable reply) can be looked up later instead of sent again.
//
// Nothing here logs or returns phone numbers, message text or credentials.
import "server-only";
import type { SmsConfig } from "@/lib/notify/config";
import type {
  CanonicalSmsStatus,
  OutgoingSms,
  ProviderMessage,
  SmsProvider,
  SubmitOutcome,
  SubmitResult,
} from "@/lib/notify/sms-provider";

// The Swagger ("interactive API") and its published exports use /app/; the
// older code-snippets page shows the same paths without it. ZOOMCONNECT_API_BASE
// may select the other one; nothing outside this allowlist is accepted, so a
// misconfigured variable can never send the credentials elsewhere.
export const ZOOMCONNECT_DEFAULT_BASE = "https://www.zoomconnect.com/app/api/rest/v1";
export const ZOOMCONNECT_ALLOWED_BASES = [ZOOMCONNECT_DEFAULT_BASE, "https://www.zoomconnect.com/api/rest/v1"] as const;
export const BATCH_SIZE = 100;
const TIMEOUT_MS = 15_000;

export type { OutgoingSms, SubmitOutcome, SubmitResult, ProviderMessage };
type Fetch = typeof fetch;
type Enabled = Extract<SmsConfig, { enabled: true }>;

function baseOf(config: Enabled): string {
  return config.baseUrl ?? ZOOMCONNECT_DEFAULT_BASE;
}

function headers(config: Enabled): Record<string, string> {
  return { email: config.email, token: config.token, "Content-Type": "application/json", Accept: "application/json" };
}

// Provider error strings can echo the number or the text; keep the gist only.
export function scrubError(text: unknown): string {
  return String(text ?? "")
    .replace(/\+?\d[\d\s-]{5,}\d/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

// "Insufficient credits" is not a property of the message: topping up fixes
// it, so the message goes back to the queue instead of failing.
const NO_CREDIT = /credit|balance|insufficient\s+funds/i;

async function readErrorText(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 2_000);
    try {
      const j = JSON.parse(text) as { message?: unknown; developerMessage?: unknown; error?: unknown };
      return String(j.message ?? j.developerMessage ?? j.error ?? "");
    } catch {
      return text;
    }
  } catch {
    return "";
  }
}

// Submit up to BATCH_SIZE messages; see SubmitOutcome for the four outcomes.
export async function submitBatch(
  messages: OutgoingSms[],
  config: SmsConfig,
  fetchImpl: Fetch = fetch
): Promise<SubmitResult> {
  if (messages.length > BATCH_SIZE) throw new Error("batch_too_large");
  const all = (outcome: SubmitOutcome["outcome"], error: string): SubmitOutcome[] =>
    messages.map((m) => ({ id: m.dispatchId, outcome, error }));
  if (!config.enabled) return { outcomes: all("released", "not_configured"), halt: "not_configured" };
  if (messages.length === 0) return { outcomes: [], halt: null };

  let res: Response;
  try {
    res = await fetchImpl(`${baseOf(config)}/sms/send-bulk`, {
      method: "POST",
      headers: headers(config),
      body: JSON.stringify({
        sendSmsRequests: messages.map((m) => ({ recipientNumber: m.recipient, message: m.body, dataField: m.dispatchId })),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error", // never replay credentials to another host
    });
  } catch (err) {
    // Timeout or dropped connection: the request may have reached Zoom
    // Connect before it failed.
    return { outcomes: all("unknown", `network:${(err as Error).name}`), halt: null };
  }

  if (res.status === 401 || res.status === 403) return { outcomes: all("released", `http_${res.status}`), halt: "auth" };
  if (res.status === 429) return { outcomes: all("released", "http_429"), halt: "rate_limited" };
  if (res.status >= 500) return { outcomes: all("unknown", `http_${res.status}`), halt: null };
  if (!res.ok) {
    const text = await readErrorText(res);
    if (res.status === 402 || NO_CREDIT.test(text)) {
      return { outcomes: all("released", "insufficient_credits"), halt: "insufficient_credits" };
    }
    // A 4xx for the whole request (malformed body, unknown endpoint): nothing
    // was accepted. Final, so a broken request cannot loop forever.
    return { outcomes: all("rejected", `http_${res.status}${text ? `:${scrubError(text)}` : ""}`), halt: null };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { outcomes: all("unknown", "unreadable_response"), halt: null };
  }
  const responses = (body as { sendSmsResponses?: unknown } | null)?.sendSmsResponses;
  if (!Array.isArray(responses) || responses.length !== messages.length) {
    // Cannot tell which message each answer belongs to: reconcile them all.
    return { outcomes: all("unknown", "unexpected_response"), halt: null };
  }
  let noCredit = false;
  const outcomes = messages.map((m, i): SubmitOutcome => {
    const r = (responses[i] ?? {}) as { messageId?: unknown; error?: unknown };
    const id = r.messageId === undefined || r.messageId === null ? "" : String(r.messageId).trim();
    const error = r.error === undefined || r.error === null ? "" : String(r.error).trim();
    if (id && !error) return { id: m.dispatchId, outcome: "submitted", provider_message_id: id.slice(0, 100) };
    // Both an id and an error: it may have been accepted. Look it up.
    if (id && error) return { id: m.dispatchId, outcome: "unknown", error: `ambiguous:${scrubError(error)}` };
    if (error && NO_CREDIT.test(error)) {
      noCredit = true;
      return { id: m.dispatchId, outcome: "released", error: "insufficient_credits" };
    }
    if (error) return { id: m.dispatchId, outcome: "rejected", error: scrubError(error) };
    return { id: m.dispatchId, outcome: "unknown", error: "no_message_id" };
  });
  return { outcomes, halt: noCredit ? "insufficient_credits" : null };
}

// Zoom Connect statuses -> canonical. Unknown values are not final.
export function normalizeZoomConnectStatus(value: unknown): CanonicalSmsStatus | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim().toUpperCase();
  switch (v) {
    case "DELIVERED":
    case "SENT":
    case "FAILED":
    case "FAILED_REFUNDED":
    case "FAILED_OPTOUT":
      return v;
    default:
      return "PENDING";
  }
}

function toProviderMessage(m: Record<string, unknown>): ProviderMessage | null {
  if (m.messageId === undefined || m.messageId === null || String(m.messageId) === "") return null;
  const credits = typeof m.creditCost === "number" && Number.isFinite(m.creditCost) ? m.creditCost : null;
  return { messageId: String(m.messageId), status: normalizeZoomConnectStatus(m.messageStatus), credits };
}

async function getJson(path: string, config: SmsConfig, fetchImpl: Fetch): Promise<unknown> {
  if (!config.enabled) throw new Error("not_configured");
  const res = await fetchImpl(`${baseOf(config)}${path}`, {
    headers: headers(config),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Error("unreadable_response");
  }
}

export async function findByDataField(
  dataField: string,
  config: SmsConfig,
  fetchImpl: Fetch = fetch
): Promise<ProviderMessage | null> {
  const q = new URLSearchParams({ dataField, type: "OUTBOUND", page: "0", pageSize: "10" });
  const body = (await getJson(`/messages/all?${q}`, config, fetchImpl)) as { webServiceMessages?: unknown } | null;
  if (!body || !Array.isArray(body.webServiceMessages)) throw new Error("unexpected_response");
  // Match exactly: never trust the filter alone to have been applied.
  const match = (body.webServiceMessages as Record<string, unknown>[]).find((m) => m?.userDataField === dataField);
  return match ? toProviderMessage(match) : null;
}

export async function getMessage(
  messageId: string,
  config: SmsConfig,
  fetchImpl: Fetch = fetch
): Promise<ProviderMessage | null> {
  const body = (await getJson(`/messages/${encodeURIComponent(messageId)}`, config, fetchImpl)) as Record<
    string,
    unknown
  > | null;
  return body && typeof body === "object" ? toProviderMessage({ ...body, messageId: body.messageId ?? messageId }) : null;
}

export async function getBalance(config: SmsConfig, fetchImpl: Fetch = fetch): Promise<number> {
  const body = (await getJson(`/account/balance`, config, fetchImpl)) as { creditBalance?: unknown } | null;
  const n = Number(body?.creditBalance);
  if (body?.creditBalance === undefined || body?.creditBalance === null || !Number.isFinite(n)) {
    throw new Error("unexpected_response");
  }
  return n;
}

export function createZoomConnectProvider(config: SmsConfig, fetchImpl: Fetch = fetch): SmsProvider {
  return {
    id: "zoomconnect",
    configured: config.enabled,
    maxBatch: BATCH_SIZE,
    submit: (messages) => submitBatch(messages, config, fetchImpl),
    findByReference: (reference) => findByDataField(reference, config, fetchImpl),
    getMessage: (id) => getMessage(id, config, fetchImpl),
    getBalance: () => getBalance(config, fetchImpl),
  };
}
