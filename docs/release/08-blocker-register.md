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
| B-01 | G0 ran on 9 December and found material drift (`reconciliation/README.md` §1). Read-only package 2 (`reconciliation/inspection-2.sql`) has not been run yet. | **B** (AE) | Owner, through the ChatGPT Supabase connection | Package 2 results are captured, PROVISIONAL values in `20261206090000` and the fixture are replaced, and `rehearse-reconciliation.sh` passes again |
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
| B-21 | Production never applied `20261016071633_restrict_direct_record_writes`. `authenticated` can INSERT and UPDATE `patients` and `patient_documents` directly, bypassing the RPC audit. | **B** | Engineer, with owner approval | Applied at G1 after R11 and R12 confirm there are no direct writers |
| B-22 | `write_audit_entry` EXECUTE differs in production (probably `PUBLIC`) | **B** | Engineer | `20261206090200` removes it at G1; package 1 shows `PUBLIC` as `unknown (OID=0)` |
| B-23 | Each of the 25 drifted functions is classified by R01. Any `not_in_repository` function has an owner decision. | **B** (AE) | Engineer and owner | `20261206090200` is regenerated if needed and its pre-check passes on the rehearsal |
| B-24 | Out-of-band document optimisation and retention columns: confirm their exact definitions and what writes them (R03–R05) | **B** (AE) | Engineer | `20261206090000` matches production exactly |
| B-25 | 4,942 historical dead-lettered audit outbox events | AE | Engineer | Separate investigation from R13. The events are kept and not replayed or deleted without approval. Does not block G1. |
| B-26 | `patient-documents` bucket size limit differs from the repo | AO | Owner | Production value confirmed as intended (R10) |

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
