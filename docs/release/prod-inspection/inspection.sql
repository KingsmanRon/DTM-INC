-- DTM production read-only inspection (release 2026-12-11)
--
-- Reads catalog metadata and aggregate counts only. It returns no patient
-- row, no name, ID number, phone, address, clinical text, document name,
-- storage key or secret. Every statement is a single SELECT that returns
-- one row: (q text, rows jsonb).
--
-- psql (authorised engineer, production connection string from the
-- Supabase dashboard; the transaction below is READ ONLY, so any write
-- would be refused by Postgres itself):
--
--   psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' \
--        -f docs/release/prod-inspection/inspection.sql -o prod-inspection.tsv
--
-- An SQL connector that runs one statement at a time: run each block that
-- starts with "-- Q.." on its own and save its `rows` value as <q>.json.
-- Skip the BEGIN/SET/COMMIT lines; each block is read-only on its own.
--
-- Compare with the expected baseline:
--   node scripts/release/compare-inspection.mjs \
--        docs/release/prod-inspection/expected/baseline.tsv prod-inspection.tsv

begin transaction isolation level repeatable read read only;
set local statement_timeout = '60s';
set local lock_timeout = '2s';

-- Q00 Session: confirms where this ran, and that it ran read-only.
select 'q00_session' as q, jsonb_build_array(jsonb_build_object(
  'k', 'session',
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'read_only', current_setting('transaction_read_only'),
  'in_recovery', pg_is_in_recovery(),
  'timezone', current_setting('TimeZone'),
  'ran_at', now()::text)) as rows;

-- Q01 Migration history: what supabase_migrations records (no SQL text, only
-- a fingerprint of it).
select 'q01_migration_history' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', m.version,
  'name', to_jsonb(m) ->> 'name',
  'statements', coalesce(jsonb_array_length(to_jsonb(m) -> 'statements'), 0),
  'statements_md5', md5(coalesce((to_jsonb(m) -> 'statements')::text, ''))) order by m.version), '[]') as rows
from supabase_migrations.schema_migrations m;

-- Q02 Extensions: installed, and whether pg_cron / pg_net can be installed.
select 'q02_extensions' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', a.name,
  'installed', a.installed_version,
  'default_version', a.default_version,
  'schema', (select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = a.name))
  order by a.name), '[]') as rows
from pg_available_extensions a
where a.installed_version is not null or a.name in ('pg_cron', 'pg_net', 'supabase_vault', 'pgcrypto', 'pg_stat_statements');

-- Q03 Tables: RLS flags, owner and a fingerprint of the column list.
select 'q03_tables' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', n.nspname || '.' || c.relname,
  'kind', c.relkind,
  'owner', pg_get_userbyid(c.relowner),
  'rls', c.relrowsecurity,
  'rls_forced', c.relforcerowsecurity,
  'columns', (select count(*) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped),
  'columns_md5', (select md5(string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull::text
                                        || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' order by a.attnum))
                    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                   where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped))
  order by n.nspname, c.relname), '[]') as rows
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ('public', 'storage', 'supabase_migrations') and c.relkind in ('r', 'p', 'v', 'm');

-- Q04 Columns (public schema), for explaining any Q03 fingerprint difference.
select 'q04_columns' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', c.relname || '.' || a.attname,
  'position', a.attnum,
  'type', format_type(a.atttypid, a.atttypmod),
  'not_null', a.attnotnull,
  'default', pg_get_expr(d.adbin, d.adrelid),
  'identity', nullif(a.attidentity, ''),
  'generated', nullif(a.attgenerated, ''))
  order by c.relname, a.attnum), '[]') as rows
from pg_attribute a
join pg_class c on c.oid = a.attrelid
join pg_namespace n on n.oid = c.relnamespace
left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped;

-- Q05 Constraints (public): primary/foreign keys, checks, uniques, exclusions.
select 'q05_constraints' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', c.relname || '.' || k.conname,
  'type', k.contype,
  'definition', pg_get_constraintdef(k.oid),
  'validated', k.convalidated)
  order by c.relname, k.conname), '[]') as rows
from pg_constraint k
join pg_class c on c.oid = k.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public';

-- Q06 Indexes (public and storage).
select 'q06_indexes' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', i.schemaname || '.' || i.indexname,
  'table', i.tablename,
  'definition', i.indexdef)
  order by i.schemaname, i.indexname), '[]') as rows
from pg_indexes i
where i.schemaname in ('public', 'storage');

-- Q07 RLS policies (public and storage).
select 'q07_policies' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', p.schemaname || '.' || p.tablename || '.' || p.policyname,
  'permissive', p.permissive,
  'command', p.cmd,
  'roles', p.roles,
  'using', p.qual,
  'with_check', p.with_check)
  order by p.schemaname, p.tablename, p.policyname), '[]') as rows
from pg_policies p
where p.schemaname in ('public', 'storage');

-- Q08 Table and column privileges (public and storage), per grantee.
select 'q08_table_privileges' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object(
    'k', n.nspname || '.' || c.relname || ' ' || coalesce(nullif(pg_get_userbyid(x.grantee), ''), 'PUBLIC'),
    'privileges', string_agg(x.privilege_type, ',' order by x.privilege_type)) as r
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join lateral aclexplode(coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's'::"char" else 'r'::"char" end, c.relowner))) x
  where n.nspname in ('public', 'storage') and c.relkind in ('r', 'p', 'v', 'm', 'S')
  group by n.nspname, c.relname, x.grantee
  union all
  select jsonb_build_object(
    'k', c.relname || '.' || a.attname || ' ' || coalesce(nullif(pg_get_userbyid(x.grantee), ''), 'PUBLIC') || ' (column)',
    'privileges', string_agg(x.privilege_type, ',' order by x.privilege_type))
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
  cross join lateral aclexplode(a.attacl) x
  where n.nspname = 'public' and a.attacl is not null
  group by c.relname, a.attname, x.grantee
) s;

-- Q09 Functions (public): security, settings, owner, EXECUTE grantees and a
-- fingerprint of the full definition and of the body.
select 'q09_functions' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
  'kind', p.prokind,
  'returns', pg_get_function_result(p.oid),
  'language', l.lanname,
  'security_definer', p.prosecdef,
  'volatility', p.provolatile,
  'config', p.proconfig,
  'owner', pg_get_userbyid(p.proowner),
  'execute', (select string_agg(coalesce(nullif(pg_get_userbyid(x.grantee), ''), 'PUBLIC'), ',' order by coalesce(nullif(pg_get_userbyid(x.grantee), ''), 'PUBLIC'))
                from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.privilege_type = 'EXECUTE'),
  'definition_md5', md5(pg_get_functiondef(p.oid)),
  'body_md5', md5(p.prosrc))
  order by p.proname, pg_get_function_identity_arguments(p.oid)), '[]') as rows
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
join pg_language l on l.oid = p.prolang
where n.nspname = 'public' and p.prokind in ('f', 'p');

-- Q10 Triggers (public and storage, excluding internal constraint triggers).
select 'q10_triggers' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', n.nspname || '.' || c.relname || '.' || t.tgname,
  'enabled', t.tgenabled,
  'definition', pg_get_triggerdef(t.oid))
  order by n.nspname, c.relname, t.tgname), '[]') as rows
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ('public', 'storage') and not t.tgisinternal;

-- Q11 Types: enum labels in order, and domains (public).
select 'q11_types' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', t.typname, 'enum', jsonb_agg(e.enumlabel order by e.enumsortorder)) as r
    from pg_type t join pg_namespace n on n.oid = t.typnamespace join pg_enum e on e.enumtypid = t.oid
   where n.nspname = 'public' group by t.typname
  union all
  select jsonb_build_object('k', t.typname, 'domain', format_type(t.typbasetype, t.typtypmod))
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
   where n.nspname = 'public' and t.typtype = 'd'
) s;

-- Q12 Views and sequences (public).
select 'q12_views_sequences' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'view ' || c.relname, 'definition_md5', md5(pg_get_viewdef(c.oid))) as r
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('v', 'm')
  union all
  select jsonb_build_object('k', 'sequence ' || s.sequencename, 'type', s.data_type::text, 'increment', s.increment_by)
    from pg_sequences s where s.schemaname = 'public'
) s;

-- Q13 Roles: application roles and their attributes (no passwords), and the
-- settings Supabase API roles run with.
select 'q13_roles' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', r.rolname,
  'login', r.rolcanlogin,
  'inherit', r.rolinherit,
  'bypass_rls', r.rolbypassrls,
  'superuser', r.rolsuper,
  'config', r.rolconfig,
  'member_of', (select jsonb_agg(g.rolname order by g.rolname) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid))
  order by r.rolname), '[]') as rows
from pg_roles r
where r.rolname !~ '^pg_'
  and r.rolname not in ('supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_realtime_admin',
                        'supabase_replication_admin', 'supabase_read_only_user', 'supabase_etl_admin', 'pgbouncer',
                        'pgsodium_keyholder', 'pgsodium_keyiduser', 'pgsodium_keymaker', 'dashboard_user', 'supabase_superuser',
                        'supabase_functions_admin', 'cli_login_postgres');

-- Q14 Storage: bucket configuration, and object counts and sizes per bucket
-- and area (no object names).
select 'q14_storage' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'bucket ' || b.id, 'public', b.public, 'file_size_limit', b.file_size_limit,
                            'allowed_mime_types', b.allowed_mime_types) as r
    from storage.buckets b
  union all
  select jsonb_build_object('k', 'objects ' || o.bucket_id || ' ' || case when o.name like 'referrals/%' then 'referrals/' else 'other' end,
                            'count', count(*), 'bytes', coalesce(sum((o.metadata ->> 'size')::bigint), 0),
                            'newest', max(o.created_at)::date::text)
    from storage.objects o
   group by o.bucket_id, case when o.name like 'referrals/%' then 'referrals/' else 'other' end
) s;

-- Q15 Aggregate counts. Tables the pending migrations create are counted only
-- if they exist (null otherwise). No row-level output.
select 'q15_counts' as q, jsonb_build_array(
  jsonb_build_object('k', 'patients by status', 'v', (select jsonb_object_agg(status, n) from (select status::text, count(*) n from public.patients group by 1) s)),
  jsonb_build_object('k', 'patients by id_type (active)', 'v', (select jsonb_object_agg(id_type, n) from (select coalesce(id_type::text, 'null') id_type, count(*) n from public.patients where status::text = 'active' group by 1) s)),
  jsonb_build_object('k', 'patients flagged minor', 'v', (select count(*) from public.patients where is_minor)),
  jsonb_build_object('k', 'patients is_minor null (0017 backfill)', 'v', (select count(*) from public.patients where is_minor is null)),
  jsonb_build_object('k', 'patients by hospital prefix', 'v', (select jsonb_object_agg(p, n) from (select coalesce(substring(file_number from '^[A-Z]+'), 'other') p, count(*) n from public.patients group by 1) s)),
  jsonb_build_object('k', 'patients file_number not PREFIX-YYYY-NNNNNN (0014/0016)', 'v', (select count(*) from public.patients where file_number !~ '^[A-Z]{3}-[0-9]{4}-[0-9]{6}$')),
  jsonb_build_object('k', 'patients duplicate file_number', 'v', (select count(*) from (select file_number from public.patients group by 1 having count(*) > 1) s)),
  jsonb_build_object('k', 'access_referral_inbox by status', 'v', (select jsonb_object_agg(status, n) from (select status::text, count(*) n from public.access_referral_inbox group by 1) s)),
  jsonb_build_object('k', 'access_referral_inbox by data_mode', 'v', (select jsonb_object_agg(data_mode, n) from (select coalesce(data_mode::text, 'null') data_mode, count(*) n from public.access_referral_inbox group by 1) s)),
  jsonb_build_object('k', 'patient_referrals', 'v', (select count(*) from public.patient_referrals)),
  jsonb_build_object('k', 'patient_documents', 'v', (select jsonb_build_object(
      'total', count(*), 'archived', count(*) filter (where archived_at is not null),
      'object_deleted', count(*) filter (where storage_object_deleted_at is not null),
      'with_original', count(*) filter (where original_storage_key is not null)) from public.patient_documents)),
  jsonb_build_object('k', 'clinical_notes', 'v', (select jsonb_build_object(
      'total', count(*), 'finalised', count(*) filter (where is_finalised), 'voided', count(*) filter (where voided_at is not null)) from public.clinical_notes)),
  jsonb_build_object('k', 'audit_logs', 'v', (select jsonb_build_object('total', count(*), 'newest', max(created_at)::text) from public.audit_logs)),
  jsonb_build_object('k', 'audit_log_outbox', 'v', (select jsonb_build_object(
      'unprocessed', count(*) filter (where processed_at is null and dead_lettered_at is null),
      'dead_lettered', count(*) filter (where dead_lettered_at is not null)) from public.audit_log_outbox)),
  jsonb_build_object('k', 'app_users by role and status', 'v', (select jsonb_object_agg(k, n) from (
      select r.name::text || ' ' || u.status::text k, count(*) n from public.app_users u join public.roles r on r.id = u.role_id group by 1) s)),
  jsonb_build_object('k', 'app_users without MFA (active)', 'v', (select count(*) from public.app_users where status::text = 'active' and not coalesce(mfa_enabled, false))),
  jsonb_build_object('k', 'consent_records', 'v', (select count(*) from public.consent_records)),
  jsonb_build_object('k', 'patient_document_backups by kind and status', 'v', (select jsonb_object_agg(k, n) from (
      select object_kind || ' ' || status k, count(*) n from public.patient_document_backups group by 1) s)),
  jsonb_build_object('k', 'patient_document_backups newest', 'v', (select max(backed_up_at)::text from public.patient_document_backups)),
  jsonb_build_object('k', 'maintenance locks (names)', 'v', (select jsonb_agg(name order by name) from public.audit_maintenance_locks)),
  jsonb_build_object('k', 'practice_settings rows', 'v', (select count(*) from public.practice_settings)),
  jsonb_build_object('k', 'user_invites exists (0050 drops it)', 'v', to_regclass('public.user_invites') is not null),
  jsonb_build_object('k', 'pending tables present', 'v', jsonb_build_object(
      'appointments', to_regclass('public.appointments') is not null,
      'referrals', to_regclass('public.referrals') is not null,
      'messaging_settings', to_regclass('public.messaging_settings') is not null,
      'patients.date_of_birth', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'patients' and column_name = 'date_of_birth')))
) as rows;

-- Q16 Scheduling and secrets: pg_cron jobs (if installed) and Vault secret
-- names (never values).
select 'q16_cron_vault' as q, jsonb_build_array(
  jsonb_build_object('k', 'cron jobs', 'v', case when to_regclass('cron.job') is not null then
    (xpath('/row/j/text()', query_to_xml('select coalesce(jsonb_agg(jsonb_build_object(''name'', jobname, ''schedule'', schedule, ''active'', active) order by jobname), ''[]'')::text as j from cron.job', false, true, '')))[1]::text::jsonb end),
  jsonb_build_object('k', 'vault secret names', 'v', case when to_regclass('vault.secrets') is not null then
    (xpath('/row/j/text()', query_to_xml('select coalesce(jsonb_agg(name order by name), ''[]'')::text as j from vault.secrets', false, true, '')))[1]::text::jsonb end)
) as rows;

-- Q17 Exposure surface: what anon can reach, and what authenticated can
-- execute with owner privileges.
select 'q17_exposure' as q, jsonb_build_array(
  -- Extension members (pg_trgm in public) are excluded, as in data_api_exposure.test.sql.
  jsonb_build_object('k', 'anon EXECUTE (public application functions)', 'v', (select coalesce(jsonb_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' order by p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'), '[]')
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE')
     and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'))),
  -- A table anon can SELECT still returns nothing without an anon policy under RLS.
  jsonb_build_object('k', 'anon SELECT (public tables), with RLS flag and anon policies', 'v', (select coalesce(jsonb_agg(jsonb_build_object('table', c.relname, 'rls', c.relrowsecurity,
      'anon_policies', (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and ('anon' = any (p.roles) or 'public' = any (p.roles)))) order by c.relname), '[]')
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v', 'm') and has_table_privilege('anon', c.oid, 'SELECT'))),
  jsonb_build_object('k', 'authenticated EXECUTE SECURITY DEFINER', 'v', (select coalesce(jsonb_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' order by p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'), '[]')
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'EXECUTE'))),
  jsonb_build_object('k', 'public tables without RLS', 'v', (select coalesce(jsonb_agg(c.relname order by c.relname), '[]')
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity))
) as rows;

commit;
