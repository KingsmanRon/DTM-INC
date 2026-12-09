# Outstanding blocker register (9 December 2026)

Classes:

- **V**: Verified.
- **AC**: Awaiting configuration.
- **AE**: Awaiting external qualification.
- **AO**: Awaiting owner approval.
- **B**: Blocking production.

An item is **B** when production cannot safely go ahead without it,
whatever else it is waiting on.

| ID | Item | Class | Owner | Closes when |
| --- | --- | --- | --- | --- |
| B-01 | Production reconciliation evidence. Packages 1, 2 and 3 have run. Package 3 (9 Dec): P00 24/24, P02 25/25 (`reconciliation/evidence/package3-production.md`). | V | Owner | Closed |
| B-02 | Supabase backup position unknown: newest completed backup, and whether PITR is on. | **B** (AE) | Owner | Recorded in the deployment record. A completed backup exists from the last 24 h. |
| B-03 | No pre-migration logical backup yet | **B** (AC) | Engineer | Dumps taken immediately before G1 and verified non-empty |
| B-04 | Where the pre-migration dump (real patient data) is kept | **B** (AO) | Owner | An encrypted, practice-controlled location is approved |
| B-05 | Document backup to S3 not confirmed in production (variables, recent ledger entries) | **B** (AC) | Engineer | Inspection q15 shows a ledger entry within 26 h, and the pending count is near zero |
| B-06 | Vercel plan unknown. Hobby does not permit commercial use. | **B** (AO) | Owner | The plan is confirmed as Pro, or the upgrade is approved |
| B-07 | Owner approval for G1 and G2 (production migration, history repair, deployment, merge) | **B** (AO) | Owner | Recorded approval |
| B-08 | Production environment variables for this release (`CRON_SECRET`, `RATE_LIMIT_SECRET`, `NEXT_PUBLIC_SITE_URL`, Resend) | AC | Engineer | Set in Vercel, Production scope |
| B-09 | Supabase Auth: site URL, redirect allow-list, TOTP enabled, Resend SMTP | AC | Engineer | Checked in the dashboard |
| B-10 | DNS and e-mail: Resend domain verification, merged SPF, DKIM, DMARC `p=none` | AC | Owner and engineer | Resend shows "Verified", and a test mail passes DKIM, SPF and DMARC |
| B-11 | Clinical-note KEK offline escrow confirmed | AO | Owner | Owner confirms the escrow copy exists |
| B-12 | Real staging environment (Supabase staging project and a Vercel preview with staging variables) | AC | Engineer | Acceptance script passes there with `BYPASS_CSP=false` |
| B-13 | Zoom Connect: balance, base URL, cost per segment, provider reference, polling, bulk latency | AE | Engineer, on staging | `05-zoom-connect-qualification.md` steps 2–6 recorded. Blocks G6–G8 only. |
| B-14 | Zoom Connect delivery callback | AE (optional) | Engineer | Step 7 passes, or webhooks stay off (polling is qualified) |
| B-15 | pg_cron and pg_net in production | AO | Owner | G5 approved. Blocks reminders and campaigns only. |
| B-16 | Real-data restore rehearsal (restore to a new, billed project) | AO | Owner | Approved and done, or consciously declined |
| B-17 | Ongoing off-site database copy (PITR add-on, or a scheduled dump to S3) | AO | Owner | Decision recorded. Until then, the RPO is up to 24 h. |
| B-18 | DOB backfill apply | AO | Owner | Dry-run counts reviewed and approved |
| B-19 | `anon` holds SELECT on `public.audit_maintenance_locks`. RLS is on with no policy, so it returns nothing. Pre-existing, low risk. | AO | Engineer | Revoked in a reviewed post-release migration |
| B-20 | Supabase custom domain, if one is used, is missing from CSP `connect-src` | AE | Engineer | Confirmed that no custom domain is used, or CSP updated before G2 |
| B-21 | Production never applied `20261016071633_restrict_direct_record_writes`; `authenticated` can still INSERT and UPDATE `patients` and `patient_documents` directly. The 4,172 recorded direct writes predate `f471dfc` (`reconciliation/README.md` §2). P01 first snapshot, 9 Dec 08:23 SAST: 4,172, unchanged from package 2; statistics reset 4 Jun 14:03:56 UTC. | **B** | ChatGPT (second P01), engineer at G1 | A second P01, at least two full clinic days later, shows every `authenticated` count and the reset time unchanged (`09-g1-execution-checklist.md` §0) |
| B-22 | `write_audit_entry` EXECUTE: production is stricter than the repo (`audit_writer` and `service_role` only, R02). The repo now adopts the production grant; `authenticated` access is not restored. | V | Engineer | Closed: `20261206090200` preserves the grant; pgTAP checks it |
| B-23 | 25 functions differ from the repo in formatting only (R01). Package 3 P02: 25/25 match, including the strict code and string-literal fingerprints. | V | Engineer | Closed |
| B-24 | Out-of-band document optimisation and retention columns (9 columns, 4 checks, 1 index) | V | Engineer | Closed: exact R03 definitions in `20261206090000`; the 2,954 rows' value combinations are preserved in the rehearsal |
| B-25 | 4,942 dead-lettered audit outbox events (circuit_open, non_transient, transient_exhausted) with no matching audit-log entries; 2,030 processed | AE | Engineer | Separate investigation of historical audit completeness. Events are kept and not replayed or deleted without approval. Does not block G1. |
| B-26 | `patient-documents` bucket: production 25 MiB, private, 5 MIME types. The repo now matches (25 MiB); 0 objects exceed it. | AO | Owner | Closed unless the owner directs a different limit |

## Verified in this qualification

| Item | Evidence |
| --- | --- |
| History repair, then six migrations, on a production-shaped database with 4 recorded versions: counts unchanged, patients and audit chain byte-identical, ACCESS backfill 140/140, DOB dry run writes nothing | `rehearsal/README.md` |
| The rehearsed result equals a clean build: 0 schema differences across columns, constraints, indexes, RLS, grants, function bodies, triggers and storage | `rehearsal/evidence/compare-after-vs-clean.txt` |
| A backup restored to a separate database is identical | `rehearsal/evidence/compare-restored.txt` |
| pgTAP 342 tests on Postgres 17 and 15; 291 on the migrated, data-bearing database | `rehearsal/evidence/pgtap-*.txt` |
| Five-minute worker: authenticated call, Vault secret, schedule, overlap, timeout, suspend and resume, monitoring, watchdog alert | `worker/README.md` |
| Staging-equivalent acceptance: 52 of 52 in a real browser with real Storage, ACCESS variables unset, SMS off | `acceptance/README.md` |
| PR #133 head, CI and the release gate (scripts typecheck, dependency audits, zod differential: 4,295 cases, 0 unexpected); #134 closed as superseded | `01-release-qualification-report.md` |
