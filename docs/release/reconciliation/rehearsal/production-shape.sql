-- Production-shape fixture for the reconciliation rehearsal (SYNTHETIC DATA).
--
-- Applied to a local build of what production has (every repository
-- migration up to 0063 plus protected_record_operations, without
-- restrict_direct_record_writes) after seed-production-shape.sql. It recreates
-- each difference the G0 production inspection reported, with the exact
-- definitions read-only package 2 returned on 9 December 2026 (R01, R03, R05,
-- R06, R08, R09, R10, R13). Value mixes are production's proportions scaled to
-- the synthetic document count. Nothing here is, or is derived from,
-- production data.

begin;

-- 1. patient_documents: document optimisation and source retention (R03).
-- All nine columns nullable, no default; source_deleted_by is text.
alter table public.patient_documents
  add column upload_optimisation_status text,
  add column upload_optimisation_version text,
  add column source_mime_type text,
  add column source_file_size bigint,
  add column source_retention_status text,
  add column source_object_checked_at timestamptz,
  add column source_deleted_at timestamptz,
  add column source_deleted_by text,
  add column source_delete_reason text;
alter table public.patient_documents alter column compression_status drop default, alter column compression_status drop not null;
drop index public.patient_documents_compression_pending_idx;
create index patient_documents_compression_pending_idx on public.patient_documents (uploaded_at)
  where archived_at is null and compression_status in ('pending', 'failed', 'in_progress', 'uploaded', 'verified');

-- Status combinations (R05, production 2,954 rows -> synthetic):
--   NULL / NULL / NULL                               85.9%   the rest
--   NULL / optimised / not_retained_at_ingest        289     ~1 in 10
--   compressed / not_applicable / missing            107     ~1 in 28
--   NULL / not_applicable / retained                  19     4
--   skipped / not_applicable / retained                1     1
--   NULL / unknown / deleted (with deletion audit)     1     1
with d as (select id, row_number() over (order by id) as n from public.patient_documents),
k as (select id, n, case
    when n = 1 then 'deleted'
    when n = 2 then 'skipped'
    when n between 3 and 6 then 'retained'
    when n % 28 = 0 then 'compressed'
    when n % 10 = 0 then 'optimised'
    else 'plain' end as kind from d)
update public.patient_documents p set
  compression_status = case k.kind when 'compressed' then 'compressed' when 'skipped' then 'skipped' end,
  compression_version = case when k.kind = 'compressed' then 'v1' end,
  compressed_at = case when k.kind = 'compressed' then timestamptz '2026-06-29 03:00+00' + (k.n || ' seconds')::interval end,
  original_storage_key = case when k.kind = 'compressed' then p.storage_key || '.original' end,
  upload_optimisation_status = case k.kind when 'optimised' then 'optimised' when 'deleted' then 'unknown'
    when 'plain' then null else 'not_applicable' end,
  upload_optimisation_version = case when k.kind = 'optimised' then 'browser-jpeg-q85-v1' end,
  source_mime_type = case when k.kind = 'optimised' then 'image/heic' end,
  source_file_size = case when k.kind = 'optimised' and k.n % 20 = 0 then p.file_size * 4 end,
  source_retention_status = case k.kind when 'optimised' then 'not_retained_at_ingest' when 'compressed' then 'missing'
    when 'deleted' then 'deleted' when 'plain' then null else 'retained' end,
  source_object_checked_at = case when k.kind in ('optimised', 'compressed', 'deleted') then timestamptz '2026-11-20 02:00+00' + (k.n || ' seconds')::interval end,
  source_deleted_at = case when k.kind = 'deleted' then timestamptz '2026-11-25 02:00+00' end,
  source_deleted_by = case when k.kind = 'deleted' then 'synthetic-operator' end,
  source_delete_reason = case when k.kind = 'deleted' then 'synthetic: source object removed after verified backup' end
from k where k.id = p.id;

alter table public.patient_documents
  add constraint patient_documents_source_file_size_chk check (source_file_size is null or source_file_size >= 0),
  add constraint patient_documents_source_retention_status_chk check (source_retention_status is null
    or source_retention_status in ('retained', 'not_retained_at_ingest', 'deleted', 'missing', 'not_applicable', 'unknown')),
  add constraint patient_documents_upload_optimisation_status_chk check (upload_optimisation_status is null
    or upload_optimisation_status in ('not_applicable', 'not_needed', 'optimised', 'failed', 'unknown')),
  add constraint patient_documents_deleted_source_audit_chk check (source_retention_status is distinct from 'deleted' or (
    source_deleted_at is not null and nullif(btrim(source_deleted_by), '') is not null and nullif(btrim(source_delete_reason), '') is not null));

-- 2. file_number_reservations: created out of band in production (R08).
-- Production's column order; integer seq; NOT NULL reason; forced RLS; no
-- seq > 0 check; 9 reservations, all consumed.
drop table public.file_number_reservations;
create table public.file_number_reservations (
  prefix      text not null,
  year        integer not null,
  seq         integer not null,
  reason      text not null,
  created_at  timestamptz not null default now(),
  consumed_at timestamptz,
  consumed_by uuid,
  constraint file_number_reservations_pkey primary key (prefix, year, seq)
);
alter table public.file_number_reservations enable row level security, force row level security;
revoke all on public.file_number_reservations from anon, authenticated;
insert into public.file_number_reservations (prefix, year, seq, reason, created_at, consumed_at)
select (array['SEB', 'FOU', 'ARW'])[1 + g % 3], 2026, g, 'synthetic: reserved slot ' || g,
       timestamptz '2026-06-05 08:00+00', timestamptz '2026-06-05 09:00+00' + (g || ' hours')::interval
  from generate_series(1, 9) g;

-- 3. Minor/identity guardrail: repository definition, validated (R09).
alter table public.patients validate constraint patients_identity_minor_guardrails;

-- 4. Accepted difference (not reconciled): practice_settings default.
alter table public.practice_settings alter column doctor_qualifications set default 'synthetic production default';
-- Bucket: production's 25 MiB limit (R10; captured by 20261206090000).
update storage.buckets set file_size_limit = 26214400 where id = 'patient-documents';

-- 5. Extra roles policy (R06: exact duplicate of roles_read_authenticated).
create policy roles_select_authenticated on public.roles for select to authenticated using (true);

-- 6. Function drift (R01): all 25 flagged functions formatting-only (code
-- re-pasted through the SQL editor), the four compression functions with
-- search_path pinned, and write_audit_entry stricter than the baseline
-- (audit_writer and service_role only).
do $f$
declare v_oid oid; v_def text; v_owner text;
begin
  for v_oid, v_owner in
    select p.oid, pg_get_userbyid(p.proowner) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = any (array[
       'allocate_file_number', 'audit_canonical_json', 'audit_iso8601_utc', 'create_app_secret',
       'current_app_role', 'documents_pending_backup', 'documents_pending_backup_count',
       'enforce_clinical_note_author_is_doctor', 'get_my_app_profile',
       'lease_patient_document_for_compression', 'onboard_patient',
       'patient_document_compression_status_counts', 'prevent_consent_record_mutation',
       'prevent_finalised_clinical_note_mutation', 'read_app_secret', 'release_maintenance_lock',
       'rollback_patient_document_compression', 'set_updated_at', 'stage_billing_export_items',
       'swap_patient_document_to_compressed', 'try_acquire_maintenance_lock', 'update_app_secret',
       'void_clinical_note', 'write_audit_entry', 'write_audit_entry_atomic'])
  loop
    v_def := pg_get_functiondef(v_oid);
    v_def := regexp_replace(v_def, '\$function\$\s*$', E'\n  -- pasted through the SQL editor\n$function$');
    execute format('set local role %I', v_owner);
    execute v_def;
    reset role;
  end loop;
end
$f$;
alter function public.lease_patient_document_for_compression(uuid) set search_path = public, pg_temp;
alter function public.patient_document_compression_status_counts() set search_path = public, pg_temp;
do $c$
declare v_sig regprocedure;
begin
  for v_sig in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.proname in ('rollback_patient_document_compression', 'swap_patient_document_to_compressed')
  loop
    execute format('alter function %s set search_path = public, pg_temp', v_sig);
  end loop;
end
$c$;
revoke execute on function public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz) from authenticated;

-- 7. Audit outbox (R13): 4,942 dead-lettered, unprocessed events from 9 June
-- to 4 August 2026 with production's dead-letter reasons, and 2,030 processed
-- events; nothing pending. Synthetic payloads.
insert into public.audit_log_outbox (payload_json, reason, attempt_count, available_at, processed_at, last_error, created_at, dead_lettered_at)
select jsonb_build_object('actorUserId', null, 'actorRole', 'staff', 'action', 'patient_view', 'entityType', 'patients',
         'entityId', gen_random_uuid(), 'patientId', null, 'metadata', jsonb_build_object('synthetic', true),
         'occurredAt', ts),
       (array['circuit_open', 'non_transient', 'transient_exhausted'])[1 + g % 3], 10, ts, null,
       'synthetic: dead letter', ts, ts + interval '1 hour'
  from (select g, timestamptz '2026-06-09 08:00+00' + (g * interval '1 minute') * 16.21 as ts from generate_series(0, 4941) g) s;
insert into public.audit_log_outbox (payload_json, reason, attempt_count, available_at, processed_at, last_error, created_at)
select jsonb_build_object('actorUserId', null, 'actorRole', 'staff', 'action', 'patient_view', 'entityType', 'patients',
         'entityId', gen_random_uuid(), 'patientId', null, 'metadata', jsonb_build_object('synthetic', true),
         'occurredAt', ts),
       'circuit_open', 1, ts, ts + interval '5 minutes', null, ts
  from (select timestamptz '2026-06-09 08:00+00' + (g * interval '1 minute') * 39 as ts from generate_series(0, 2029) g) s;

commit;
