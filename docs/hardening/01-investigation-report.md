# Investigation and baseline report

Native referrals, booking and patient communications hardening.
Investigated 2026-12-08 on branch `claude/dtm-native-referrals-communications-hardening`.

## 1. Branches and baseline

| Item | Finding | Evidence |
| --- | --- | --- |
| Default branch | `claude/patient-onboarding-pwa-PFlAh` at `a0cf9ce` | `gh api repos/KingsmanRon/DTM-INC` |
| Feature branch | `claude/friendly-tesla-mam2y7` at `75326fc` = default + 2 commits (`b0ddf3a` booking/SMS/email, `75326fc` UI) | `git log` |
| Implementation branch | created from `75326fc` | |
| Lint | pass (pre-existing warnings only) | `npm run lint` |
| Typecheck | pass | `npm run typecheck` |
| Canonical SQL functions | pass | `npm run check:functions` |
| Unit tests | 28 files, 200 tests pass | `npm run test` |
| Build | pass | `npm run build` |
| Database qualification | every migration applied from scratch on Supabase Postgres 17 (CLI `db start`); pgTAP 5 files, 138 tests pass | `supabase test db` |

**Production schema.** The two Supabase projects reachable from this session (`DRRG`, `mtp-production`)
are not the DTM database: neither contains DTM's tables (`access_referral_inbox`, `audit_log_outbox`,
`appointments`, `practice_settings`). No patient data was read. The production migration baseline is
therefore **unverified**; the repository's migrations are treated as the expected baseline and the
historical figures in the brief (1,736 active patients, 558 dependants, ~1,653 unique potential SA
mobiles, 55 numbers needing validation) as reference only. The deployment runbook starts with a
read-only baseline query set the owner runs before applying anything.

## 2. What is already implemented (confirmed)

- **Booking** (feature branch): practice locations, types, hours, closures, appointments with a
  Postgres exclusion constraint (`tstzrange … &&` where `status='booked'`), public booking and
  cancellation by hashed manage token, staff day list, closure management.
- **SMS/email**: `src/lib/notify/zoomconnect.ts` (send-bulk, batches of 100, 15 s timeout),
  `resend.ts`, synchronous bulk route `/api/v1/messages/sms`, `sms_broadcasts` summary table.
- **Referral inbox**: `/referrals`, fed only by the signed ACCESS integration
  (`access_referral_inbox`, 0062/0063), accept/decline SECURITY DEFINER functions, pgTAP suite.
- **Platform**: hash-chained audit with a durable outbox (`audit_log_outbox`,
  `enqueue_record_mutation_audit` for in-transaction audit), private `patient-documents` bucket with
  signed-upload intents and server-side magic-byte validation, nightly S3 backup with a ledger
  (`patient_document_backups`), Vercel crons (daily), RBAC (doctor/staff/admin) in UI, API and RLS.

## 3. Incomplete

- No durable message outbox, delivery tracking, spending controls, approval, opt-out or preferences.
- No birthday automation; **patients have no date-of-birth column** (only
  `patient_account_responsible.date_of_birth`, which is the payer's, and `patient_dependants`).
- No appointment reminders, rescheduling, or staff booking.
- Referrals can only arrive from ACCESS; no reception capture, no referrer intake, no documents,
  no lifecycle beyond pending/accepted/declined, no appointment link.
- Referral documents: none (ACCESS keeps them).

## 4. Confirmed defects and vulnerabilities

| # | Severity | Defect | Evidence |
| --- | --- | --- | --- |
| D1 | High | Bulk SMS runs synchronously: sequential 100-message batches with 15 s timeouts inside a `maxDuration = 60` route. A full-practice send (~17 batches) can be killed part-way; the broadcast and audit rows are written only after all batches, so a partial send leaves no record and a retry re-sends to everyone already reached. | `src/app/api/v1/messages/sms/route.ts:20,70-95`, `zoomconnect.ts` |
| D2 | High | Public booking sends the confirmation SMS synchronously, and abuse protection is an in-memory `Map` per serverless instance. Bookings with fresh numbers each cost an SMS; the limit does not hold across instances or cold starts. | `api/v1/public/booking/appointments/route.ts:51,108`, `lib/booking/rate-limit.ts` |
| D3 | High | Staff can broadcast to up to 5,000 arbitrary pasted numbers with no approval or spend limit. | `lib/notify/recipients.ts` (`custom_numbers`) |
| D4 | High | No communication preference, opt-out or minor/guardian handling for any SMS. | `recipients.ts`; no table exists |
| D5 | Medium | "All active patients" stops after 10,000 rows without error, pages on non-unique `created_at` (rows can be skipped or repeated), and does not check `archived_at`. | `recipients.ts:63-80` |
| D6 | Medium | A provider 2xx is counted as "accepted"; per-message errors, provider message ids and delivery reports are discarded. | `zoomconnect.ts`, `messages/sms/route.ts` |
| D7 | Medium | Booking manage tokens never expire and are carried in the URL path (written to platform request logs). Referrer policy is `strict-origin-when-cross-origin` (path not leaked cross-origin) but responses are not marked `no-store`. | `book/manage/[token]`, `next.config.mjs:10` |
| D8 | Medium | Staff cancellation SMS is sent inline; failures are not retried. | `api/v1/appointments/[id]/cancel/route.ts:45` |
| D9 | Low | Referral inbox, accept/decline and patient linking exist only for ACCESS-sourced rows; a referral received by phone or email cannot be recorded in DTM. | `0063`, `/referrals` |
| D10 | Low | Phone handling is South Africa only (`normalizeSaMobile`); international African numbers are rejected. | `lib/booking/phone.ts` |

No defect was found in the exclusion constraint, closure enforcement, slot grid, timezone handling
(Africa/Johannesburg has no DST; fixed +02:00 is correct) or RLS of the booking tables.

## 5. Architectural duplication

- `practice_closures` (booking) vs any new "closure announcement" calendar: **reuse**
  `practice_closures`; announcements reference a closure.
- `sms_broadcasts` (summary only) vs a real campaign model: **superseded** by `sms_campaigns`; the
  old table and function stay for history and are no longer written.
- `access_referral_inbox` vs native referrals: see ADR 0002.
- Phone normalisation exists in `lib/booking/phone.ts` and `lib/notify/recipients.ts`:
  **consolidated** into `lib/notify/phone.ts` (libphonenumber-js).

## 6. External dependencies

| Dependency | Use | Required? |
| --- | --- | --- |
| Zoom Connect REST API | SMS send-bulk, message lookup by `dataField`, balance, credit cost analysis, delivery-report webhook (HMAC-SHA1) | For SMS only; app works without it |
| Resend | transactional email | Optional |
| Supabase (Postgres, Storage, Vault, pg_cron/pg_net) | system of record; scheduler for the 5-minute communications tick | Yes (existing) |
| Vercel | app + daily fallback cron | Yes (existing) |
| AWS S3 | document backup | Existing |
| ACCESS | optional legacy referral adapter | **No** (after this work) |

Zoom Connect facts that drive the design (documentation read 2026-12-08):
no idempotency key; each message carries a `dataField` that is searchable through
`GET /messages/all?dataField=`; send-bulk returns `{error, messageId}` per message; statuses
`SCHEDULING, SCHEDULED, UNKNOWN, SENT, FAILED, FAILED_REFUNDED, FAILED_OPTOUT, DELIVERED`;
balance is in credits; delivery reports are POSTed with `nonce`, `nonce-date`, `messageId`,
`status` and an HMAC-SHA1 `checksum` over the sorted parameters, plus an optional custom header.
The verified contract, including the `/app/` base URL question, the per-message response
handling and the non-reproducible checksum example, is in `04-zoomconnect-api-contract.md`.

## 7. Production migration risks

- Production baseline unverified (see §1). Mitigation: read-only baseline queries in the runbook;
  every new migration is additive and idempotent where possible.
- The booking migrations from `b0ddf3a` are **not yet in production** (feature branch); this work
  amends them additively rather than rewriting them, so either order applies cleanly.
- `ALTER TYPE … ADD VALUE` for new audit actions must commit before use: placed in its own migration.
- Backfilling `patients.date_of_birth` touches production patient rows: shipped as a reviewed,
  dry-run-first function, **not** run automatically by the migration.
- Revoking reception's execute on the ACCESS accept/decline functions changes behaviour for any
  deployed UI still calling them: the application must be deployed before that migration (same
  pattern as `20261016071633`).

## 8. Reuse

Audit outbox and `enqueue_record_mutation_audit`; maintenance locks; signed-upload intent pattern
and `checkDocumentContent`; `patient-documents` bucket (new `referrals/` prefix) and the S3 backup
job (extended pending set); `requireRole`; `practice_closures`; `book_appointment` rules; CRON_SECRET
internal-route pattern.

## 9. Implementation sequence

1. Docs (this report, defect register, ADRs, threat model).
2. Migrations: audit actions → communications (settings, preferences, opt-outs, campaigns,
   dispatches, events, budgets, rate limits, DOB) → booking hardening (staff booking, reschedule,
   reminder hooks, token expiry) → native referrals (+ backfill of ACCESS rows, documents, backup).
3. Libraries: phone, recipients, Zoom Connect client, outbox processor, webhook verification.
4. Routes and pages: campaigns with approval, closure announcements, birthday settings, reminder
   settings, referral capture/review/linking/booking, referrer invitations and intake.
5. Tests (unit, pgTAP), qualification, runbook, draft PR.

## 10. Acceptance criteria

See `docs/hardening/05-qualification.md`; each item in brief §10 maps to a named test.
