# Qualification results

Run on 2026-12-08 in an isolated container against a fresh local Supabase
Postgres 17 (`supabase db reset --local`). Every external call was mocked, and
all data was synthetic. **No SMS was sent, and no production system was
touched.**

## Results

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc --noEmit` | Pass |
| Lint | `npm run lint` | Pass (pre-existing warnings only, none in new code) |
| Unit tests | `npx vitest run` | **34 files, 315 tests pass** (baseline: 28 files, 200 tests) |
| Database tests | `supabase db reset --local && supabase test db` | **8 files, 288 tests pass** (baseline: 5 files, 138 tests) |
| Migrations from scratch | `supabase db reset --local` | All migrations apply in order |
| Post-deploy SQL | `psql -f supabase/post-deploy/20261208090400_…sql` on the local DB | Applies cleanly |
| Canonical functions | `npm run check:functions` | Pass |
| Production build | `next build` | Pass |
| Dependency audit | `npm audit --omit=dev` | 8 advisories, **identical to the base branch**. None added (N7). |
| Browser check, `/refer` | Playwright/Chromium, API intercepted | Pass (see below) |

### Browser check (referrer link)

`next start` with Playwright, with the public referral APIs intercepted:

- Without a token, the page shows "not available" and makes **no** API call.
- With a token, the page:
  - removes it from the address bar after reading it (`/refer`);
  - posts it **only in request bodies**, with no `Referer` header;
  - shows who the link was issued to;
  - submits the form;
  - shows the reference and the attach step.
- Response headers on `/refer`: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`.

The local Supabase CLI started only the database in this sandbox, with no
Storage, PostgREST or Auth containers. The signed upload to Storage was
therefore covered by unit tests with a fake storage client, not end to end.

## Coverage by requirement

| Requirement | Evidence |
| --- | --- |
| **A. Zoom Connect** | |
| Recipients resolved in the DB; E.164; SA and neighbours; dedupe; exclusions counted; preferences; guardian rule; no truncation | `recipients.test.ts`, `phone.test.ts` (23), `patient_communications.test.sql` |
| Durable outbox: atomic claims, bounded retries, idempotency, reconciliation, dead letter, cancellation | `outbox.test.ts` (14), `patient_communications.test.sql` |
| Budget, segments, estimate, approval bound to the snapshot, low-credit warning, daily-limit approval check | `patient_communications.test.sql` (snapshot, estimate and daily limit), `zoomconnect.test.ts` (balance) |
| Verified API contract; HTTP 200 is not acceptance | `04-zoomconnect-api-contract.md`, `zoomconnect.test.ts` (37) |
| Partial acceptance, authentication failure, insufficient credit, malformed responses, interrupted dispatch | `zoomconnect.test.ts`, `outbox.test.ts` (adapter crash, failed recording) |
| Authenticated delivery reports | `zoomconnect-webhook.test.ts` (12) |
| No credentials, numbers or bodies in logs or stored errors | `zoomconnect.test.ts` ("no secrets in outcomes", `scrubError`) |
| Provider-independent (SMSPortal later) | `SmsProvider` interface; outbox tests use a fake provider; `sms_dispatches.provider` column |
| **B. Automations** | |
| UC01 birthdays (DOB from SA ID, leap-day policy, minors, opt-in) | `patient_communications.test.sql`, `backfill_patient_dates_of_birth` dry-run tests |
| UC02 closure announcements | Campaign snapshot, approval and cancellation: `patient_communications.test.sql`. Recipient buckets: `recipients.test.ts`. **Gap:** the `appointments_in_closure` date-range query (`recipients.ts`) has no dedicated test. |
| UC03 24 h reminders, cancelled or recalculated on reschedule | `booking_hardening.test.sql` (reschedule makes queued reminders stale) |
| **C. Native referrals** | |
| Reception capture, lifecycle enforced in the DB, append-only history | `native_referrals.test.sql` (53), `schema.test.ts` (transitions mirror the DB) |
| Matching with human confirmation | `native_referrals.test.sql` (candidates, explicit link) |
| Secure invitations (hash only, expiry, uses, revoke, identity from invitation) | `native_referrals.test.sql`, `schema.test.ts`, `server.test.ts` |
| Quarantined documents, bound key, sniffed type, size cap, deletion on failure, no public URLs | `server.test.ts` (18), `native_referrals.test.sql` |
| ACCESS no longer required; history preserved | `native_referrals.test.sql` (backfill, read-back), `access_referral_inbox.test.sql` still passes |
| **D. Booking hardening** | |
| Concurrency, tokens out of URLs and logs, reschedule, timezone, authorisation, abuse limits | `booking_hardening.test.sql`, `slots.test.ts` |
| DB-backed rate limit replaces the per-instance map | `patient_communications.test.sql` (`consume_rate_limit`) |

## Not qualified here (needs staging or production, with approval)

1. A read-only `GET /account/balance` against Zoom Connect, to confirm the base URL (runbook §4).
2. One real delivery-report callback, to settle the checksum discrepancy (N2).
3. Signed uploads to real Supabase Storage, end to end (reception and referrer).
4. The pg_cron + pg_net tick against the deployed URL.
5. The read-only production baseline (runbook §2). The DTM production project was not reachable from this session.
6. One test SMS to a practice-owned phone after SMS is switched on.
