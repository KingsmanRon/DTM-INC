# Qualification results

Last full run on 2026-12-09 (after consolidating PR #134 and adding the staff communication controls), in an isolated container against a fresh local Supabase
Postgres 17 (`supabase db reset --local`). Every external call was mocked, and
all data was synthetic. **No SMS was sent, and no production system was
touched.**

## Results

| Check | Command | Result |
| --- | --- | --- |
| Typecheck (application) | `npx tsc --noEmit` | Pass |
| Typecheck (scripts) | `npm run typecheck:scripts` | Pass (failed before the consolidation: `sharp.WebpOptions`, TS2503) |
| Lint | `npm run lint` | Pass: 0 errors, 7 warnings, all in files this change does not touch |
| Unit tests | `npx vitest run` (vitest 5.1.2) | **37 files, 346 tests pass** (baseline: 28 files, 200 tests) |
| Database tests, including authorisation (`authz`, `data_api_exposure`) | `supabase db reset --local && supabase test db` | **9 files, 342 tests pass** (baseline: 5 files, 138 tests) |
| 1,700-recipient campaign stress test | `sms_campaign_stress.test.sql` | 24 of 24 pass (see below) |
| Migration probe | `node scripts/migration-probe.mjs` on the migrated local DB | 53 `present`, 17 `no_objects`; dropped tables reported `partial` |
| Migrations from scratch | `supabase db reset --local` | All migrations apply in order |
| Post-deploy SQL | `psql -f supabase/post-deploy/20261208090400_…sql` on the local DB | Applies cleanly |
| Canonical functions | `npm run check:functions` | Pass |
| Production build | `next build` | Pass |
| zod 3 → 4 differential | `node scripts/zod-differential/run.mjs` | 4,295 cases over 50 schemas: **0 unexpected** (see below) |
| Dependency audit | `npm audit --omit=dev` and `npm audit` | **0 vulnerabilities** in both (previously 8 production advisories, N7) |
| Browser check, `/refer` | Playwright/Chromium, API intercepted | Pass (see below) |

### Dependency upgrade

The upgrade was done without `npm audit fix --force`. Each advisory was traced
to its fixed range:

| Package | From | To | Why |
| --- | --- | --- | --- |
| next, eslint-config-next | 15.5.18 | 15.5.29 | Critical and other Next.js advisories (fixed from 15.5.29) |
| postcss (for next) | 8.4.31 bundled by next | 8.5.34 via `overrides` | next 15.5.29 still pins 8.4.31 |
| sharp | 0.34.5 | 0.35.6 | Advisory; within next's accepted range |
| zod | 3.23.8 | 4.6.7 | No patched 3.x exists. Code changes: `errorMap` → `error`, zod 4 issue paths typed as `PropertyKey`, `z.guid()` for legacy ids and a zod 3-compatible offset date-time (below) |
| ws, nanoid, fflate, source-map-js, brace-expansion | — | in-range updates | Transitive advisories |
| vitest (dev) | 2.1.9 | 5.1.2, with vite 8.4.2 | Critical tinypool and esbuild/vite advisories. The config moved to `.mts` and compiles JSX with oxc |

The type check, all unit tests, the build and every pgTAP suite were re-run
after the upgrade. No test was changed to make it pass.

### zod 3 → 4 differential (consolidated from PR #134)

`scripts/zod-differential/run.mjs` builds the pre-upgrade tree (fe6e636, with zod
3.25.76) beside this one. It runs the same 4,295 synthetic inputs through every
exported schema in both trees, then compares the outcomes: pass or fail, the
parsed data, and the application's own messages. PR #134 reported a 3,717-case
run, but its harness was never committed. This is a reproduction with a larger
case set.

| Outcome | Cases | Meaning |
| --- | --- | --- |
| Identical | 1,343 | |
| zod default wording only | 2,902 | Same result; only zod's built-in message text differs |
| Application message added | 34 | Still refused. zod 4 now shows the application's own message (for example "Patient surname is required.") where zod 3 showed only a type error |
| Expected tightening | 16 | `z.string().uuid()` is RFC 9562 in zod 4. It stays only on ids of tables new in this PR (closures, referral document intents, the public intake's referral id) |
| **Unexpected** | **0** | |

Two real differences were found and fixed, not allow-listed:

- **Legacy ACCESS and record ids.** zod 4's `.uuid()` rejects ids that zod 3
  accepted. Every pre-existing id field now uses `z.guid()`, which keeps the
  zod 3 shape.
- **Offset date-times.** zod 4's `datetime({ offset: true })` rejects
  `…T09:00+02:00` (no seconds) and `+0200` (no colon). It is used by ACCESS
  delivery `received_at`, booking times and referral `startsAt`.
  `offsetDateTime()` (`src/lib/validation/datetime.ts`) keeps zod 3's grammar
  exactly.

To check that the harness catches a real regression, the date-time fix was
reverted. The harness then failed with 2 unexpected results.

### Campaign stress test (1,700 synthetic recipients)

`sms_campaign_stress.test.sql` drives the real database functions. The
provider's per-message answers are fed in, and no provider is called.

| Scenario | What happens | Assertion |
| --- | --- | --- |
| Duplicate prevention | The same number twice in one snapshot | Refused (23505) |
| Duplicate prevention | A second approval | Refused (PT409) |
| Duplicate prevention | Two workers claiming | Never claim the same message |
| Duplicate prevention | All batches | No message is attempted twice |
| Partial provider acceptance | Batch of 500 | 450 submitted, 30 rejected, 20 unknown, kept apart |
| Interrupted processing | Worker dies after recording 200 of 500 | The other 300 expire to `unknown`, not back to the queue; the dead worker's late answer changes nothing |
| Budget exhaustion | Daily limit lowered to 1,200 mid-day | Only the remaining 230 are claimed; the next tick claims nothing; spend never exceeds the limit |
| Worker recovery | Reconcile the 320 ambiguous messages | 160 found → delivered; 160 not found twice → `needs_review`; none resent |
| End of the send day | 470 never claimed | Settled `stale` (`send_window_closed`), not carried into tomorrow; campaign completed |
| Accounting | Every message | All 1,700 end in exactly one state |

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
| Recipients resolved in the DB; E.164; SA and neighbours; dedupe; exclusions counted; preferences; no truncation | `recipients.test.ts`, `phone.test.ts` (23), `patient_communications.test.sql` |
| Durable outbox: atomic claims, bounded retries, idempotency, dead letter, cancellation | `outbox.test.ts` (14), `patient_communications.test.sql`, `sms_campaign_stress.test.sql` |
| Ambiguous submissions go to manual review and are never requeued; only the doctor resends (one more attempt) | `patient_communications.test.sql` (review, unclaimable, late lookup ignored, staff refused, one attempt), stress test |
| Budget, segments, estimate, approval bound to the snapshot, low-credit warning | `patient_communications.test.sql`, `zoomconnect.test.ts` (balance) |
| Approval fits the remaining day and month (spend, competing campaigns, queued and claimed messages, reserve for service messages); start by 18:00; never spills into the next day | `patient_communications.test.sql` (competing campaign, daily and monthly allowance, cutoff, window closure), stress test |
| Verified API contract; HTTP 200 is not acceptance | `04-zoomconnect-api-contract.md`, `zoomconnect.test.ts` (37) |
| Partial acceptance, authentication failure, insufficient credit, malformed responses, interrupted dispatch | `zoomconnect.test.ts`, `outbox.test.ts` (adapter crash, failed recording) |
| Authenticated delivery reports | `zoomconnect-webhook.test.ts` (12) |
| No credentials, numbers or bodies in logs or stored errors | `zoomconnect.test.ts` ("no secrets in outcomes", `scrubError`) |
| Provider-independent (SMSPortal later) | `SmsProvider` interface; outbox tests use a fake provider; `sms_dispatches.provider` column |
| **B. Automations** | |
| UC01 birthdays (DOB from SA ID, leap-day policy, opt-in) | `patient_communications.test.sql`, `backfill_patient_dates_of_birth` dry-run tests |
| UC01 minors: only a verified, unrevoked parent or legal guardian, never the number on the child's file; under 18 by DOB despite a stale flag; skip policy | `patient_communications.test.sql` (9 tests) |
| Staff controls: birthday opt-in and guardian record/revoke on the patient profile. Doctor and staff only (admin refused). The documents check must be confirmed, the number is stored as E.164, adults are refused, and every change is audited. Birthday SMS stay off by default | `communications.test.ts`, `communications/route.test.ts` (27 tests), `patient_communications.test.sql` (7 more) |
| UC02 closure announcements | Snapshot, approval and cancellation: `patient_communications.test.sql`. Recipient resolution: `recipients-audience.test.ts` (day boundaries, location, cancelled bookings, walk-ins, preference, practice-wide closures, 1,700 rows paged, unknown closure) |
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
4. Installing pg_cron and pg_net, and their qualification (`11-schema-reconciliation.md` Phase 5).
5. The migration probe and the definition diff against production (Phases 1 and 2). The DTM production project was not reachable from this session.
6. One test SMS to a practice-owned phone after SMS is switched on.
