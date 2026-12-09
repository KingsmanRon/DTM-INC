-- Production reconciliation (20261206090000, 20261206090200): the repository
-- describes production's document optimisation and retention schema, the
-- reservation table's shape and integrity check, the validated identity
-- guardrail, one roles policy and the bucket limit; the drifted functions are
-- at the baseline code with production's stricter grants and settings
-- (inspection package 2, 9 December 2026). Direct-write revocation is covered
-- by protected_record_writes.test.sql.
begin;
select plan(48);

-- patient_documents: production's columns, constraints and index
select has_column('public', 'patient_documents', c, 'patient_documents.' || c || ' exists')
  from unnest(array['upload_optimisation_status', 'upload_optimisation_version', 'source_mime_type', 'source_file_size',
                    'source_retention_status', 'source_object_checked_at', 'source_deleted_at', 'source_deleted_by',
                    'source_delete_reason']) c;
select col_is_null('public', 'patient_documents', c, 'patient_documents.' || c || ' is nullable, as in production')
  from unnest(array['upload_optimisation_status', 'source_retention_status', 'source_deleted_by']) c;
select col_type_is('public', 'patient_documents', 'source_deleted_by', 'text', 'source_deleted_by is text, as in production');
select col_hasnt_default('public', 'patient_documents', 'source_retention_status', 'source_retention_status has no default, as in production');
select col_is_null('public', 'patient_documents', 'compression_status', 'compression_status allows NULL, as in production');
select col_hasnt_default('public', 'patient_documents', 'compression_status', 'compression_status has no default, as in production');
select ok((select bool_and(convalidated) from pg_constraint where conrelid = 'public.patient_documents'::regclass
            and conname in ('patient_documents_upload_optimisation_status_chk', 'patient_documents_source_file_size_chk',
                            'patient_documents_source_retention_status_chk', 'patient_documents_deleted_source_audit_chk'))
          and (select count(*) from pg_constraint where conrelid = 'public.patient_documents'::regclass
            and conname in ('patient_documents_upload_optimisation_status_chk', 'patient_documents_source_file_size_chk',
                            'patient_documents_source_retention_status_chk', 'patient_documents_deleted_source_audit_chk')) = 4,
          'the four document retention checks exist and are validated');
select is(regexp_replace(pg_get_indexdef('public.patient_documents_compression_pending_idx'::regclass), '^.* WHERE ', ''),
          '((archived_at IS NULL) AND (compression_status = ANY (ARRAY[''pending''::text, ''failed''::text, ''in_progress''::text, ''uploaded''::text, ''verified''::text])))',
          'pending-work index is production''s (excludes archived documents)');

-- The document checks behave as production's (on an empty scratch copy of
-- the table with its CHECK constraints).
create temporary table t_docs (like public.patient_documents including constraints);
do $$ declare c text; begin
  for c in select attname from pg_attribute where attrelid = 't_docs'::regclass and attnum > 0 and attnotnull loop
    execute format('alter table t_docs alter column %I drop not null', c);
  end loop;
end $$;
select throws_ok($$insert into t_docs (source_retention_status, source_deleted_at, source_deleted_by) values ('deleted', now(), 'operator')$$,
                 '23514', null, 'a source deletion must record a reason');
select throws_ok($$insert into t_docs (source_retention_status, source_deleted_at, source_deleted_by, source_delete_reason) values ('deleted', now(), '  ', 'verified backup')$$,
                 '23514', null, 'a source deletion must record who deleted it');
select lives_ok($$insert into t_docs (source_retention_status, source_deleted_at, source_deleted_by, source_delete_reason) values ('deleted', now(), 'operator', 'verified backup')$$,
                'a fully attributed source deletion is accepted');
select lives_ok($$insert into t_docs (source_retention_status, upload_optimisation_status, upload_optimisation_version) values ('not_retained_at_ingest', 'optimised', 'browser-jpeg-q85-v1')$$,
                'a browser-optimised upload without a retained source is accepted');
select lives_ok($$insert into t_docs (source_retention_status, upload_optimisation_status, source_file_size) values (null, null, 0)$$,
                'unassessed documents (NULL statuses) and a zero source size are accepted');
select throws_ok($$insert into t_docs (source_retention_status) values ('pending_deletion')$$,
                 '23514', null, 'an unknown retention status is rejected');
select throws_ok($$insert into t_docs (upload_optimisation_status) values ('pending')$$,
                 '23514', null, 'an unknown optimisation status is rejected');
select throws_ok($$insert into t_docs (source_file_size) values (-1)$$,
                 '23514', null, 'a negative source size is rejected');

-- file_number_reservations: production's shape plus the integrity check
select col_type_is('public', 'file_number_reservations', 'seq', 'integer', 'reservation seq is integer, as in production');
select col_not_null('public', 'file_number_reservations', 'reason', 'every reservation records why');
select ok((select relforcerowsecurity and relrowsecurity from pg_class where oid = 'public.file_number_reservations'::regclass),
          'reservations: RLS enabled and forced');
select ok((select convalidated from pg_constraint where conrelid = 'public.file_number_reservations'::regclass
            and conname = 'file_number_reservations_seq_positive'), 'reservations: seq > 0 enforced and validated');
select ok(not has_table_privilege('authenticated', 'public.file_number_reservations', 'SELECT')
          and not has_table_privilege('anon', 'public.file_number_reservations', 'SELECT'), 'reservations: no API role can read them');
select throws_ok($$insert into public.file_number_reservations (prefix, year, seq, reason) values ('TST', 2027, 0, 'test')$$,
                 '23514', null, 'a non-positive reservation is rejected');

-- patients: identity guardrail validated
select ok((select convalidated from pg_constraint where conrelid = 'public.patients'::regclass
            and conname = 'patients_identity_minor_guardrails'), 'identity/minor guardrail is validated');

-- roles: exactly one SELECT policy for signed-in users
select policies_are('public', 'roles', array['roles_read_authenticated'], 'roles has only the baseline read policy');

-- Drifted functions: production's stricter grants and settings
select ok(not has_function_privilege('anon', 'public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz)', 'EXECUTE'),
          'anon cannot call write_audit_entry');
select ok(not has_function_privilege('authenticated', 'public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz)', 'EXECUTE'),
          'authenticated cannot call write_audit_entry (production''s grant)');
select ok(has_function_privilege('audit_writer', 'public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz)', 'EXECUTE'),
          'audit_writer and service_role keep write_audit_entry');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('lease_patient_document_for_compression', 'patient_document_compression_status_counts',
                                                          'rollback_patient_document_compression', 'swap_patient_document_to_compressed')
              and p.proconfig = array['search_path=public, pg_temp']), 4,
          'the four compression functions pin search_path, as in production');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                       where p.oid = 'public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz)'::regprocedure
                         and x.grantee = 0 and x.privilege_type = 'EXECUTE'), 'write_audit_entry is not granted to PUBLIC');
select ok(not has_function_privilege('anon', 'public.allocate_file_number(integer, text)', 'EXECUTE'), 'anon cannot allocate file numbers');
select ok(not has_function_privilege('anon', 'public.onboard_patient(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb)', 'EXECUTE'), 'anon cannot onboard patients');
select ok((select prosecdef from pg_proc where oid = 'public.onboard_patient(uuid, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb)'::regprocedure),
          'onboard_patient stays SECURITY DEFINER (direct patient INSERT is revoked)');

-- patient-documents bucket: production's 25 MiB limit and MIME list
select is((select file_size_limit from storage.buckets where id = 'patient-documents'), 26214400::bigint,
          'patient-documents bucket limit is production''s 25 MiB');
select is((select allowed_mime_types from storage.buckets where id = 'patient-documents'),
          array['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp'],
          'patient-documents bucket MIME list unchanged');

-- Production's recorded history is kept: its four versions exist as files.
select ok(exists (select 1 from supabase_migrations.schema_migrations where version = v), 'history version ' || v || ' present')
  from unnest(array['20260629072505', '20261018054719', '20261018054722', '20261018054726']) v;

select * from finish();
rollback;
