# Production read-only inspection package

Refreshes the production facts that the release depends on, before anything
is written. It reads catalog metadata and aggregate counts only. It returns no
patient row, name, ID number, phone, clinical text, document name, storage key
or secret.

| File | Purpose |
| --- | --- |
| `inspection.sql` | 18 read-only queries (q00–q17). Each returns one row: `q`, `rows` (jsonb). |
| `expected/baseline.tsv` | What production should return **before** deployment: every migration up to `20261016071633`, built locally. |
| `expected/after-deploy.tsv` | What it should return **after** the six migrations and the post-deploy SQL. |
| `../../../scripts/release/compare-inspection.mjs` | Compares two outputs by object key and lists missing, extra and changed objects. |
| `../../../scripts/migration-probe.mjs` | Per-migration present/absent/partial report (doc 11, Phase 1). |

Both expected files come from `scripts/release/rehearse-migration.sh`. The
counts in them (q15) are from synthetic data and are informational only.

## 1. Run it

### Option A: psql (preferred)

An authorised engineer runs it with the production connection string from the
Supabase dashboard (Connect → Session pooler). The script opens a `READ ONLY`
transaction, so Postgres itself refuses any write.

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f docs/release/prod-inspection/inspection.sql -o prod-inspection.tsv
```

```bash
node scripts/migration-probe.mjs > probe.sql
```

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' -f probe.sql -o prod-probe.tsv
```

### Option B: an SQL connector (for example ChatGPT's Supabase connection)

Run each block that starts with `-- Q..` as one statement. Skip the `begin`,
`set local` and `commit` lines; every block is a single `SELECT`. Save each
result's `rows` value as `<q>.json` in one folder (`q00_session.json`,
`q01_migration_history.json`, …). `compare-inspection.mjs` reads that folder
the same way it reads a TSV.

The connector must use a role that can read the catalog (`postgres` in the SQL
editor). Do not give an external tool a role that can write: this package does
not need one.

### Backup configuration (not visible in SQL)

Record from the dashboard (Database → Backups) or the Management API with a
personal access token:

```bash
curl -s -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" "https://api.supabase.com/v1/projects/$PROJECT_REF/database/backups" | jq '{region, pitr_enabled, walg_enabled, backups: [.backups[] | {inserted_at, status, is_physical_backup}]}'
```

Record: whether PITR is enabled, the newest backup with `status = "COMPLETED"`
and its time, and how many daily backups are listed. See
`docs/release/03-backup-and-recovery.md`.

## 2. Expected output structure

Every row in `rows` has a key `k`. The comparison matches rows by `k`.

| q | One row per | Main fields |
| --- | --- | --- |
| q00_session | the session | `database`, `server_version`, `read_only` (must be `on`), `in_recovery`, `ran_at` |
| q01_migration_history | recorded version | `name`, `statements`, `statements_md5` |
| q02_extensions | extension (installed, plus pg_cron, pg_net, supabase_vault, pgcrypto, pg_stat_statements) | `installed` (version, or null), `schema`, `default_version` |
| q03_tables | table in public, storage, supabase_migrations | `kind`, `owner`, `rls`, `rls_forced`, `columns`, `columns_md5` |
| q04_columns | column | `position`, `type`, `not_null`, `default`, `identity`, `generated` |
| q05_constraints | constraint | `type`, `validated`, `definition` |
| q06_indexes | index | `table`, `definition` |
| q07_policies | RLS policy (public, storage) | `command`, `permissive`, `roles`, `using`, `with_check` |
| q08_table_privileges | table/sequence and grantee (and column grants) | `privileges` |
| q09_functions | function | `kind`, `returns`, `language`, `security_definer`, `volatility`, `config`, `owner`, `execute`, `definition_md5`, `body_md5` |
| q10_triggers | trigger | `definition`, `enabled` |
| q11_types | enum or domain | `enum` labels, or the domain definition |
| q12_views_sequences | view or sequence | `type`, view definition hash or sequence settings |
| q13_roles | non-system role | `login`, `superuser`, `bypass_rls`, `inherit`, `member_of`, `config` (no passwords) |
| q14_storage | bucket | `public`, `file_size_limit`, `allowed_mime_types`, object `count`, `bytes` (referral prefix separate) |
| q15_counts | aggregate | `v`: counts only (patients by status, id_type, minors, file-number format and duplicates; inbox by status; referrals; documents; notes; audit; outbox; users by role/MFA; backup ledger; maintenance locks) |
| q16_cron_vault | cron jobs, vault secret names | job schedule and command; secret **names** only |
| q17_exposure | check | anon EXECUTE on application functions, anon-readable tables with their RLS and anon policies, authenticated SECURITY DEFINER functions, tables without RLS |

## 3. Compare and interpret

```bash
node scripts/release/compare-inspection.mjs docs/release/prod-inspection/expected/baseline.tsv prod-inspection.tsv > compare-prod.txt
```

The tool exits 1 when there are schema differences and prints, per query,
`same`, `info` or `DIFF` with each missing, extra or changed object. It ignores
fields that legitimately differ by platform: extension `default_version`,
storage counts and sizes, and the stored statements of repaired versions.

| Difference | Meaning | Action |
| --- | --- | --- |
| q01: only 4 versions recorded, the rest missing | Expected: the 8 December finding. | Confirm which 4 are recorded. The repair (doc 11, Phase 4) marks the rest. |
| q02: `pg_cron`/`pg_net` not installed | Expected. | Install only at activation gate G5, with approval. |
| Anything in `public` (q03–q12) | The production schema is not the repository baseline. | **Stop.** Explain each one. A production-only hotfix is captured in a reviewed `capture_production_drift` migration; a missing object is reconciled with a targeted migration. Re-run until no `public` difference remains. |
| q09 `definition_md5`/`body_md5` differ on a function | Same name, different code: a dashboard hotfix or an older body. | **Stop.** Fetch that one definition (`select pg_get_functiondef('public.<fn>(<args>)'::regprocedure)`) and reconcile it. |
| q08 or q09 `execute` differ | Grants differ. | **Stop.** Grants are part of the security model (`data_api_exposure`). |
| `storage.*` system tables, functions or `supabase_*` roles | Platform version differs from the local stack. | Informational. Bucket configuration (q14) and storage **policies** (q07) must match. |
| q15 counts | Informational. | Confirm 1,741 active patients (or the current figure), zero duplicate file numbers, and the inbox totals. These are the "before" figures in the deployment record. |
| q17: anon SELECT on `audit_maintenance_locks` | Known, pre-existing. RLS is on with no policy, so it returns no rows. | Recorded as a low finding; revoke after go-live. |

After deployment, compare against `expected/after-deploy.tsv` the same way.
Only q01 (repaired versions have no stored statements) and platform noise
should differ.

## 4. What the rehearsal proved with this package

`docs/release/rehearsal/evidence/` (synthetic data, local Supabase 17.12):

- the "before" output of a database cut down to 4 recorded versions differs
  from the baseline only in q01 (60 versions);
- after repair, push and post-deploy SQL, the output equals a clean build of
  the release with **0 schema differences**;
- a backup restored into a separate database equals the pre-migration schema.
