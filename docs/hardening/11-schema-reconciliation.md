# Production schema reconciliation and deployment

Nothing here has been run against production. Every step that writes to
production (history repair, extensions, migrations, cron jobs) needs the
practice owner's explicit approval.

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

1. Confirm point-in-time recovery is enabled, and note the restore window.
2. Take dumps and store them encrypted, outside the project:
   ```bash
   supabase db dump --linked --schema-only -f prod-schema.sql
   supabase db dump --linked --role-only -f prod-roles.sql
   supabase db dump --linked --data-only -f prod-data.sql
   ```
3. Record the four recorded versions:
   `select version, name from supabase_migrations.schema_migrations order by version;`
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

- On a fully migrated local database it reports 53 `present` and 17 `no_objects`.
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
Before repairing history, compare definitions:

1. Build the baseline locally. Apply the migrations up to and including
   `20261016071633` to a fresh local database: temporarily move the six pending
   files out of `supabase/migrations`, then run `supabase db reset --local`.
2. Compare the production schema with it. Load `prod-schema.sql` into a scratch
   local database and run `migra`, or `supabase db diff`, between the two
   databases. Ignore Supabase-managed schemas (`auth`, `storage`, `realtime`,
   `extensions`, `graphql*`, `vault`).
3. Compare function bodies. Run this on both databases and diff the output:
   ```sql
   select p.proname, pg_get_function_identity_arguments(p.oid) as args,
          md5(pg_get_functiondef(p.oid)) as def_md5
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
    order by 1, 2;
   ```
4. Every difference must be explained.
   - **Production-only objects or hotfixes:** capture them in a new migration
     (`<timestamp>_capture_production_drift.sql`). The repository must describe
     production before anything new is applied.
   - **Objects missing from production:** handle them as in Phase 1.

### Phase 3: rehearse on a restored copy

Restore the Phase 0 backup into a **new, access-restricted project** in the
same organisation and region (Supabase "Restore to a new project" from PITR).
This copy holds real patient data. Limit access to the people who already have
production access, keep it no longer than the rehearsal, and delete it
afterwards.

On the copy, run Phases 1 to 6 end to end and record:

- the time each step takes;
- that `patients`, `access_referral_inbox` and `audit_log` row counts are unchanged;
- that the native referrals backfill creates one `referrals` row per inbox row;
- the date-of-birth backfill dry-run counts.

Then run the read-only checks in §3.

Do not run the pgTAP suites on any copy that holds real data. They insert
fixture rows with fixed identifiers. They are qualified locally (see
`05-qualification.md`).

### Phase 4: repair the history (metadata only)

```bash
supabase link --project-ref <production ref>
supabase migration list            # remote column shows the 4 recorded versions
supabase migration repair --status applied 0001 0002 0003 … 20261016071633   # baseline versions only
supabase migration list            # only the six pending versions remain unapplied
```

Repair writes rows to `supabase_migrations.schema_migrations` only. Mark only
the versions that Phases 1 and 2 qualified. A `no_objects` version is marked
when its neighbours are `present` and its text (data, grants or replaced
definitions) has been read and judged already reflected.

To undo, run `supabase migration repair --status reverted <version>`.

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
supabase db push --dry-run   # must list exactly these six, in this order
supabase db push
```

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
- Check the exposure surface, which matches `data_api_exposure.test.sql`:
  ```sql
  select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE');   -- expect none
  select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege('anon', c.oid, 'SELECT'); -- expect none
  ```

## 4. If something goes wrong

- **Phases 1 to 3** change nothing in production.
- **Phase 4:** run `migration repair --status reverted` on the versions just marked.
- **Phase 5:** unschedule the jobs and drop the extensions.
- **Phase 6:** every pending migration is additive, so fix forward with a new
  migration (runbook §8). Restoring from PITR is the last resort, because it
  discards every write made since the restore point. Record that point before
  starting Phase 6.
