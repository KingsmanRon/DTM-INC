// Provider-neutral SMS contract. The outbox worker, the recipient resolver and
// the database only speak this vocabulary; a provider adapter (today only
// src/lib/notify/zoomconnect.ts) translates to and from its own API. Adding a
// second provider (e.g. SMSPortal) means writing one adapter that implements
// SmsProvider and a delivery-report route for it, nothing else
// (docs/hardening/04-zoomconnect-api-contract.md, "Adding a provider").

export type OutgoingSms = {
  // The outbox dispatch id. Sent to the provider as its client reference so a
  // message whose outcome is unknown can be found again instead of resent.
  dispatchId: string;
  recipient: string; // E.164
  body: string;
};

// Every submitted message gets exactly one outcome:
//   submitted  the provider accepted it and returned its message id
//   rejected   the provider refused this message (final: not retried)
//   unknown    it may or may not have been accepted: reconcile by reference
//   released   certainly not accepted, and worth retrying (auth, rate limit,
//              no credit): back to the queue, attempt not counted
//   needs_review  certainly not accepted, for a reason DTM does not recognise:
//              held for a person to requeue or mark failed (never automatic)
export type SubmitOutcome = {
  id: string;
  outcome: "submitted" | "rejected" | "unknown" | "released" | "needs_review";
  provider_message_id?: string;
  error?: string;
};

// Why the worker must stop submitting for this tick.
export type SubmitHalt = null | "auth" | "rate_limited" | "insufficient_credits" | "not_configured" | "provider_rejected";
export type SubmitResult = { outcomes: SubmitOutcome[]; halt: SubmitHalt };

// Canonical delivery statuses. The database (apply_sms_status) understands
// exactly these; anything else is treated as "not final yet".
export const CANONICAL_SMS_STATUSES = [
  "PENDING",
  "SENT",
  "DELIVERED",
  "FAILED",
  "FAILED_REFUNDED",
  "FAILED_OPTOUT",
] as const;
export type CanonicalSmsStatus = (typeof CANONICAL_SMS_STATUSES)[number];

export type ProviderMessage = { messageId: string; status: CanonicalSmsStatus | null; credits: number | null };

export interface SmsProvider {
  readonly id: string; // stored on every dispatch, e.g. "zoomconnect"
  readonly configured: boolean;
  readonly maxBatch: number;
  submit(messages: OutgoingSms[]): Promise<SubmitResult>;
  // Look a message up by the reference sent with it (the dispatch id). Null
  // when the provider has no such message; throws when it cannot answer.
  findByReference(reference: string): Promise<ProviderMessage | null>;
  getMessage(messageId: string): Promise<ProviderMessage | null>;
  getBalance(): Promise<number>;
}
