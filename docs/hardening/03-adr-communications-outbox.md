# ADR 0003: Durable SMS outbox in Postgres, driven by a 5-minute tick

Status: accepted (2026-12-08).

## Context

Bulk SMS was sent synchronously inside a 60 s route (defect D1). Reminders and birthdays need work
that runs on a schedule. Vercel crons in this project run daily, and every run is bounded by
`maxDuration`. Zoom Connect has no idempotency key, but each message carries a searchable
`dataField`.

## Decision

- **State lives in Postgres.** `sms_campaigns` (what and to whom, approval, spend) and
  `sms_dispatches` (one row per message, unique `dedupe_key`) with explicit states:
  `draft → queued → claimed → submitted → sent/delivered | failed | unknown → needs_review`, plus
  `cancelled`, `suppressed` and `stale`.
- **Claiming** is one function (`claim_sms_dispatches`) using `FOR UPDATE SKIP LOCKED`, a claim
  token and lease, the daily and monthly credit budget (checked under an advisory lock), opt-outs,
  and appointment staleness. Two workers can never claim the same message.
- **Ambiguous outcomes are never blindly retried.** A timeout, 5xx, network error or an expired claim
  marks the message `unknown`. The reconciler searches Zoom Connect by `dataField = dispatch id`:
  found means submitted (with the provider id); not found on two checks at least 10 minutes apart
  sends it to `needs_review`, because the provider does not guarantee that a missing search result
  means non-acceptance. Only the doctor can resend from review (one more attempt). A
  per-message provider error is a definite rejection (`failed`, never retried).
- **A 2xx is not delivery.** Only a delivery report or a status lookup moves a message to
  `delivered` / `failed`. Delivery events are stored append-only with a unique nonce; status only
  moves forward (out-of-order reports cannot downgrade `delivered`).
- **Scheduler.** `/api/v1/internal/communications/tick` (CRON_SECRET) does all the work in a
  45 s budget: enqueue due birthdays and reminders, reconcile, then drain. It is called every
  5 minutes by Supabase `pg_cron` + `pg_net` (existing project, no new service), daily by Vercel as
  a fallback, and right after an approval or booking (`after()`), so work starts immediately.
- **Approval** binds the campaign to a SHA-256 of the exact recipient snapshot and rendered bodies,
  the segment total and the credit estimate, computed in the database. Any change to a draft clears
  approval.

## Alternatives rejected

A Railway worker or queue service (new infrastructure, not needed for practice volumes);
Zoom Connect's own scheduling (`dateToSend`) for reminders (cancellation and rescheduling would need
provider-side deletes and lose our state).
