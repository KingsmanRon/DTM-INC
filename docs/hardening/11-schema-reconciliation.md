# Production schema reconciliation and deployment

Nothing here has been run against production. Every step that writes to
production (history repair, extensions, migrations, cron jobs) needs the
practice owner's explicit approval.

Commands use Supabase CLI 3.5.0 (`npx -y supabase@3.5.0`). In 3.x the local
database is the default target and a hosted project is chosen with
`--remote` (the linked project) or `--remote=<ref>`; `--linked`, `--db-url`
and `--local` are gone or deprecated. `db push` also writes Vault secrets from
`config.toml` unless `--skip-vault` is given, so every production push below
carries `--skip-vault`. The whole procedure, Phases 0 to 6, has been rehearsed
end to end on production-shaped synthetic data: `scripts/release/rehearse-migration.sh`,
evidence in `docs/release/rehearsal/`.

## 1. What production looks like

From the owner's read-only inspection (8 December 2026). This session could
not re-run it: DTM's production project is not reachable through the Supabase
connector available here.

| Fact | Consequence |
| --- | --- |
| 1,741 active patients | Real data: no step may replay DDL or backfills blindly. |
| `access_referral_inbox` exists | Migrations through `0063` have, in effect, been applied. |
| `referrals`, `appointments`, `messaging_settings` absent | `20261207*` and `20261208*` are pending. |
| `supabase_vault` installed | Needed by `0010` and the cron secret. |
| `pg_cron`, `pg_net` not installed | Needed only to schedule the 5-minute tick (runbook §5). No migration depends on them. |
| `supabase_migrations.schema_migrations` holds 4 versions | The history does not describe the schema. |

The repository has 70 migrations. With 4 recorded, `supabase db push` would
treat about 66 as pending and start replaying from `0001`. The first
`create table` might fail cleanly. But some early migrations are not idempotent:
they replace functions with older bodies, drop and recreate policies, drop
`user_invites` and alter data. A partial replay could leave production
inconsistent. **`db push` must not be run until the history has been repaired.**

## 2. Strategy

Make the recorded history match the schema that is actually there, prove that
it matches, and only then apply the six pending migrations normally.

### Phase 0: freeze and back up

1. Record the backup position: whether PITR is enabled (do not assume it is;
   it is a paid add-on), and the time of the newest completed daily backup
   (`docs/release/prod-inspection/README.md`, "Backup configuration"). That
   time is the worst-case restore point.
2. Take a logical backup immediately before Phase 4, to an encrypted location
   the practice controls (never Git, a developer laptop or a sandbox). It holds
   real patient data:
   ```bash
   npx -y supabase@3.5.0 link --project-ref <production ref>
   npx -y supabase@3.5.0 db dump --remote --role-only -f prod-roles.sql
   npx -y supabase@3.5.0 db dump --remote -f prod-schema.sql
   npx -y supabase@3.5.0 db dump --remote --use-copy --data-only -f prod-data.sql
   ```
   Check that each file is non-empty and that `prod-data.sql` contains
   `COPY public.patients`. These dumps are what lets a restore keep custom
   roles, grants and function bodies, which a dashboard restore does too, but
   only within the same project.
3. Run the read-only inspection package (`docs/release/prod-inspection/`) and
   keep its output with the deployment record. q01 gives the recorded versions.
4. Freeze schema changes made through the dashboard until the deployment is done.

### Phase 1: read-only inventory

Run the probe. It reads only the catalog and `supabase_migrations`, never table rows.

```bash
node scripts/migration-probe.mjs > probe.sql   # then run probe.sql in the SQL editor or with psql
```

For each migration file it reports:

- `recorded`: whether the version is in the history;
- `state`:
  - `present`: every object the migration leaves behind exists;
  - `absent`: none of them exist;
  - `partial`: some exist;
  - `no_objects`: nothing it creates survives on its own (a data-only or grant-only migration, or one fully superseded by later migrations);
- `missing`: the objects that are not there.

It tracks objects to their final state: dropped objects are not expected, and a
re-created object belongs to the migration that re-created it. Qualification:

- It separates objects a migration introduces from objects it only redefines.
  Only introduced objects decide `present` or `absent`; a redefined object that
  is missing although its original migration ran makes the migration
  `partial`.
- On a fully migrated local database it reports 46 `present` and 24 `no_objects`;
  on the baseline, 40 `present`, 24 `no_objects` and the six pending `absent`.
- Mutation tests: dropping `billing_export_items` makes `0036` and `0041`
  `absent`; dropping one redefined audit policy makes `0057` `partial`.
- In a rolled-back transaction that dropped two tables, it reported the owning migration as `partial` and named the missing indexes.

**Expected result:**

| Versions | Expected state |
| --- | --- |
| `0001` to `20261016071633` | `present` or `no_objects` |
| `20261207090000` to `20261208090300` | `absent` |

**Stop** if any baseline version is `partial` or `absent`, or if any pending
version is `present` or `partial`. Write a targeted reconciliation migration for
exactly the missing or extra objects. Have it reviewed, and re-run the probe.

### Phase 2: prove the baseline matches (definitions, not just names)

The probe checks that objects exist. It does not check what they contain.
Before repairing history, compare definitions with the inspection package:

1. The baseline is already built and committed:
   `docs/release/prod-inspection/expected/baseline.tsv` (every migration up to
   and including `20261016071633`, built locally by the rehearsal script).
2. Compare production with it:
   ```bash
   node scripts/release/compare-inspection.mjs docs/release/prod-inspection/expected/baseline.tsv prod-inspection.tsv
   ```
   It compares columns, constraints, indexes, RLS policies, table and column
   grants, function definitions (`md5` of the definition and of the body),
   EXECUTE grants, SECURITY DEFINER and `search_path`, triggers, types, views,
   storage bucket configuration and storage policies. Expected: only q01 (the
   history) and platform noise listed in the package README.
3. Every difference in `public` must be explained.
   - **Production-only objects or hotfixes:** capture them in a new migration
     (`<timestamp>_capture_production_drift.sql`). The repository must describe
     production before anything new is applied.
   - **Objects missing from production:** handle them as in Phase 1.

### Phase 3: rehearse

**Done, on synthetic data** (`scripts/release/rehearse-migration.sh`, evidence
in `docs/release/rehearsal/`). On a local database built to the baseline,
seeded to production's shape (1,741 active patients, ACCESS inbox, referrals,
documents, notes, audit chain) and cut down to 4 recorded versions, it runs
Phases 1 to 6 and §3 and proves: record counts unchanged, patient rows and the
audit chain byte-identical, one canonical referral per inbox row with the
status mapping, SMS and birthdays off, DOB dry run writes nothing, pgTAP
passes on the migrated data-bearing database, the result equals a clean build
with 0 schema differences, and a pre-migration backup restores to an identical
schema with identical counts.

**Real-data rehearsal: not done, needs owner approval.** The only Supabase way
to rehearse on production data is to restore a backup into a new project,
which is billed as an extra project and puts real patient data in a second
place. If the owner approves it: same organisation and region, access limited
to people who already have production access, deleted the same day. Do not
copy production data anywhere else. Without it, the production inspection
(Phase 2) is what shows production equals the rehearsed baseline.

Do not run the pgTAP suites on any database that holds real data. They insert
fixture rows with fixed identifiers.

### Phase 4: repair the history (metadata only)

```bash
npx -y supabase@3.5.0 migration list --remote
```

```bash
VERSIONS=$(awk -F'\t' '$1 !~ /^2026120[78]/ && $2 == "f" {print $1}' prod-probe.tsv | tr '\n' ' '); echo "$VERSIONS" | wc -w
```

```bash
npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
```

```bash
npx -y supabase@3.5.0 migration list --remote
```

The first list shows the 4 recorded versions. `VERSIONS` is every baseline
version the probe reports as not recorded (60 if the 4 recorded ones are baseline versions). The last list
must show only the six pending versions without a remote entry.

Repair writes rows to `supabase_migrations.schema_migrations` only. Mark only
the versions that Phases 1 and 2 qualified. A `no_objects` version is marked
when its neighbours are `present` and its text (data, grants or replaced
definitions) has been read and judged already reflected.

To undo, run `npx -y supabase@3.5.0 migration repair --remote --status reverted <versions>`
(rehearsed in step 16).

### Phase 5: install and qualify pg_cron and pg_net

**Install** them from the dashboard (Database → Extensions → `pg_cron`, `pg_net`) or with:

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;
```

**Qualify** before scheduling anything real:

```sql
-- 1. Installed, with versions
select extname, extversion from pg_extension where extname in ('pg_cron', 'pg_net', 'supabase_vault');

-- 2. pg_cron runs a job (wait just over a minute, then check)
select cron.schedule('dtm-extension-check', '* * * * *', 'select 1');
select status, return_message from cron.job_run_details
 where jobid = (select jobid from cron.job where jobname = 'dtm-extension-check')
 order by start_time desc limit 3;                       -- expect 'succeeded'
select cron.unschedule('dtm-extension-check');

-- 3. pg_net reaches the deployed app, and the tick refuses a caller without the secret
select net.http_get('https://<site>/api/v1/internal/communications/tick') as request_id;
select status_code from net._http_response where id = <request_id>;   -- expect 401
```

A 401 proves outbound HTTPS from the database and that the endpoint is closed
to callers without the secret. The authenticated call is the scheduled job
itself (runbook §5). With SMS switched off, its `ok: true` response sends
nothing.

To roll back, run `select cron.unschedule(jobname) from cron.job where jobname like 'dtm-%';`,
then `drop extension pg_net; drop extension pg_cron;`.

### Phase 6: apply the six pending migrations

```bash
npx -y supabase@3.5.0 db push --remote --skip-vault --dry-run
```

```bash
npx -y supabase@3.5.0 db push --remote --skip-vault
```

The dry run must list exactly these six, in this order. The push asks for
confirmation; answer it at the prompt rather than with `--yes`.

1. `20261207090000_booking_audit_actions.sql`
2. `20261207090100_practice_booking.sql`
3. `20261208090000_comms_referrals_audit_actions.sql` (enum values: committed before use)
4. `20261208090100_patient_communications.sql`
5. `20261208090200_booking_hardening.sql`
6. `20261208090300_native_referrals.sql` (backfills referrals from the ACCESS inbox and deletes nothing)

If `--dry-run` lists anything else, stop and return to Phase 1.

## 3. After deployment (read-only)

- Re-run the probe. Every version should be `recorded`, and every state `present` or `no_objects`.
- Run the runbook §2 "after" queries: inbox-to-referral parity, `sms_enabled = false`, and DOB counts.
- Re-run the inspection package and compare it with `expected/after-deploy.tsv`.
- Check the exposure surface, which matches `data_api_exposure.test.sql`.
  Extension members (`pg_trgm` installs about 31 functions in `public`) are
  excluded, as in the test:
  ```sql
  select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e');   -- expect none
  select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege('anon', c.oid, 'SELECT');
  -- expect only audit_maintenance_locks (RLS on, no policy, returns no rows; pre-existing, revoke after go-live)
  ```

## 4. If something goes wrong

- **Phases 1 to 3** change nothing in production.
- **Phase 4:** run `migration repair --status reverted` on the versions just marked.
- **Phase 5:** unschedule the jobs and drop the extensions.
- **Phase 6:** every pending migration is additive, so fix forward with a new
  migration (runbook §8). Restoring a backup is the last resort: it replaces
  the whole project, takes it offline while it runs, and discards every write
  since the backup (up to about 24 hours with daily backups and no PITR).
  Record the backup time from Phase 0 before starting Phase 6.
