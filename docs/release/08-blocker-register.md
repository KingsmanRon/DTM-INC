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
| B-01 | Production reconciliation evidence. Packages 1 and 2 have run and the drift is classified (`reconciliation/README.md` §1); the exact definitions are in `20261206090000`, `20261206090200` and the fixture. Read-only package 3 (`reconciliation/inspection-3.sql`) has not run yet. | **B** (AE) | Owner, through the ChatGPT Supabase connection | Package 3: P00 24/24 and P02 25/25, and `rehearse-reconciliation.sh` still passes |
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
| B-21 | Production never applied `20261016071633_restrict_direct_record_writes`. `authenticated` can INSERT and UPDATE `patients` and `patient_documents` directly. R12 recorded 4,172 direct writes since 4 June (2,112 inserts, 2,029 renames, 29 archives, 2 patient updates). The code and deployment record place them before `f471dfc` (deployed from 18 Oct); the current app `a0cf9ce` passed upload, rename, archive and demographic edits with the restrictive grants (`reconciliation/README.md` §2). | **B** | Engineer, with owner approval | Package 3 P01 shows the direct-write counters unchanged across two or more clinic days, then the revoke is applied at G1 |
| B-22 | `write_audit_entry` EXECUTE: production is stricter than the repo (`audit_writer` and `service_role` only, R02). The repo now adopts the production grant; `authenticated` access is not restored. | V | Engineer | Closed: `20261206090200` preserves the grant; pgTAP checks it |
| B-23 | 25 functions differ from the repo. R01 classified all 25 as formatting only (R02 empty). Normalised comparison is not a semantic or security proof, so `20261206090200` also requires exact code and string-literal fingerprints. | **B** (AE) | Engineer | Package 3 P02 shows 25/25 matching; otherwise the differing function is reviewed and the migration regenerated |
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
