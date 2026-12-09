# Production schema reconciliation (9 December 2026)

**Decision: G0 done (drift found). G1 and G2 remain NO-GO.** The
reconciliation is built and rehearsed against a synthetic production-shaped
database. It cannot be approved until read-only package 2 has been run on
production and its results replace the values this branch still assumes.

Branch: `claude/production-schema-reconciliation`, from integration commit
`6a635a5`. Nothing in this branch has touched production: no permission was
revoked, no history was repaired, nothing was applied or deployed.

## 1. What G0 found and what each difference is

Origins come from `git log --all` over 124 remote branches and every PR head.
"Out-of-band" means the object exists in production but in no commit
anywhere.

| Difference | Origin | Kind | Action in this branch |
| --- | --- | --- | --- |
| History has 4 rows, none of the 64 expected | Production was built by pasting SQL into the editor, so nothing was recorded. The 4 rows came from the MCP `apply_migration` tool, under new timestamps. | Process drift. The rehearsal shows the 4 are the same SQL as repo files `0056`, `20261016071255`, `0062` and `0063`. R14 confirms this on production. | No-op ledger files under production's 4 versions keep those rows. `repair --status applied` records the 63 other repo versions as metadata only, and nothing is reverted. |
| `authenticated` has INSERT and UPDATE on `patients` and `patient_documents`; 4 `*_clinical_*` write policies | Policies come from the April scaffold (`e62b178`). `20261016071633_restrict_direct_record_writes` removes them but was **never applied** in production. | **Missing security migration (P0).** A signed-in user can bypass the RPCs and their audit entries. | Apply `20261016071633` unchanged. The app does not depend on these grants: the production branch (`a0cf9ce`) writes only through security-definer RPCs (`onboard_patient`, `update_patient_bundle`, `reassign_patient_hospital`) and the service-role `mutate_patient_document`. R11 and R12 must confirm this on production. |
| `roles_select_authenticated` policy | Out-of-band | Duplicate of `roles_read_authenticated` (`0059`): same SELECT to `authenticated` using `true` | `090000` drops it **only if** it has exactly that shape, otherwise stops. |
| 25 function fingerprints differ | Functions pasted through the editor, older versions never upgraded, or edits outside the repo | Unknown per function until R01 runs on production. In the fixture: 23 same body, 1 formatting only (`set_updated_at`), 1 older version (`try_acquire_maintenance_lock`, `0023`). | `090200` changes a function only if its code matches a repository version; anything else stops it. |
| `write_audit_entry` EXECUTE differs | Probably a grant to `PUBLIC`. Package 1 shows `PUBLIC` as `unknown (OID=0)`. | Security drift: anyone could write audit entries. | `090200` keeps only the grantees that appear in both production and the baseline, so `PUBLIC` is removed. |
| 9 extra `patient_documents` columns, 4 constraints, nullable `compression_status` without a default, a different `patient_documents_compression_pending_idx` | Out-of-band. No branch or PR has them. They support upload optimisation and source retention. | **Intentional production capability.** It must be kept. | `090000` captures them in the repository: a no-op in production, creates them in a fresh build. Types and constraint lists are **PROVISIONAL** until R03 and R05 run. |
| `file_number_reservations`: `seq` type, `reason` nullability, column order, forced RLS; `seq_positive` missing | The table was created out-of-band. `0042` later reconstructed it in the repo from how it was used, and its header asks for exactly this comparison. | Production is the original, so the repo copy is the one to correct. | `090000` makes a fresh build match production (`integer` seq, `reason not null`, forced RLS). It adds `seq_positive` as NOT VALID, then validates it, so a violating row stops it. Column order is accepted as is. |
| `patients_identity_minor_guardrails` validation state and definition | Unknown; R09 shows production's definition and how many rows fail the repo version | Pending | `090000` validates the constraint only if its definition equals the repo's. If it differs, it stops and waits for a decision. |
| `practice_settings.doctor_qualifications` default | Edited in the dashboard | Configuration; harmless | Accepted. Not changed. |
| `patient-documents` bucket file size limit | Dashboard | May be needed for the upload optimisation | Accepted. Production's value is kept, pending owner confirmation (R10 shows the real sizes). |
| Triggers, enums, views, sequences | — | Match | — |
| pg_cron and pg_net available but not installed | — | As planned | Installed only at G5 |
| 4,942 dead-lettered audit outbox events (9 Jun – 4 Aug 2026), 0 pending, 0 in the last 7 days | Historical | Investigated separately | **Untouched.** No migration reads or changes the outbox. R13 shows the counts and error classes without the payloads. The rehearsal fingerprints show the outbox is identical before and after. |

Platform noise (Supabase-owned grants and similar) is listed in
`../prod-inspection/README.md` §3. It is not application drift.

## 2. The reconciliation migrations

Each file runs in a single transaction and follows converge-or-stop: it
checks everything first and changes nothing if anything is unexpected.

| File | Does |
| --- | --- |
| `20260629072505_…`, `20261018054719_…`, `20261018054722_…`, `20261018054726_…` | Ledger only (`select 1`). Keep production's 4 recorded rows meaningful. |
| `20261016071633_restrict_direct_record_writes` (existing) | Revokes direct writes and drops the 4 clinical write policies. |
| `20261206090000_reconcile_production_drift` | Document columns and constraints, `compression_status`, the index, reservations, the minor guardrail, the duplicate roles policy. Stops with `production drift reconciliation stopped, nothing changed: …`. |
| `20261206090200_reconcile_drifted_functions` | Generated by `scripts/reconciliation/generate-function-reconciliation.mjs` from a local baseline build. See the function policy below. Stops with `function reconciliation stopped, nothing changed: …`. |

Function policy in `090200`:

1. **Pre-check.** For each of the 25 functions: it exists; its normalised
   code equals some repository version; its security mode and owner equal
   the baseline.
2. **Apply.** Re-apply the baseline definition.
3. **Settings.** Keep the stricter one: production's if the baseline sets
   none, the baseline's if production sets none, and stop on a conflict.
   For example, `set_updated_at` keeps production's `search_path=''`.
4. **EXECUTE.** Grant only to roles that hold it in both production and the
   baseline.
5. **Post-check.** Every function body equals the baseline.

The release migration `native_referrals` redefines
`documents_pending_backup(_count)`. If production's version of either
function differs from every repository version (for example, because it
reads `source_retention_status`), `090200` stops before the release could
overwrite it.

Tests: `supabase/tests/production_reconciliation.test.sql` (33 checks), and
`protected_record_writes.test.sql` for the write boundary.

## 3. Package 2: read-only SQL to run through ChatGPT's Supabase connection

File: [`inspection-2.sql`](inspection-2.sql) on branch
`claude/production-schema-reconciliation`
(`https://github.com/KingsmanRon/DTM-INC/blob/claude/production-schema-reconciliation/docs/release/reconciliation/inspection-2.sql`).

It returns catalog metadata, function source code and counts only. It
returns no patient row, name, ID number, phone number, clinical text,
document name, storage key, audit payload or secret value. Every block is a
single `SELECT`.

1. In ChatGPT, use the Supabase connection on the **production** project.
   Turn on read-only mode if the connector offers it.
2. Give it this instruction:

   > Run each block of this file that starts with `-- R00` … `-- R14`, one
   > block per `execute_sql` call, in order, exactly as written. Do not run
   > the `begin`, `set local` or `commit` lines. Do not change, combine or
   > add any SQL, and run nothing else. For each block, return the `rows`
   > value unedited as a JSON file named after its `q` value
   > (`r00_session.json`, `r01_function_classification.json`, …). If a
   > block errors, return the error text and continue with the next block.

3. Check before sharing:
   - **R02** contains the source of functions that are not in the
     repository. If any of it contains a literal key or password, redact
     the value before you pass it on.
   - **R12** reads `pg_stat_statements`, which stores normalised statements
     with no literal values. If the extension is absent, R12 returns an
     empty result.
4. Bring the files back to this session, or commit them under
   `docs/release/reconciliation/production/`.

What happens with the results:

- `node scripts/reconciliation/compare-recorded-migrations.mjs r14_migration_history.json`
  must show the 4 recorded rows as SAME.
- R01 classifies every function. A function marked `not_in_repository`,
  or one whose attributes differ beyond `config` and `execute`, needs a
  decision: either its production source is added to the repository as a
  new version (then `090200` is regenerated), or the owner approves
  replacing it.
- R03 and R05 replace the PROVISIONAL column types, defaults and constraint
  definitions in `090000` and in
  `rehearsal/production-shape.sql`. R04 shows what writes those columns.
- R08, R09 and R10 settle the reservations table, the guardrail and the
  bucket limit.
- R11 and R12 confirm that nothing writes `patients` or
  `patient_documents` directly before the revoke.
- R13 opens the separate dead-letter investigation.

Then re-run the rehearsal:

```bash
scripts/reconciliation/rehearse-reconciliation.sh
```

## 4. Rehearsal (synthetic data only)

`scripts/reconciliation/rehearse-reconciliation.sh` builds production as G0
describes it. The fixture `rehearsal/production-shape.sql` simulates every
difference, and its values are ASSUMED. The script then runs the full
sequence. Evidence: `rehearsal/evidence/`. Last run: exit 0.

| Check | Result |
| --- | --- |
| G0 comparison on the fixture | Reproduces the write grants, the extra policies and the document columns |
| Package 2 on the fixture | 23 same body, 1 formatting only, 1 older version; the 4 history rows SAME |
| Stop tests | An unknown function body stops `090200`; a changed constraint stops `090000`; nothing changed in either case |
| Dry run | Exactly the 9 versions below, in order |
| Preserved data | Fingerprints identical before and after: 1,790 patients, 597 documents including the production-only columns, audit log, 4,942 outbox events, reservations, consent, clinical notes, patient referrals |
| Security after | `authenticated` has SELECT only on `patients` and `patient_documents`. 0 clinical write policies. `roles` policy is `roles_read_authenticated` only. `write_audit_entry` not granted to `PUBLIC`. `seq_positive` and guardrail validated |
| Off switches | `sms_enabled` and `birthday_enabled` both false; doctors without MFA: 0 |
| pgTAP on the reconciled database | 324 PASS |
| Restore from the pre-push dump | Identical |
| Clean build, full pgTAP (10 files) | 375 PASS |
| Clean build compared with the reconciled database | Only the accepted differences: reservation column order, `practice_settings` default, `set_updated_at` search_path (production's stricter value kept), bucket limit |

Branch-wide qualification:

- typecheck, script typecheck, 346 unit tests, lint (0 errors), build,
  zod differential and canonical function check all pass;
- browser acceptance passes 52 of 52 (`../acceptance/`): doctor TOTP is
  required, staff MFA is optional, and the role denials and audit chain
  hold.

`node scripts/check-canonical-functions.mjs --update` rewrote 9 `supabase/functions/*.sql`
snapshots in `pg_get_functiondef` form. Their bodies are unchanged.

The MFA policy is unchanged: doctors must use MFA, and staff MFA stays
optional.

## 5. Revised G1 sequence

Replaces `../06-deployment-runbook.md` G1 steps 3–6. Pre-conditions:

- package 2 is captured and every decision in §3 is made;
- the rehearsal is re-run with no ASSUMED value left;
- G0 package 1 and R01 are re-run on the morning and show no new drift;
- the backup position is recorded and the pre-migration dumps are taken
  (G1 steps 1–2);
- the owner has approved G1.

1. Repair the history (metadata only). This marks the 63 repository versions
   production already contains as applied. It keeps the 4 recorded rows and
   marks nothing reverted.
   ```bash
   PENDING="20261016071633 20261206090000 20261206090200 20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300"; RECORDED="20260629072505 20261018054719 20261018054722 20261018054726"; VERSIONS=$(ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1 | sort -u | grep -vxF -f <(printf '%s\n' $PENDING $RECORDED) | tr '\n' ' '); echo "$VERSIONS" | wc -w
   ```
   The count must be 63.
   ```bash
   npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
   ```
2. Dry run. `--include-all` is needed because `20261016071633` sorts below
   production's newest recorded version.
   ```bash
   npx -y supabase@3.5.0 db push --remote --include-all --skip-vault --dry-run
   ```
   It must list exactly these 9, in this order. If it lists anything else,
   stop and revert the repair (`--status reverted $VERSIONS`).
   1. `20261016071633_restrict_direct_record_writes`
   2. `20261206090000_reconcile_production_drift`
   3. `20261206090200_reconcile_drifted_functions`
   4. `20261207090000_booking_audit_actions`
   5. `20261207090100_practice_booking`
   6. `20261208090000_comms_referrals_audit_actions`
   7. `20261208090100_patient_communications`
   8. `20261208090200_booking_hardening`
   9. `20261208090300_native_referrals`
3. Apply:
   ```bash
   npx -y supabase@3.5.0 db push --remote --include-all --skip-vault
   ```
   Each file is atomic, and the push stops at the first file that fails.
   - If `090000` or `090200` stops, the database stays consistent and the
     current app keeps working: it already writes only through RPCs. Capture
     the message, stop, and re-run package 2.
4. Verify (read-only):
   - the probe and package 1;
   - compare with `expected/after-reconciliation.tsv`, regenerated from the
     re-run rehearsal;
   - the runbook 08 §2 "after" queries.
5. G2 is unchanged: the app, then the post-deploy SQL
   `supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql`.

## 6. Gate decision

| Gate | Status | Closes when |
| --- | --- | --- |
| G0 | **Done: NO-GO, drift found.** Package 2 (G0b) not yet run | Package 2 results captured (§3) |
| G1 | **NO-GO** | Package 2 decisions made, PROVISIONAL values replaced, rehearsal re-run green, R11/R12 show no direct writes, backup blockers B-02 to B-04 closed, owner approval (B-07) |
| G2 | **NO-GO** | G1 complete, plus the existing G2 conditions in `../08-blocker-register.md` |

Passing tests do not mean production is ready. They show the procedure works
on the shape G0 described. Only package 2 shows whether production actually
has that shape.

Backups: the ledger records 2,951 active backed-up objects and 107 removed
originals, and the latest successful run was 9 December 2026 at 03:41 SAST.
S3 object integrity and database recovery coverage are still unqualified
(B-05, B-16, B-17).
