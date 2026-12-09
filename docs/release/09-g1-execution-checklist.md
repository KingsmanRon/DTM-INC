# G1 and G2 execution checklist: backup and migration

For the release lead and the operator. This list replaces
`06-deployment-runbook.md` G1 steps 1–6. The sequence comes from
`reconciliation/README.md` §6, and the rollback from `07-rollback-runbook.md`.
Tick each line in the deployment record, with the time and who did it.
**Stop** means: do nothing further, record the output, and tell the release
lead.

Nothing here has been run against production.

## 0. Go/no-go before G1 (every line must be true)

- [ ] **Release candidate.** The operator's checkout is the tag
      `rc-2026-12-09`. Its commit equals the head of the draft production
      release PR, and that PR's checks (Release Gate, AuthZ/RLS, Vercel)
      pass on that commit:
      ```bash
      git fetch origin tag rc-2026-12-09 && git checkout --detach rc-2026-12-09 && git rev-parse HEAD
      ```
- [ ] **Package 3, first run** (9 Dec 08:23 SAST): P00 24/24 and P02 25/25.
      Recorded in `reconciliation/evidence/package3-production.md`.
- [ ] **Package 3, second P01** (ChatGPT, read-only), taken after at least
      two full clinic days:
  - every `authenticated` count equals the first run: 2,112 inserts, 2,029
    renames, 29 archives and 2 patient updates (4,172 in total);
  - the statistics reset is still **4 June 2026, 14:03:56 UTC**.

  If any count has grown, **stop**: do not revoke. If the reset time has
  changed, restart the observation (B-21).
- [ ] **B-02 Supabase backup position.** Dashboard → Database → Backups:
  - record whether PITR is on;
  - record the time of the newest completed backup.

  If no completed backup is less than 24 h old, **stop**.
- [ ] **B-05 document backup.** In inspection q15, the newest ledger entry
      is less than 26 h old, and `documents_pending_backup_count()` is near
      zero.
- [ ] **B-04 dump location.** The owner has approved an encrypted,
      practice-controlled location. It must never be Git, a development
      sandbox, or an AI tool.
- [ ] **B-07 approval.** The owner has approved G1 in writing, for this tag
      and this window.
- [ ] **Window.** Outside clinic hours. No dashboard schema edits from now
      until G2 is complete.

## 1. Operator setup (on the operator's machine, never committed)

```bash
export PROD_REF='<production project ref>'
```
```bash
export PROD_DB_URL='<production connection string, from the dashboard>'
```
```bash
export DUMP_DIR='<the approved encrypted location, outside the Git checkout>'
```
```bash
npx -y supabase@3.5.0 link --project-ref "$PROD_REF"
```

## 2. Morning re-check (read-only, from the RC checkout)

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/reconciliation/inspection-3.sql -o prod-inspection-3-g1.tsv
```
- [ ] P00 is 24/24 `ok`, and P02 is 25/25 `ok`. Otherwise, **stop**.
- [ ] The P01 `authenticated` counts are still equal to the first run.
      Otherwise, **stop**.

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/prod-inspection/inspection.sql -o prod-inspection-g1.tsv
```
```bash
node scripts/migration-probe.mjs > probe.sql && psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f probe.sql -o prod-probe-g1.tsv
```
- [ ] Record the patient count and the document count from q15, for the
      after-check.

## 3. Pre-migration logical backup (B-03), immediately before step 4

```bash
npx -y supabase@3.5.0 db dump --remote --role-only -f "$DUMP_DIR/prod-roles.sql"
```
```bash
npx -y supabase@3.5.0 db dump --remote -f "$DUMP_DIR/prod-schema.sql"
```
```bash
npx -y supabase@3.5.0 db dump --remote --use-copy --data-only -f "$DUMP_DIR/prod-data.sql"
```
Verify the dump before going on:
```bash
for f in prod-roles prod-schema prod-data; do test -s "$DUMP_DIR/$f.sql" || echo "EMPTY: $f"; done
```
```bash
grep -cE '^COPY "public"\."(patients|patient_documents|audit_log|audit_log_outbox)"' "$DUMP_DIR/prod-data.sql"
```
```bash
grep -c 'CREATE TABLE' "$DUMP_DIR/prod-schema.sql"
```
```bash
(cd "$DUMP_DIR" && sha256sum prod-roles.sql prod-schema.sql prod-data.sql > prod-dumps.sha256 && cat prod-dumps.sha256)
```
- [ ] No file is empty.
- [ ] The COPY grep returns 4.
- [ ] The schema has tables.
- [ ] The checksums are recorded in the deployment record.

Otherwise, **stop**.

## 4. Repair the migration history (metadata only)

The 4 recorded versions are kept. Only the versions production already has
are marked applied.

```bash
PENDING="20261016071633 20261206090000 20261206090200 20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300"; RECORDED="20260629072505 20261018054719 20261018054722 20261018054726"; VERSIONS=$(ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1 | sort -u | grep -vxF -f <(printf '%s\n' $PENDING $RECORDED) | tr '\n' ' '); echo "$VERSIONS" | wc -w
```
- [ ] The count is **63**. Otherwise, **stop** before repairing.

```bash
npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
```

## 5. Dry run

```bash
npx -y supabase@3.5.0 db push --remote --include-all --skip-vault --dry-run
```
- [ ] The dry run lists exactly these 9, in this order:
  1. `20261016071633_restrict_direct_record_writes`
  2. `20261206090000_reconcile_production_drift`
  3. `20261206090200_reconcile_drifted_functions`
  4. `20261207090000_booking_audit_actions`
  5. `20261207090100_practice_booking`
  6. `20261208090000_comms_referrals_audit_actions`
  7. `20261208090100_patient_communications`
  8. `20261208090200_booking_hardening`
  9. `20261208090300_native_referrals`

If it lists anything else, revert the repair, then **stop**:
```bash
npx -y supabase@3.5.0 migration repair --remote --status reverted $VERSIONS
```

## 6. Apply

```bash
npx -y supabase@3.5.0 db push --remote --include-all --skip-vault
```
Each file is atomic, and the push stops at the first failure.
- If `20261206090000` or `20261206090200` stops, the database stays
  consistent and the current app (`a0cf9ce`) keeps working: it was
  rehearsed under the restricted grants. Copy the message, then **stop**.
- Any later failure: **stop** and fix forward with a reviewed migration.
  Nothing in G1 has a destructive down migration.
- Do not re-grant direct writes to `authenticated` to undo
  `20261016071633`. Roll it forward instead
  (`docs/internal/protected-record-rollout.md`, "Rollback").

## 7. Verify (read-only)

```bash
node scripts/migration-probe.mjs > probe.sql && psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f probe.sql -o prod-probe-after.tsv
```
```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/prod-inspection/inspection.sql -o prod-inspection-after.tsv
```
```bash
node scripts/release/compare-inspection.mjs docs/release/reconciliation/expected/after-reconciliation.tsv prod-inspection-after.tsv > compare-after.txt
```
```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/reconciliation/inspection-3.sql -o prod-inspection-3-after.tsv
```
- [ ] Every version is `recorded`, and each is `present` or `no_objects`.
- [ ] `compare-after.txt` shows only q01, platform noise, and the two
      accepted differences: the reservation column order and the
      `practice_settings` default.
- [ ] P00 shows the roles row and the seq check as reconciled.
- [ ] The patient and document counts equal step 2.
- [ ] `docs/hardening/08-runbook.md` §2 "after" queries pass, and
      `sms_enabled = false`.
- [ ] In the production app, a staff member renames one document and edits
      one patient's demographics, and both succeed.
- [ ] `GET /api/v1/internal/verify-audit-chain` with the cron secret
      returns `ok: true`.

G1 is done. The old app keeps working on the migrated database.

## 8. G2 (separate approval, after G1)

Preconditions:
- [ ] G1 is verified.
- [ ] B-06: the Vercel plan is Pro.
- [ ] B-08 to B-10 are configured.
- [ ] The owner has approved G2.

Steps:
1. Set the Vercel **Production** variables (`04-infrastructure-checklist.md`).
   Leave `BOOKING_ENABLED` and every `ZOOMCONNECT_*` and
   `ACCESS_INTEGRATION_*` variable unset.
2. Merge the production release PR (head `rc-2026-12-09`) into
   `claude/patient-onboarding-pwa-PFlAh`. Vercel keeps `a0cf9ce` for
   rollback.
3. Run the smoke test with SMS off (`docs/hardening/08-runbook.md` §7). Use
   synthetic names and practice numbers only, then `GET /health`. Doctor MFA
   is still enforced; staff MFA stays optional.
4. Withdraw the ACCESS reception actions:
   ```bash
   psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql
   ```
5. Re-run the inspection and compare it as in step 7.

G3 to G8 (referrer links, booking, worker, SMS) each keep their own approval
(`06-deployment-runbook.md`). SMS stays off.

## Rollback summary

| Point | Action |
| --- | --- |
| After step 4, before step 6 | `migration repair --remote --status reverted $VERSIONS` (metadata only) |
| Step 6 stops in a reconciliation migration | Nothing to undo. Record the message and stop. |
| After step 6 | Fix forward. Do not re-grant direct writes, and do not drop tables. |
| G2 | Vercel → promote `a0cf9ce`, then restore the two ACCESS grants (`07-rollback-runbook.md`) |
| Last resort | Restore the backup recorded in step 0, only on the owner's instruction. This loses every write since that backup. |
