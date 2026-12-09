# Release qualification report: DTM, go-live Friday 11 December 2026

> **Update, 9 December 2026 (after packages 2 and 3):** G0 found material
> production drift, and package 2 confirmed its exact shape. The 11 December
> GO path below no longer applies. `reconciliation/README.md` holds the
> classification, the direct-write investigation and the current decision.
> The reconciliation is rebuilt on the exact production definitions,
> rehearsed (pgTAP 339 and 390, acceptance 58/58, and 20/20 for the deployed
> app under the restrictive grants), and merged into the integration branch
> (PR #135). Package 3 passed on production (P00 24/24, P02 25/25). The
> release candidate is frozen at tag `rc-2026-12-09`. G1 and G2 remain NO-GO
> until all of the following are done; G1 is executed with
> `09-g1-execution-checklist.md`:
>
> - the second direct-write observation, after two clinic days;
> - backup qualification;
> - owner approval.

**Decision as of 9 December 2026: NO-GO for production.** **GO for staging and
for the read-only production inspection.**

The release candidate itself qualified everywhere it could be tested without
production: rehearsal, Postgres 15 and 17, browser acceptance, and the worker.
Production is blocked by facts nobody has seen yet, not by known defects:

- whether production's schema still matches the baseline;
- whether a recent backup exists;
- where a pre-migration dump may be kept;
- whether document backups run;
- whether the Vercel plan permits commercial use;
- the owner's approvals.

`08-blocker-register.md` lists them as B-01 to B-07.

**The decision can become GO for gates G1 and G2 on 11 December** if, by
then:

1. The G0 inspection is clean: `compare-inspection` shows only q01 and
   platform noise, and the probe has no baseline version `partial` or
   `absent`.
2. A Supabase backup from the last 24 h is confirmed, and the pre-migration
   dumps are taken to an approved encrypted location.
3. Document backups are confirmed running, or the owner accepts going live
   without them, in writing.
4. The Vercel plan is Pro, or the upgrade is approved.
5. The owner approves G1 and G2.

SMS, reminders and birthdays (G6–G8) stay **off** at go-live whatever happens.
They wait for the Zoom Connect qualification and the worker (G5).

Passing automated tests is not the basis of this decision. The rehearsal
proves the procedure; only the G0 inspection proves that production matches
what was rehearsed.

## Release candidate

| Item | State | Class |
| --- | --- | --- |
| PR #133, draft; base `claude/friendly-tesla-mam2y7` | Qualified head `1e7955a`, which adds the release-gate workflow on top of `d9455e9`. This report's commit adds release tooling, documents, the probe fix and one type fix, and no business feature. | V |
| CI on `1e7955a` | `quality-gate`, `pgtap`, `Zod 3 → 4 validation differential`, `MIME sniff (Node 20 parity)` and Vercel preview all succeeded | V |
| PR #134 | Closed as superseded by #133, with a reference; review history kept | V |
| Release Gate workflow | Adds `typecheck:scripts`, `npm audit` (production and all), and the zod differential job. The zod differential fetches its baseline commit, so it repeats in CI. | V |
| Merge into the production branch | Not done; needs approval (G2) | AO |

## Changes made in this qualification

All of them are needed for a safe deployment; none is a business feature.

- **`scripts/migration-probe.mjs`**: separates objects a migration
  *introduces* from objects it *redefines*. Before this fix, a true baseline
  reported the native-referrals migration as `partial`, and a missing
  redefined object could go unnoticed. Mutation-tested both ways.
- **`docs/release/prod-inspection/`**: an 18-query read-only inspection, a
  comparator (`scripts/release/compare-inspection.mjs`) and expected outputs
  from before and after deployment. While qualifying it, two ordering bugs
  (`order by 1` inside aggregates) and a wrong default-ACL kind for sequences
  were found and fixed.
- **`scripts/release/rehearse-migration.sh`**: the whole doc 11 procedure,
  repeatable, on production-shaped synthetic data, with backup and restore.
- **`scripts/release/qualify-worker.sh`**, plus `docs/release/worker/`
  (`monitoring.sql`, `watchdog.sql`).
- **`scripts/release/acceptance.mjs`** and `prepare-acceptance.sh`: browser
  and integration acceptance.
- **`src/lib/backup/documents.ts`**: the `object_kind` type now includes
  `referral`, which the database already returns since `20261208090300`.
  Type fix only; runtime behaviour is unchanged.
- **`supabase/config.toml`**: TOTP enabled for the **local** stack, to match
  production. CI runs only the database.
- **Docs 11 and 08**: commands updated to Supabase CLI 3.5.0. In CLI 3.x,
  `--remote` replaces `--linked`/`--db-url`, and `db push` writes Vault
  secrets unless `--skip-vault` is given. The doc 11 §3 exposure check now
  excludes extension functions (`pg_trgm`), as `data_api_exposure` does;
  before, it would have shown 31 false positives. The "restore to a new
  project from PITR" rehearsal assumed a paid feature and is replaced.

## Findings by area

| Area | Result | Class | Detail |
| --- | --- | --- | --- |
| Schema reconciliation | Rebuilt on package 2's exact definitions, rehearsed end to end, merged; package 3 passed. Second P01 observation pending. | **B** (B-21) | `rehearsal/README.md`, `prod-inspection/README.md` |
| Backup and recovery | No off-site database copy. Supabase backup status unknown. Restore rehearsed locally. | **B** (B-02 to B-05) | `03-backup-and-recovery.md` |
| Migration rehearsal | Counts unchanged; patients and audit byte-identical; ACCESS backfill 140/140; DOB dry run writes nothing; 0 differences from a clean build; restore identical | V | `rehearsal/` |
| Postgres version | Verified on 17.12 and 15.8. Production version to be read from q00. | V / AE | `rehearsal/evidence/pgtap-postgres15.txt` |
| Permissions | pgTAP passes on the migrated, data-bearing database. No anon-executable application function. ACCESS reception actions withdrawn from every API role. | V | |
| Five-minute worker | Qualified locally: auth, Vault, schedule, overlap, timeout, suspend and resume, monitoring, alert | V locally; AO in production (G5) | `worker/README.md` |
| Campaign completion | 1,742 recipients resolved in the database. Completion time depends on Zoom Connect's bulk latency. | AE (B-13) | `worker/README.md` |
| Infrastructure | Vercel plan unknown; Hobby is non-commercial. DNS, Resend, Auth and environment checklist prepared. | **B** (B-06); AC | `04-infrastructure-checklist.md` |
| Zoom Connect | Exact steps prepared, using at most 2 of 5 credits and one practice-owned number | AE | `05-zoom-connect-qualification.md` |
| Staging acceptance | 52 of 52 on the local staging equivalent, ACCESS variables unset, real Storage | V locally; AC on real staging (B-12) | `acceptance/README.md` |
| Activation and rollback | 8 independent gates, each with a rollback | V (documented) | `06-deployment-runbook.md`, `07-rollback-runbook.md` |

## Deliverables

| Deliverable | Location |
| --- | --- |
| Release qualification report and go/no-go | this file |
| Read-only inspection SQL package | `prod-inspection/` |
| Reconciliation report and instructions | `prod-inspection/README.md` §3, `docs/hardening/11-schema-reconciliation.md` |
| Backup and recovery assessment | `03-backup-and-recovery.md` |
| Rehearsal evidence | `rehearsal/` |
| Infrastructure checklist | `04-infrastructure-checklist.md` |
| Zoom Connect qualification steps | `05-zoom-connect-qualification.md` |
| Worker qualification | `worker/` |
| Staging acceptance results | `acceptance/` |
| Production deployment runbook (gates) | `06-deployment-runbook.md` |
| Rollback runbook | `07-rollback-runbook.md` |
| Outstanding blocker register | `08-blocker-register.md` |

## Nothing done to production

During this qualification nobody applied migrations, repaired the history,
installed extensions, merged, deployed, enabled SMS, bought anything or read
patient data in production. All testing used synthetic data on local
databases.
