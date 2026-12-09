-- DTM production reconciliation: read-only inspection package 3
--
-- Three single SELECT statements. Catalog metadata and counts only: no patient
-- row, name, ID number, phone, clinical text, document name, storage key,
-- audit payload or secret.
--
-- P00 Preflight: the exact checks 20261206090000 makes before it changes
--     anything, as read-only comparisons. Every row must show "ok": true. A
--     false row means the migration would stop on production; its "actual"
--     shows production's definition.
-- P02 Function code: each of the 25 drifted functions compared with the
--     repository baseline, ignoring only comments and whitespace (letter case
--     and every string literal must be identical). A false row means
--     20261206090200 would stop on production for that function.
-- P01 Direct-write snapshot: how many direct INSERT/UPDATE/DELETE statements
--     on patients and patient_documents each role has issued since the
--     statistics were reset. Run it now, then again after at least two clinic
--     days of normal use. The "calls" for role authenticated must not grow
--     between the two runs. That shows the app no longer writes these tables
--     directly before 20261016071633 revokes the grants.
--
-- psql (read-only transaction):
--   psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 -At -F $'\t' \
--        -f docs/release/reconciliation/inspection-3.sql -o prod-inspection-3.tsv
--
-- SQL connector: run each block that starts with "-- P.." on its own and save
-- its `rows` value as p00_preflight.json, p01_direct_writes_<date>.json and
-- p02_function_code.json.
-- Skip the BEGIN/SET/COMMIT lines.

begin transaction isolation level repeatable read read only;
set local statement_timeout = '60s';
set local lock_timeout = '2s';

-- P00 Preflight for 20261206090000 (expected values from the rehearsal build).
with expected_constraint(rel, name, def) as (values
  ('patient_documents', 'patient_documents_upload_optimisation_status_chk',
   $$CHECK (((upload_optimisation_status IS NULL) OR (upload_optimisation_status = ANY (ARRAY['not_applicable'::text, 'not_needed'::text, 'optimised'::text, 'failed'::text, 'unknown'::text]))))$$),
  ('patient_documents', 'patient_documents_source_file_size_chk',
   $$CHECK (((source_file_size IS NULL) OR (source_file_size >= 0)))$$),
  ('patient_documents', 'patient_documents_source_retention_status_chk',
   $$CHECK (((source_retention_status IS NULL) OR (source_retention_status = ANY (ARRAY['retained'::text, 'not_retained_at_ingest'::text, 'deleted'::text, 'missing'::text, 'not_applicable'::text, 'unknown'::text]))))$$),
  ('patient_documents', 'patient_documents_deleted_source_audit_chk',
   $$CHECK (((source_retention_status IS DISTINCT FROM 'deleted'::text) OR ((source_deleted_at IS NOT NULL) AND (NULLIF(btrim(source_deleted_by), ''::text) IS NOT NULL) AND (NULLIF(btrim(source_delete_reason), ''::text) IS NOT NULL))))$$),
  ('patient_documents', 'patient_documents_compression_status_chk',
   $$CHECK ((compression_status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'uploaded'::text, 'verified'::text, 'compressed'::text, 'skipped'::text, 'failed'::text, 'rolled_back'::text])))$$),
  ('patients', 'patients_identity_minor_guardrails',
   $$CHECK ((((is_minor IS FALSE) AND (id_type IS NOT NULL) AND ((id_type)::text = ANY (ARRAY['sa_id'::text, 'passport'::text])) AND (COALESCE(btrim(id_number), ''::text) <> ''::text) AND (((id_type)::text <> 'passport'::text) OR (COALESCE(btrim(id_country), ''::text) <> ''::text))) OR ((is_minor IS TRUE) AND (id_type IS NOT NULL) AND (((id_type)::text = 'none_minor'::text) OR (((id_type)::text = ANY (ARRAY['sa_id'::text, 'passport'::text])) AND (COALESCE(btrim(id_number), ''::text) <> ''::text) AND (((id_type)::text <> 'passport'::text) OR (COALESCE(btrim(id_country), ''::text) <> ''::text)))))))$$)
),
expected_column(col, typ) as (values
  ('upload_optimisation_status', 'text'), ('upload_optimisation_version', 'text'), ('source_mime_type', 'text'),
  ('source_file_size', 'bigint'), ('source_retention_status', 'text'), ('source_object_checked_at', 'timestamp with time zone'),
  ('source_deleted_at', 'timestamp with time zone'), ('source_deleted_by', 'text'), ('source_delete_reason', 'text'),
  ('compression_status', 'text')
),
checks(k, ok, actual) as (
  select 'constraint ' || e.name,
         c.oid is not null and pg_get_constraintdef(c.oid) = e.def and c.convalidated,
         jsonb_build_object('definition', pg_get_constraintdef(c.oid), 'validated', c.convalidated)
    from expected_constraint e
    left join pg_constraint c on c.conrelid = ('public.' || e.rel)::regclass and c.conname = e.name
  union all
  select 'column patient_documents.' || e.col,
         a.attnum is not null and format_type(a.atttypid, a.atttypmod) = e.typ and not a.attnotnull and d.adbin is null,
         jsonb_build_object('type', format_type(a.atttypid, a.atttypmod), 'not_null', a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid))
    from expected_column e
    left join pg_attribute a on a.attrelid = 'public.patient_documents'::regclass and a.attname = e.col and not a.attisdropped
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  union all
  select 'index patient_documents_compression_pending_idx',
         pg_get_indexdef(to_regclass('public.patient_documents_compression_pending_idx')) =
           $$CREATE INDEX patient_documents_compression_pending_idx ON public.patient_documents USING btree (uploaded_at) WHERE ((archived_at IS NULL) AND (compression_status = ANY (ARRAY['pending'::text, 'failed'::text, 'in_progress'::text, 'uploaded'::text, 'verified'::text])))$$,
         to_jsonb(pg_get_indexdef(to_regclass('public.patient_documents_compression_pending_idx')))
  union all
  select 'file_number_reservations shape',
         (select format_type(atttypid, atttypmod) from pg_attribute where attrelid = 'public.file_number_reservations'::regclass and attname = 'seq') = 'integer'
         and (select attnotnull from pg_attribute where attrelid = 'public.file_number_reservations'::regclass and attname = 'reason')
         and (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.file_number_reservations'::regclass),
         (select jsonb_build_object('seq', (select format_type(atttypid, atttypmod) from pg_attribute where attrelid = 'public.file_number_reservations'::regclass and attname = 'seq'),
                                    'reason_not_null', (select attnotnull from pg_attribute where attrelid = 'public.file_number_reservations'::regclass and attname = 'reason'),
                                    'rls', relrowsecurity, 'forced', relforcerowsecurity)
            from pg_class where oid = 'public.file_number_reservations'::regclass)
  union all
  select 'file_number_reservations rows that would fail seq > 0',
         (select count(*) from public.file_number_reservations where seq <= 0) = 0,
         to_jsonb((select count(*) from public.file_number_reservations where seq <= 0))
  union all
  select 'file_number_reservations_seq_positive absent or identical',
         not exists (select 1 from pg_constraint where conrelid = 'public.file_number_reservations'::regclass and conname = 'file_number_reservations_seq_positive')
         or exists (select 1 from pg_constraint where conrelid = 'public.file_number_reservations'::regclass and conname = 'file_number_reservations_seq_positive'
                     and pg_get_constraintdef(oid) = 'CHECK ((seq > 0))'),
         to_jsonb((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.file_number_reservations'::regclass and conname = 'file_number_reservations_seq_positive'))
  union all
  select 'roles policies',
         not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'roles'
                      and policyname not in ('roles_read_authenticated', 'roles_select_authenticated'))
         and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'roles' and policyname = 'roles_select_authenticated'
                          and not (cmd = 'SELECT' and permissive = 'PERMISSIVE' and roles = '{authenticated}' and qual = 'true' and with_check is null)),
         (select jsonb_agg(jsonb_build_object('policy', policyname, 'cmd', cmd, 'roles', roles, 'qual', qual) order by policyname)
            from pg_policies where schemaname = 'public' and tablename = 'roles')
  union all
  select 'bucket patient-documents',
         file_size_limit = 26214400 and allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp'],
         jsonb_build_object('file_size_limit', file_size_limit, 'allowed_mime_types', allowed_mime_types, 'public', public)
    from storage.buckets where id = 'patient-documents'
  union all
  select 'compression functions search_path',
         count(*) filter (where proconfig = array['search_path=public, pg_temp']) = 4 and count(*) = 4,
         jsonb_agg(jsonb_build_object('function', oid::regprocedure::text, 'config', proconfig) order by proname)
    from pg_proc where pronamespace = 'public'::regnamespace
     and proname in ('lease_patient_document_for_compression', 'patient_document_compression_status_counts',
                     'rollback_patient_document_compression', 'swap_patient_document_to_compressed')
  union all
  select 'write_audit_entry EXECUTE',
         array_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end) order by 1)
           = array['audit_writer', 'service_role'],
         to_jsonb(array_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end) order by 1))
    from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.pronamespace = 'public'::regnamespace and p.proname = 'write_audit_entry' and x.privilege_type = 'EXECUTE'
)
select 'p00_preflight' as q,
       jsonb_agg(jsonb_build_object('k', k, 'ok', coalesce(ok, false), 'actual', actual) order by k) as rows
  from checks;

-- P01 Direct-write snapshot (pg_stat_statements; constants already replaced by
-- $n). Save with the date; compare the authenticated calls between two runs.
select 'p01_direct_writes' as q,
  jsonb_build_array(jsonb_build_object('k', '~captured_at', 'captured_at', now()::text)) ||
  coalesce(convert_from(decode((xpath('/row/j/text()', query_to_xml(
    case when to_regclass('extensions.pg_stat_statements') is not null then $sql$
      select encode(convert_to(coalesce(jsonb_agg(jsonb_build_object(
          'k', r.rolname || ' ' || md5(s.query),
          'role', r.rolname, 'calls', s.calls,
          'statement', left(regexp_replace(s.query, '\s+', ' ', 'g'), 200)) order by r.rolname, s.calls desc), '[]')::text
        || '', 'utf8'), 'base64') as j
        from extensions.pg_stat_statements s join pg_roles r on r.oid = s.userid
       where s.query ~* '(insert\s+into|update|delete\s+from)\s+("?public"?\.)?"?(patients|patient_documents)"?[\s(]'
    $sql$ else $sql$ select encode(convert_to('[{"k":"pg_stat_statements not installed"}]', 'utf8'), 'base64') as j $sql$ end,
    false, true, '')))[1]::text, 'base64'), 'utf8')::jsonb, '[]') ||
  coalesce((select jsonb_build_array(jsonb_build_object('k', '~stats_reset', 'stats_reset',
     (xpath('/row/t/text()', query_to_xml(case when to_regclass('extensions.pg_stat_statements_info') is not null
        then 'select stats_reset::text as t from extensions.pg_stat_statements_info' else 'select null::text as t' end, false, true, '')))[1]::text))), '[]') as rows;

-- @@P02 BEGIN (generated by scripts/reconciliation/generate-function-reconciliation.mjs)
-- P02 Function code compared with the repository baseline.
with expected(sig, strict_md5, literals_md5) as (values
  ('allocate_file_number(integer,text)', 'd49f48be8a7a8b32cf67e183ceedde4b', 'a805d50a5014c368e1ec3e2dd97256de'),
  ('audit_canonical_json(jsonb)', '2ba7882edc5c16ec3405d1f8ea402446', '799f08e7305b6ffa387a151587b2c746'),
  ('audit_iso8601_utc(timestamp with time zone)', 'f7a271a79746d19031728f08a1edf506', 'd1fdc9fcacaa0c3a9af45128fd0d83b6'),
  ('create_app_secret(text,text,text)', 'c72d2fa64faf5786930dec4baaa064b1', '55cc6aff01d553a5d957cbac62510d22'),
  ('current_app_role()', '904fe3a9bbeef1f5da8f504364c00c71', '8bba2e7581d1ada907cb3df4e962a5c8'),
  ('documents_pending_backup(integer)', '0929f39e1e3c493057a9ec9b692477ca', '1e26a8e68523a4d441c39f75508950fd'),
  ('documents_pending_backup_count()', 'e1dbb6db459016cb5ed0bad222b79dd2', '979ccc1b2c8914faedb12065055c88dd'),
  ('enforce_clinical_note_author_is_doctor()', '41e0e3290408d405b219ace3f8d66055', 'eee53f05faa01803ba1ac7bba329dd84'),
  ('get_my_app_profile()', '55e18c9e33e5eabfe36c3fd669e02481', 'd41d8cd98f00b204e9800998ecf8427e'),
  ('lease_patient_document_for_compression(uuid)', '5572db48495150e657c0720d773b682e', '9c88ec73ba9c151f140fa6f6c3480ca7'),
  ('onboard_patient(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb)', '9d04590b54cd2f670c0b4d0bdc4fbb2c', '7cc188213a7ede738816a8d939b77a7a'),
  ('patient_document_compression_status_counts()', 'f033292103767ab8a7f1cbf2e888493c', 'd41d8cd98f00b204e9800998ecf8427e'),
  ('prevent_consent_record_mutation()', '255bc8d2cda355e41dd4f1c689da5dbb', '34d892fef3ba5cd3110343c06acd5217'),
  ('prevent_finalised_clinical_note_mutation()', 'ea4d0b4f791e6b6162e1216bb4c2d492', 'a8fcd85297399852070fe1a078a27cdc'),
  ('read_app_secret(text)', 'f10769a84d9326531fd07489b4e3894f', '2b6a8beaf6862ad60c695115d1dbaab7'),
  ('release_maintenance_lock(text)', '742c17ce20ac723285cbcf300c4b7a72', 'd41d8cd98f00b204e9800998ecf8427e'),
  ('rollback_patient_document_compression(uuid,text)', 'f06618f57432b2e7b6a064528dd6db8b', '71aea6d1a8755162c4ff63dbfb2a0a09'),
  ('set_updated_at()', '494c5a61690c77d73ce0d415f244e276', 'd41d8cd98f00b204e9800998ecf8427e'),
  ('stage_billing_export_items(uuid,text,date,uuid[])', '657afbb536dbbef7d2b994f000263f38', '97c43a6f1d51d02e335e777180a4ea28'),
  ('swap_patient_document_to_compressed(uuid,text,text,text,text,bigint,text,integer)', '80d405b13cc4f5ee9a5a3bc3d7ba3481', '328494d85fbf1d460273f20b450d7fd9'),
  ('try_acquire_maintenance_lock(text,integer)', '7ff256f2adb02c63575dc92e8a13a7ac', '4489ad4823fa02cea21b7b101a6e77ec'),
  ('update_app_secret(text,text,text)', 'bd4d18bd6bd47d31ee97c0cc2d752523', '845af019efdcf07e6382881fc4ef6ef2'),
  ('void_clinical_note(uuid,text)', '1f85c2ceaf0850f0f48a7a8c83ca66f7', '42ae386adc55ea73151db6705f3f8d54'),
  ('write_audit_entry(text,text,uuid,role_name,audit_action,text,uuid,uuid,jsonb,inet,text,timestamp with time zone)', '15a26d28acb2220640007fb46a0df71e', '561838ed2bffab5ffdfe4a7af04f145c'),
  ('write_audit_entry_atomic(uuid,role_name,audit_action,text,text,uuid,jsonb,inet,text,timestamp with time zone)', '5109c51d435f607fba11fbc6cf50ec1b', '3a85a89817d624ca250c4d07c28e16a1')
)
select 'p02_function_code' as q,
       jsonb_agg(jsonb_build_object('k', e.sig,
         'ok', coalesce(p.strict_md5 = e.strict_md5 and p.literals_md5 = e.literals_md5, false),
         'code_matches', p.strict_md5 = e.strict_md5, 'literals_match', p.literals_md5 = e.literals_md5) order by e.sig) as rows
  from expected e
  left join lateral (select md5(regexp_replace(regexp_replace(pr.prosrc, '--[^\n]*', '', 'g'), '\s+', '', 'g')) as strict_md5, md5(coalesce((select string_agg(m[1], E'\n' order by o) from regexp_matches(regexp_replace(pr.prosrc, '--[^\n]*', '', 'g'), '(''(?:[^'']|'''')*'')', 'g') with ordinality t(m, o)), '')) as literals_md5
                       from pg_proc pr where pr.oid = to_regprocedure('public.' || e.sig)) p on true;
-- @@P02 END

commit;
