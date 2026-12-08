# Production readiness

**Verdict: not production-ready yet.** The code is ready for staging. Every
local gate passes (`05-qualification.md`), but the evidence needed for
production does not exist yet. Six items have to be closed in staging or
production, each with the practice's approval.

## What the evidence supports

- The SMS outbox can't double-send or silently lose a message:
  - claims are atomic;
  - every message has a dedupe key;
  - an unknown outcome is reconciled by reference, not resent;
  - unresolvable messages go to a doctor-reviewed queue.
- Spend is bounded in the database: kill switch, daily, monthly and per-campaign
  limits, a doctor approves an exact snapshot, and public booking
  confirmations have their own caps.
- The Zoom Connect contract is documented from the official sources. Every
  failure mode the brief names has a test, all against mocks.
- Referrals no longer depend on ACCESS:
  - reception capture, referrer links, quarantined documents, a DB-enforced
    lifecycle and human-confirmed linking all work on the native model;
  - ACCESS history is backfilled, and nothing is deleted.
- Booking tokens stay out of URLs, logs and Referer headers. Rate limiting is
  shared across instances.

## Blocking items before production

| # | Item | Owner | How |
| --- | --- | --- | --- |
| 1 | Read-only production baseline (DTM's project was not reachable from this session) | Practice / engineer | Runbook §2 |
| 2 | Confirm the Zoom Connect base URL with a read-only balance call | Engineer | Runbook §4 |
| 3 | End-to-end signed uploads to real Storage (reception and referrer), and the referral flow on staging | Engineer | Runbook §7 on staging |
| 4 | Real delivery-report callback validated, or the webhook left unconfigured (polling suffices) | Engineer | Runbook §4, finding N2 |
| 5 | Dependency advisories on the base branch: Next.js (critical), sharp, zod and others | Engineer | Separate upgrade change, with its own regression run (N7) |
| 6 | Set spend limits to the practice's real volumes and send one test SMS to a practice phone | Doctor | `/messages` → Settings; cost assessment |

## Non-blocking follow-ups

- Sweep unfinalized objects under `referrals/` older than one day (N6).
- Add a test for the `appointments_in_closure` recipient query.
- Remove the unused ACCESS accept/decline routes once the rollback window has passed (N8).
- Decide whether to keep the ACCESS adapter running at all. The ADR makes it optional; the decision is the practice's.

## Approvals still required (not done)

Applying migrations to production, deploying, running the DOB backfill,
scheduling the tick, switching SMS on, and merging into the default branch.
