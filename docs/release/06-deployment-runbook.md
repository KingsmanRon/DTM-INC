# Production deployment runbook: release of 11 December 2026

The controlling sequence for this release. Doc 11 and doc 08 hold the detail
behind each step.

Every gate needs the practice owner's explicit approval, recorded in the
"Approved by" column before anyone acts. Nothing here has been run against
production.

The gates are independent:

- each opens on its own;
- each has its own rollback (`07-rollback-runbook.md`);
- a later gate never forces an earlier one open.

## People and preconditions

- **Operator:** an authorised engineer with production database access and
  Supabase CLI 3.5.0 (`npx -y supabase@3.5.0`).
- **Approver:** the practice owner (doctor).
- **Freeze:** no dashboard schema edits from G0 until G2 is complete.
- **Quiet window:** G1 and G2 run outside clinic hours.
- **Blockers:** every item marked **Blocking production** in
  `08-blocker-register.md` is closed.

## Gates

| Gate | Opens | Prerequisite | Approved by | Done |
| --- | --- | --- | --- | --- |
| G0 | Read-only inspection, backup confirmation | none (read-only) | | |
| G1 | Database: history repair, six migrations | G0 clean, backup recorded, pre-migration dump taken | | |
| G2 | App deployment and ACCESS withdrawal | G1 | | |
| G3 | Native referrals: referrer links issued to outside practices | G2 | | |
| G4 | Public online booking | G2 | | |
| G5 | Five-minute worker (pg_cron + pg_net) | G2 | | |
| G6 | Bulk SMS (campaigns) | G5, Zoom Connect qualification passed | | |
| G7 | Appointment reminders | G6 | | |
| G8 | Birthday SMS | G6 | | |
| (separate) | Date-of-birth backfill, apply | G2, dry-run counts reviewed | | |

SMS (G6–G8) and birthdays stay **off** at go-live. Every migration leaves
`sms_enabled = false` and `birthday_enabled = false`.

---

## G0: inspect (read-only, a day before)

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/prod-inspection/inspection.sql -o prod-inspection.tsv
```

```bash
node scripts/migration-probe.mjs > probe.sql && psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f probe.sql -o prod-probe.tsv
```

```bash
node scripts/release/compare-inspection.mjs docs/release/prod-inspection/expected/baseline.tsv prod-inspection.tsv > compare-prod.txt
```

Go/no-go for G1:

- the only differences are q01 and the platform noise listed in
  `prod-inspection/README.md` §3;
- the probe shows no baseline version `partial` or `absent`, and all six
  pending versions `absent`;
- q15 confirms the active-patient count and zero duplicate file numbers;
- the Supabase backup position is recorded (`03-backup-and-recovery.md` §3).

If production differs, stop. Reconcile with a reviewed migration and repeat G0.

## G1: database

> **Superseded in part (9 December 2026).** G0 found production drift. Steps
> 3–6 below are replaced by `reconciliation/README.md` §6: repair 63
> versions, then `db push --include-all`, which must list exactly 9
> migrations (the never-applied `20261016071633`, the two reconciliation
> migrations, and the six release migrations). G1 stays NO-GO until
> package 3 meets `reconciliation/README.md` §4, B-02 to B-04 are closed and
> the owner has approved.

1. Record the time of the newest completed Supabase backup and whether PITR
   is on.
2. Take the pre-migration logical backup to the approved encrypted location:
   ```bash
   npx -y supabase@3.5.0 link --project-ref <production ref>
   ```
   ```bash
   npx -y supabase@3.5.0 db dump --remote --role-only -f prod-roles.sql
   ```
   ```bash
   npx -y supabase@3.5.0 db dump --remote -f prod-schema.sql
   ```
   ```bash
   npx -y supabase@3.5.0 db dump --remote --use-copy --data-only -f prod-data.sql
   ```
3. Repair the history (metadata only):
   ```bash
   npx -y supabase@3.5.0 migration list --remote
   ```
   ```bash
   VERSIONS=$(awk -F'\t' '$1 !~ /^2026120[78]/ && $2 == "f" {print $1}' prod-probe.tsv | tr '\n' ' '); echo "$VERSIONS" | wc -w
   ```
   ```bash
   npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
   ```
4. Dry run. It must list exactly the six versions `20261207090000`,
   `20261207090100`, `20261208090000`, `20261208090100`, `20261208090200` and
   `20261208090300`. Anything else: stop and revert the repair.
   ```bash
   npx -y supabase@3.5.0 db push --remote --skip-vault --dry-run
   ```
5. Apply (answer the confirmation prompt):
   ```bash
   npx -y supabase@3.5.0 db push --remote --skip-vault
   ```
6. Verify (read-only):
   - run the probe: every version `recorded`, and every version `present` or
     `no_objects`;
   - compare the inspection with `expected/after-deploy.tsv`. Expected: only
     q01 and, until G2 step 4, the `execute` grants on
     `accept_access_referral` and `decline_access_referral`;
   - run the runbook 08 §2 "after" queries: every inbox row has a canonical
     referral, `sms_enabled = false`, and the patient count is unchanged.

The old app keeps working on the migrated database: all six migrations are
additive.

## G2: application

1. Set the Vercel **Production** variables (`04-infrastructure-checklist.md`).
   Leave `BOOKING_ENABLED` and every `ZOOMCONNECT_*` and `ACCESS_INTEGRATION_*`
   variable unset.
2. With approval, merge PR #133 into the integration branch, then into the
   production branch. Or promote the qualified preview build. Vercel keeps
   the previous deployment for rollback.
3. Run the smoke test with SMS off (runbook 08 §7) using synthetic names and
   practice numbers only, and `GET /health`.
4. Withdraw the ACCESS reception actions:
   ```bash
   psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql
   ```
5. Re-run the inspection and compare it with `expected/after-deploy.tsv`.
   Only q01 and platform noise may differ.

## G3: native referrals to outside practices

Reception referrals (phoned, e-mailed, handed in) are live from G2. G3 is
the first **referrer link** issued to an outside GP.

1. Issue one link to a cooperating GP from `/referrals/invitations`
   (one use, 7 days).
2. Confirm that the submission arrives, that its upload is "Not yet checked",
   and that release works.

## G4: public online booking

1. Set `BOOKING_ENABLED=true` and redeploy.
2. Make one booking on a practice-owned number, look it up, cancel it.
   With SMS off, nothing is sent and the e-mail confirmation goes through
   Resend.

## G5: five-minute worker

Follow `worker/README.md` "Production commands":

1. install the extensions;
2. add the Vault secrets in the dashboard;
3. confirm the 401 reachability check;
4. schedule the tick, then the watchdog;
5. run the monitoring query after 10 minutes.

## G6: bulk SMS

1. `05-zoom-connect-qualification.md` steps 2–6 passed on staging. Set
   `credit_rates` to the measured rate.
2. Set `ZOOMCONNECT_EMAIL`, `ZOOMCONNECT_TOKEN` and `ZOOMCONNECT_API_BASE`
   (Production scope) and redeploy.
3. The doctor sets the daily and monthly credit limits and the campaign caps
   in `/messages` → Settings, then switches SMS on.
4. First campaign: `selected_numbers`, the practice's own number only. Confirm
   it is submitted and reaches a final status. Only then send a patient
   campaign.

## G7: reminders

The doctor turns reminders on in `/messages` → Settings (offset 1,440 minutes
by default). Next morning, check that reminders were queued and sent for that
day's appointments (monitoring query: no backlog).

## G8: birthdays

Prerequisite: birthday consent is being recorded on patient files
(`sms_birthday` defaults to off), and the guardian rules for minors are
understood: SMS goes only to a verified guardian.

The doctor turns birthdays on and sets the send time. Next day, check that
only consenting patients were queued.

## Date-of-birth backfill (separate approval)

```sql
select * from public.backfill_patient_dates_of_birth(false);  -- dry run: review the counts with the practice
select * from public.backfill_patient_dates_of_birth(true);   -- only after approval
```

The function fills empty dates of birth only, from valid SA ID numbers, and
writes one audit event. Patients with an ambiguous century (304 in the
rehearsal) or no SA ID are left empty for reception to complete.
