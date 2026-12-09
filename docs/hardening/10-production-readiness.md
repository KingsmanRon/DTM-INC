# Production readiness

Updated 2026-12-09, after consolidating PR #134 and adding the staff communication controls.

**Verdict: not production-ready yet.** The code is ready for staging. Every
local gate passes (`05-qualification.md`):

- 346 unit tests;
- 342 database tests, across 9 suites including authorisation and the 1,700-recipient stress test;
- the application and scripts type checks, lint and the production build;
- the zod 3 → 4 differential: 4,295 cases, 0 unexpected;
- `npm audit` and `npm audit --omit=dev` at 0.

Production cannot be qualified from here. Its migration history has to be
reconciled before anything is applied, and the items below need staging or
production access, each with the practice's approval.

## What the evidence supports

- **No known dependency advisories.** Next.js 15.5.29, zod 4, sharp 0.35 and
  vitest 5 were upgraded without `--force`, and the full suite was re-run.
- **zod 4 accepts what zod 3 accepted**, apart from 16 deliberate tightenings
  on ids of new tables. Legacy ACCESS ids and offset date-times keep their
  old rules (N15).
- **The SMS outbox cannot double-send or silently lose a message.**
  - Claims are atomic, and every message has a dedupe key.
  - A dead worker's late answer is ignored.
  - An ambiguous submission is reconciled by reference. If it cannot be
    found, it goes to a doctor-reviewed queue. It is **never requeued
    automatically** (N11).
- **Campaign spend is bounded and predictable** (N12).
  - Approval counts the money already spent, other approved campaigns,
    queued and claimed messages, and a reserve for reminders and
    confirmations, for both the practice day and the month.
  - A campaign must start by 18:00.
  - Anything not sent by the end of its approved day is closed and reported,
    not carried into the next day.
- **Minors get birthday wishes only through a verified parent or legal
  guardian** recorded by staff on the patient profile (N13, N16). The number
  on a child's file is never assumed to be a guardian's. Birthday SMS stay
  off for the practice until a doctor switches them on.
- **Referrals no longer depend on ACCESS.** ACCESS history is backfilled, and
  nothing is deleted.
- **Booking tokens stay out of URLs and logs**, and rate limiting is shared
  across instances.

## Blocking items before production

| # | Item | Owner | How |
| --- | --- | --- | --- |
| 1 | **Reconcile the migration history.** Production records 4 versions, so `db push` would replay ~66 migrations. Steps: run the probe and the definition diff, rehearse on a PITR restore, repair the history, then apply exactly six migrations. | Engineer, with owner approval | `11-schema-reconciliation.md` Phases 0–4 and 6 (N14) |
| 2 | **Install and qualify `pg_cron` and `pg_net`, and schedule the 5-minute tick.** Campaigns depend on it: messages unsent by the end of their day are closed, and the daily Vercel cron alone would leave most of a large campaign unsent. | Engineer | Phase 5; runbook §5 |
| 3 | Confirm the Zoom Connect base URL with a read-only balance call | Engineer | Runbook §4 |
| 4 | End-to-end signed uploads to real Storage (reception and referrer), and the referral flow on staging | Engineer | Runbook §7 on staging |
| 5 | Validate a real delivery-report callback, or leave the webhook unconfigured (polling suffices) | Engineer | Runbook §4, finding N2 |
| 6 | Set spend limits to the practice's real volumes and send one test SMS to a practice phone. A 1,700-recipient closure notice needs a daily limit of at least ~1,700 plus the reserve on its day. | Doctor | `/messages` → Settings; `09-cost-assessment.md` |

## Non-blocking follow-ups

- Sweep unfinalized objects under `referrals/` older than one day (N6).
- Remove the unused ACCESS accept/decline routes once the rollback window has passed (N8).
- Decide whether to keep the ACCESS adapter running. The ADR makes it optional.
- Seven pre-existing lint warnings, in files this change does not touch.

## Approvals still required (not done)

None of the following has been done:

- repairing the production migration history;
- installing extensions;
- applying migrations;
- deploying;
- running the DOB backfill;
- scheduling the tick;
- switching SMS on;
- sending any real SMS;
- merging.

PR #133 stays a draft until the blocking items are independently qualified.
