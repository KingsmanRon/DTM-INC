-- DTM production reconciliation: read-only inspection package 2
--
-- Follows G0 (docs/release/prod-inspection). Explains each difference G0
-- found so it can be reconciled object by object. Reads catalog metadata,
-- function source code (no data), and aggregate counts only. It returns no
-- patient row, name, ID number, phone, address, clinical text, document name,
-- storage key, audit payload or secret.
--
-- GENERATED FILE. Edit inspection-2.template.sql and regenerate:
--   node scripts/reconciliation/build-function-catalog.mjs --write \
--     docs/release/reconciliation/inspection-2.template.sql docs/release/reconciliation/inspection-2.sql
--
-- psql (read-only transaction; Postgres refuses any write):
--   psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' \
--        -f docs/release/reconciliation/inspection-2.sql -o prod-inspection-2.tsv
--
-- SQL connector (one statement at a time): run each block that starts with
-- "-- R.." on its own and save its `rows` value as <q>.json (r00_session.json,
-- r01_function_classification.json, ...). Skip the BEGIN/SET/COMMIT lines.

begin transaction isolation level repeatable read read only;
set local statement_timeout = '60s';
set local lock_timeout = '2s';

-- R00 Session.
select 'r00_session' as q, jsonb_build_array(jsonb_build_object(
  'k', 'session',
  'package', 'reconciliation-2',
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'read_only', current_setting('transaction_read_only'),
  'current_user', current_user,
  'ran_at', now()::text)) as rows;

-- R01 Function classification. Every overload of the 25 functions G0 flagged,
-- matched against every version of that function that ever existed in the
-- repository (all branches and pull requests), exactly and after removing
-- case, comments and whitespace. `classification`:
--   same_body_as_baseline       body identical; any difference is an attribute (see attribute_diffs)
--   formatting_only             same code as the baseline version, different whitespace/comments/case
--   older_repo_version          an earlier repository version (production missed a later migration)
--   newer_repo_version          a later repository version than the baseline
--   other_repo_version          a repository version from another branch
--   not_in_repository           written outside the repository: fetch with R02
with
-- @@REPO_VERSIONS@@
,
-- @@BASELINE_ATTRS@@
,
prod as (
  select p.oid, p.proname as name, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as k,
         p.prosecdef as security_definer, p.proconfig as config, pg_get_userbyid(p.proowner) as owner,
         (select string_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end), ',' order by (case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end))
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.privilege_type = 'EXECUTE') as execute,
         md5(p.prosrc) as body_md5,
         md5(regexp_replace(regexp_replace(lower(p.prosrc), '--[^\n]*', '', 'g'), '\s+', '', 'g')) as norm_md5,
         md5(pg_get_functiondef(p.oid)) as definition_md5
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in (select distinct name from repo_versions)
),
classified as (
  select pr.*, b.k is not null as in_baseline,
    (select v.file from repo_versions v where v.name = pr.name and v.body_md5 = pr.body_md5 order by v.committed limit 1) as exact_file,
    (select v.file from repo_versions v where v.name = pr.name and v.norm_md5 = pr.norm_md5 order by v.committed limit 1) as norm_file,
    exists (select 1 from repo_versions v where v.name = pr.name and v.body_md5 = pr.body_md5 and v.is_baseline_version) as exact_baseline,
    exists (select 1 from repo_versions v where v.name = pr.name and v.norm_md5 = pr.norm_md5 and v.is_baseline_version) as norm_baseline,
    exists (select 1 from repo_versions v where v.name = pr.name and v.norm_md5 = pr.norm_md5 and v.is_release_version) as norm_release,
    (select v.file from repo_versions v where v.name = pr.name and v.is_baseline_version) as baseline_file,
    (select v.committed from repo_versions v where v.name = pr.name and v.norm_md5 = pr.norm_md5 order by v.committed limit 1) as match_date,
    (select v.committed from repo_versions v where v.name = pr.name and v.is_baseline_version) as baseline_date,
    b.security_definer as b_secdef, b.config as b_config, b.execute as b_execute, b.owner as b_owner, b.definition_md5 as b_definition_md5
  from prod pr left join baseline_attrs b on b.k = pr.k
)
select 'r01_function_classification' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', c.k,
  'classification', case
     when c.exact_baseline then 'same_body_as_baseline'
     when c.norm_baseline then 'formatting_only'
     when c.norm_file is null then 'not_in_repository'
     when c.norm_file is not null and c.match_date < c.baseline_date then 'older_repo_version'
     when c.norm_file is not null and c.match_date > c.baseline_date then 'newer_repo_version'
     else 'other_repo_version' end,
  'matches_repo_file_exact', c.exact_file,
  'matches_repo_file_normalised', c.norm_file,
  'baseline_file', c.baseline_file,
  'same_code_as_release', c.norm_release,
  'signature_in_baseline', c.in_baseline,
  'attribute_diffs', jsonb_strip_nulls(jsonb_build_object(
     'security_definer', case when c.in_baseline and c.security_definer is distinct from c.b_secdef then jsonb_build_object('production', c.security_definer, 'baseline', c.b_secdef) end,
     'config', case when c.in_baseline and coalesce(to_jsonb(c.config), 'null'::jsonb) is distinct from coalesce(c.b_config::jsonb, 'null'::jsonb) then jsonb_build_object('production', c.config, 'baseline', c.b_config::jsonb) end,
     'execute', case when c.in_baseline and c.execute is distinct from c.b_execute then jsonb_build_object('production', c.execute, 'baseline', c.b_execute) end,
     'owner', case when c.in_baseline and c.owner is distinct from c.b_owner then jsonb_build_object('production', c.owner, 'baseline', c.b_owner) end)),
  'definition_md5_matches_baseline', c.definition_md5 = c.b_definition_md5,
  'security_definer', c.security_definer, 'config', c.config, 'execute', c.execute, 'owner', c.owner)
  order by c.k), '[]') as rows
from classified c;

-- R02 Function source for every flagged function whose code does not match
-- any repository version, and for every function that reads or writes the
-- production-only document columns. Source code only; no data.
with
-- @@REPO_VERSIONS@@
,
fns as (
  select p.oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as k,
         md5(regexp_replace(regexp_replace(lower(p.prosrc), '--[^\n]*', '', 'g'), '\s+', '', 'g')) as norm_md5, p.proname, p.prosrc
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prokind in ('f', 'p')
)
select 'r02_function_source' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', f.k,
  'reason', case when f.proname in (select name from repo_versions) then 'not_in_repository' else 'uses_production_only_document_columns' end,
  'definition', pg_get_functiondef(f.oid)) order by f.k), '[]') as rows
from fns f
where (f.proname in (select name from repo_versions)
       and not exists (select 1 from repo_versions v where v.name = f.proname and v.norm_md5 = f.norm_md5))
   or f.prosrc ~* '(upload_optimisation_|source_mime_type|source_file_size|source_retention_status|source_object_checked_at|source_deleted_)';

-- R03 patient_documents structure: every column, constraint, index and
-- trigger, and the column privileges on the production-only columns.
select 'r03_patient_documents_structure' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'column ' || lpad(a.attnum::text, 3, '0') || ' ' || a.attname,
           'type', format_type(a.atttypid, a.atttypmod), 'not_null', a.attnotnull,
           'default', pg_get_expr(d.adbin, d.adrelid), 'comment', col_description(a.attrelid, a.attnum),
           'column_grants', (select string_agg(x.grantee || ':' || x.privilege_type, ',' order by x.grantee, x.privilege_type)
                               from information_schema.column_privileges x
                              where x.table_schema = 'public' and x.table_name = 'patient_documents' and x.column_name = a.attname
                                and x.grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC'))) as r
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'public.patient_documents'::regclass and a.attnum > 0 and not a.attisdropped
  union all
  select jsonb_build_object('k', 'constraint ' || c.conname, 'type', c.contype, 'validated', c.convalidated,
           'definition', pg_get_constraintdef(c.oid), 'comment', obj_description(c.oid, 'pg_constraint'))
    from pg_constraint c where c.conrelid = 'public.patient_documents'::regclass
  union all
  select jsonb_build_object('k', 'index ' || i.relname, 'definition', pg_get_indexdef(i.oid), 'valid', x.indisvalid)
    from pg_index x join pg_class i on i.oid = x.indexrelid where x.indrelid = 'public.patient_documents'::regclass
  union all
  select jsonb_build_object('k', 'trigger ' || t.tgname, 'definition', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled)
    from pg_trigger t where t.tgrelid = 'public.patient_documents'::regclass and not t.tgisinternal
  union all
  select jsonb_build_object('k', 'table comment', 'comment', obj_description('public.patient_documents'::regclass, 'pg_class'))
) s;

-- R04 Who uses the production-only document columns: functions, views,
-- policies, triggers and constraints that mention them (names only; R02 has
-- the function source).
with cols(c) as (values ('upload_optimisation_status'), ('upload_optimisation_version'), ('source_mime_type'),
  ('source_file_size'), ('source_retention_status'), ('source_object_checked_at'), ('source_deleted_at'),
  ('source_deleted_by'), ('source_delete_reason'), ('compression_status'))
select 'r04_document_column_usage' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           'schema', n.nspname, 'security_definer', p.prosecdef,
           'columns', (select jsonb_agg(c order by c) from cols where p.prosrc ~* ('\m' || c || '\M'))) as r
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname not in ('pg_catalog', 'information_schema')
     and exists (select 1 from cols where p.prosrc ~* ('\m' || c || '\M'))
  union all
  select jsonb_build_object('k', 'view ' || v.schemaname || '.' || v.viewname,
           'columns', (select jsonb_agg(c order by c) from cols where v.definition ~* ('\m' || c || '\M')))
    from pg_views v where v.schemaname not in ('pg_catalog', 'information_schema')
     and exists (select 1 from cols where v.definition ~* ('\m' || c || '\M'))
  union all
  select jsonb_build_object('k', 'policy ' || pl.tablename || '.' || pl.policyname,
           'columns', (select jsonb_agg(c order by c) from cols where coalesce(pl.qual, '') || coalesce(pl.with_check, '') ~* ('\m' || c || '\M')))
    from pg_policies pl
   where exists (select 1 from cols where coalesce(pl.qual, '') || coalesce(pl.with_check, '') ~* ('\m' || c || '\M'))
) s;

-- R05 Value distribution of the document optimisation and retention columns
-- (counts, statuses, MIME types, sizes, dates). No row, name or key. Columns
-- are read through to_jsonb so the query also runs where they do not exist.
with d as (select to_jsonb(t) as j from public.patient_documents t)
select 'r05_document_column_values' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', g.key, 'documents', count(*), 'archived', count(*) filter (where g.j ->> 'archived_at' is not null),
           'source_deleted', count(*) filter (where g.j ->> 'source_deleted_at' is not null)) as r
    from (select 'status ' || coalesce(j ->> 'compression_status', '∅') || ' / ' || coalesce(j ->> 'upload_optimisation_status', '∅')
                 || ' / ' || coalesce(j ->> 'source_retention_status', '∅') as key, j from d) g
   group by g.key
  union all
  select jsonb_build_object('k', g.key, 'documents', count(*))
    from (select 'upload_optimisation_version ' || coalesce(j ->> 'upload_optimisation_version', '∅') as key from d
          union all select 'compression_version ' || coalesce(j ->> 'compression_version', '∅') from d
          union all select 'mime ' || coalesce(j ->> 'mime_type', '∅') || ' <- ' || coalesce(j ->> 'source_mime_type', '∅') from d) g
   group by g.key
  union all
  select jsonb_build_object('k', 'summary',
           'documents', count(*),
           'source_file_size_set', count(*) filter (where j ->> 'source_file_size' is not null),
           'source_bytes', sum((j ->> 'source_file_size')::numeric), 'stored_bytes', sum((j ->> 'file_size')::numeric),
           'source_checked', count(*) filter (where j ->> 'source_object_checked_at' is not null),
           'source_checked_first', min(j ->> 'source_object_checked_at'), 'source_checked_last', max(j ->> 'source_object_checked_at'),
           'source_deleted_first', min(j ->> 'source_deleted_at'), 'source_deleted_last', max(j ->> 'source_deleted_at'),
           'source_deleted_by_distinct', count(distinct j ->> 'source_deleted_by'),
           'delete_reason_set', count(*) filter (where j ->> 'source_delete_reason' is not null),
           'delete_reason_distinct', count(distinct j ->> 'source_delete_reason'),
           'original_key_set', count(*) filter (where j ->> 'original_storage_key' is not null),
           'storage_object_deleted', count(*) filter (where j ->> 'storage_object_deleted_at' is not null),
           'compressed_at_last', max(j ->> 'compressed_at'),
           'columns_present', (select jsonb_agg(c order by c) from (select distinct jsonb_object_keys(j) c from d) k
                                where c ~ '^(upload_optimisation_|source_)'))
    from d
) s;

-- R06 RLS policies (full definitions) on the tables G0 flagged.
select 'r06_policies' as q, coalesce(jsonb_agg(jsonb_build_object(
  'k', p.tablename || '.' || p.policyname, 'command', p.cmd, 'permissive', p.permissive,
  'roles', p.roles, 'using', p.qual, 'with_check', p.with_check) order by p.tablename, p.policyname), '[]') as rows
from pg_policies p
where p.schemaname = 'public' and p.tablename in ('patients', 'patient_documents', 'roles', 'file_number_reservations', 'practice_settings');

-- R07 Table and column grants for API roles on the same tables.
select 'r07_grants' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'table ' || c.relname || ' ' || (case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end),
           'privileges', string_agg(x.privilege_type, ',' order by x.privilege_type), 'rls', c.relrowsecurity, 'rls_forced', c.relforcerowsecurity) as r
    from pg_class c cross join aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
   where c.relnamespace = 'public'::regnamespace
     and c.relname in ('patients', 'patient_documents', 'roles', 'file_number_reservations', 'practice_settings')
     and (case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end) in ('anon', 'authenticated', 'PUBLIC', 'service_role')
   group by c.relname, x.grantee, c.relrowsecurity, c.relforcerowsecurity
  union all
  select jsonb_build_object('k', 'column ' || cp.table_name || ' ' || cp.grantee || ' ' || cp.privilege_type,
           'columns', count(*), 'of_columns', (select count(*) from information_schema.columns ic where ic.table_schema = 'public' and ic.table_name = cp.table_name))
    from information_schema.column_privileges cp
   where cp.table_schema = 'public' and cp.table_name in ('patients', 'patient_documents', 'roles', 'file_number_reservations')
     and cp.grantee in ('anon', 'authenticated', 'PUBLIC')
   group by cp.table_name, cp.grantee, cp.privilege_type
) s;

-- R08 file_number_reservations: structure and usage counts (prefix/year
-- counts only).
select 'r08_file_number_reservations' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'column ' || lpad(a.attnum::text, 2, '0') || ' ' || a.attname, 'type', format_type(a.atttypid, a.atttypmod),
           'not_null', a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid), 'identity', a.attidentity) as r
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'public.file_number_reservations'::regclass and a.attnum > 0 and not a.attisdropped
  union all
  select jsonb_build_object('k', 'constraint ' || c.conname, 'definition', pg_get_constraintdef(c.oid), 'validated', c.convalidated)
    from pg_constraint c where c.conrelid = 'public.file_number_reservations'::regclass
  union all
  select jsonb_build_object('k', 'table', 'rls', c.relrowsecurity, 'rls_forced', c.relforcerowsecurity, 'owner', pg_get_userbyid(c.relowner),
           'comment', obj_description(c.oid, 'pg_class'))
    from pg_class c where c.oid = 'public.file_number_reservations'::regclass
  union all
  select jsonb_build_object('k', 'rows ' || g.key,
           'rows', count(*), 'consumed', count(*) filter (where g.j ->> 'consumed_at' is not null),
           'min_seq', min((g.j ->> 'seq')::numeric), 'max_seq', max((g.j ->> 'seq')::numeric),
           'non_positive_seq', count(*) filter (where (g.j ->> 'seq')::numeric <= 0),
           'reason_missing', count(*) filter (where g.j ->> 'reason' is null))
    from (select coalesce(to_jsonb(r) ->> 'prefix', '∅') || ' ' || coalesce(to_jsonb(r) ->> 'year', '∅') as key, to_jsonb(r) as j
            from public.file_number_reservations r) g group by g.key
) s;

-- R09 patients_identity_minor_guardrails: production definition, whether it
-- is validated, and how many rows would fail the repository definition
-- (counts only).
select 'r09_minor_guardrails' as q, jsonb_build_array(
  (select jsonb_build_object('k', 'constraint', 'validated', c.convalidated, 'definition', pg_get_constraintdef(c.oid))
     from pg_constraint c where c.conrelid = 'public.patients'::regclass and c.conname = 'patients_identity_minor_guardrails'),
  (select jsonb_build_object('k', 'rows',
            'patients', count(*),
            'fail_repository_definition', count(*) filter (where not coalesce((
              (p.is_minor is false and p.id_type is not null and p.id_type::text in ('sa_id', 'passport')
                and coalesce(btrim(p.id_number), '') <> '' and (p.id_type::text <> 'passport' or coalesce(btrim(p.id_country), '') <> ''))
              or (p.is_minor is true and p.id_type is not null and (p.id_type::text = 'none_minor'
                or (p.id_type::text in ('sa_id', 'passport') and coalesce(btrim(p.id_number), '') <> ''
                    and (p.id_type::text <> 'passport' or coalesce(btrim(p.id_country), '') <> ''))))), false)),
            'by_id_type_minor', (select jsonb_object_agg(t, n) from (select coalesce(id_type::text, '∅') || '/' || coalesce(is_minor::text, '∅') t, count(*) n
                                   from public.patients group by 1) g))
     from public.patients p)) as rows;

-- R10 practice_settings column defaults, and the patient-documents bucket
-- configuration with object size statistics (no names or keys).
select 'r10_settings_and_bucket' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'practice_settings.' || a.attname, 'default', pg_get_expr(d.adbin, d.adrelid), 'not_null', a.attnotnull) as r
    from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'public.practice_settings'::regclass and a.attnum > 0 and not a.attisdropped
  union all
  select jsonb_build_object('k', 'bucket ' || b.id, 'public', b.public, 'file_size_limit', b.file_size_limit, 'allowed_mime_types', b.allowed_mime_types,
           'objects', (select count(*) from storage.objects o where o.bucket_id = b.id),
           'max_object_bytes', (select max((o.metadata ->> 'size')::bigint) from storage.objects o where o.bucket_id = b.id),
           'objects_over_10mb', (select count(*) from storage.objects o where o.bucket_id = b.id and (o.metadata ->> 'size')::bigint > 10485760),
           'objects_over_limit', (select count(*) from storage.objects o where o.bucket_id = b.id and (o.metadata ->> 'size')::bigint > b.file_size_limit),
           'objects_by_mime', (select jsonb_object_agg(m, n) from (select coalesce(o.metadata ->> 'mimetype', '∅') m, count(*) n
                                 from storage.objects o where o.bucket_id = b.id group by 1) g))
    from storage.buckets b
) s;

-- R11 Write paths into patients and patient_documents: every function that
-- inserts, updates or deletes them, with its security mode and who may call
-- it, and the triggers on both tables. Confirms whether revoking direct
-- INSERT/UPDATE from `authenticated` can break a workflow.
select 'r11_write_paths' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           'security_definer', p.prosecdef, 'owner', pg_get_userbyid(p.proowner), 'config', p.proconfig,
           'execute', (select string_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end), ',' order by 1)
                         from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.privilege_type = 'EXECUTE'),
           'writes', (select jsonb_agg(t order by t) from (values ('patients'), ('patient_documents')) w(t)
                       where p.prosrc ~* ('(insert\s+into|update|delete\s+from)\s+(public\.)?"?' || t || '"?\M'))) as r
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prosrc ~* '(insert\s+into|update|delete\s+from)\s+(public\.)?"?(patients|patient_documents)"?\M'
  union all
  select jsonb_build_object('k', 'trigger ' || c.relname || '.' || t.tgname, 'function', t.tgfoid::regproc::text,
           'function_security_definer', (select prosecdef from pg_proc where oid = t.tgfoid), 'enabled', t.tgenabled)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where c.oid in ('public.patients'::regclass, 'public.patient_documents'::regclass) and not t.tgisinternal
) s;

-- R12 Direct writes actually issued against patients / patient_documents
-- since statistics were last reset, by database role (pg_stat_statements:
-- normalised statements, constants already replaced by $n). Empty when the
-- extension is not installed.
select 'r12_direct_write_evidence' as q,
  coalesce(convert_from(decode((xpath('/row/j/text()', query_to_xml(
    case when to_regclass('extensions.pg_stat_statements') is not null then $sql$
      select encode(convert_to(coalesce(jsonb_agg(jsonb_build_object(
          'k', r.rolname || ' ' || md5(s.query),
          'role', r.rolname, 'calls', s.calls, 'rows', s.rows,
          'statement', left(regexp_replace(s.query, '\s+', ' ', 'g'), 400)) order by r.rolname, s.calls desc), '[]')::text
        || '', 'utf8'), 'base64') as j
        from extensions.pg_stat_statements s join pg_roles r on r.oid = s.userid
       where s.query ~* '(insert\s+into|update|delete\s+from)\s+("?public"?\.)?"?(patients|patient_documents)"?[\s(]'
    $sql$ else $sql$ select encode(convert_to('[{"k":"pg_stat_statements not installed"}]', 'utf8'), 'base64') as j $sql$ end,
    false, true, '')))[1]::text, 'base64'), 'utf8')::jsonb, '[]') ||
  coalesce((select jsonb_build_array(jsonb_build_object('k', '~stats_reset', 'stats_reset',
     (xpath('/row/t/text()', query_to_xml(case when to_regclass('extensions.pg_stat_statements_info') is not null
        then 'select stats_reset::text as t from extensions.pg_stat_statements_info' else 'select null::text as t' end, false, true, '')))[1]::text))), '[]') as rows;

-- R13 Audit outbox: state, age, reason, attempts, error class (identifiers
-- and numbers masked), action, and whether an audit_logs entry with the same
-- action and entity exists within 10 minutes (counts only; no payload).
with o as (
  select x.*, x.payload_json ->> 'action' as action, x.payload_json ->> 'entityId' as entity_id,
         case when x.processed_at is not null then 'processed' when x.dead_lettered_at is not null then 'dead_lettered' else 'pending' end as state
    from public.audit_log_outbox x
)
select 'r13_audit_outbox' as q, coalesce(jsonb_agg(r order by r ->> 'k'), '[]') as rows
from (
  select jsonb_build_object('k', 'state ' || state, 'events', count(*), 'oldest', min(created_at)::text, 'newest', max(created_at)::text,
           'dead_lettered_last_7d', count(*) filter (where dead_lettered_at > now() - interval '7 days')) as r
    from o group by state
  union all
  select jsonb_build_object('k', 'dead ' || g.key, 'events', count(*), 'attempts_max', max(g.attempt_count),
           'with_audit_log_match', count(*) filter (where g.matched))
    from (select to_char(date_trunc('month', o.created_at), 'YYYY-MM') || ' ' || o.reason || ' ' || coalesce(o.action, '∅') as key, o.attempt_count,
                 exists (select 1 from public.audit_logs a where a.action::text = o.action and a.entity_id::text = o.entity_id
                            and a.created_at between o.created_at - interval '10 minutes' and o.created_at + interval '10 minutes') as matched
            from o where o.state = 'dead_lettered') g group by g.key
  union all
  select jsonb_build_object('k', 'error ' || e, 'events', count(*))
    from (select left(regexp_replace(regexp_replace(coalesce(last_error, '∅'), '[0-9a-fA-F-]{8,}', '#', 'g'), '[0-9]+', 'N', 'g'), 80) e
            from o where state = 'dead_lettered') z group by e
) s;

-- R14 Migration history as recorded, with the statements the four entries
-- applied (DDL only; no data).
select 'r14_migration_history' as q, coalesce(jsonb_agg(to_jsonb(m) order by m.version), '[]') as rows
from supabase_migrations.schema_migrations m;

commit;
