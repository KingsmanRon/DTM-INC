-- Production-shape fixture for the reconciliation rehearsal (SYNTHETIC DATA).
--
-- Applied to a local build of what production has (every repository
-- migration up to 0063 plus protected_record_operations, without
-- restrict_direct_record_writes) after seed-production-shape.sql. It recreates
-- each difference the G0 production inspection reported on 9 December 2026,
-- so the reconciliation migrations are rehearsed against the same shape.
--
-- Definitions marked ASSUMED are reconstructions: G0 reported that the
-- objects differ, not their exact definitions. They match the provisional
-- capture in 20261206090000_reconcile_production_drift.sql. When inspection
-- package 2 returns the production definitions, update both and re-run.
-- Nothing here is, or is derived from, production data.

begin;

-- 1. patient_documents: document optimisation and source retention (ASSUMED types)
alter table public.patient_documents
  add column upload_optimisation_status text,
  add column upload_optimisation_version text,
  add column source_mime_type text,
  add column source_file_size bigint,
  add column source_retention_status text not null default 'retained',
  add column source_object_checked_at timestamptz,
  add column source_deleted_at timestamptz,
  add column source_deleted_by uuid,
  add column source_delete_reason text;
alter table public.patient_documents
  add constraint patient_documents_upload_optimisation_status_chk
    check (upload_optimisation_status is null or upload_optimisation_status in ('pending', 'optimised', 'not_required', 'failed')),
  add constraint patient_documents_source_file_size_chk check (source_file_size is null or source_file_size > 0),
  add constraint patient_documents_source_retention_status_chk check (source_retention_status in ('retained', 'pending_deletion', 'deleted')),
  add constraint patient_documents_deleted_source_audit_chk
    check ((source_deleted_at is null and source_deleted_by is null and source_delete_reason is null)
        or (source_deleted_at is not null and source_delete_reason is not null));
alter table public.patient_documents alter column compression_status drop default, alter column compression_status drop not null;
drop index public.patient_documents_compression_pending_idx;
create index patient_documents_compression_pending_idx on public.patient_documents (uploaded_at)
  where compression_status is null or compression_status in ('pending', 'failed', 'in_progress', 'uploaded', 'verified');

-- Synthetic values: every third image optimised, a share of those with the
-- source original removed, a few documents never assessed (NULL status).
with d as (select id, row_number() over (order by id) as n from public.patient_documents)
update public.patient_documents p set
  upload_optimisation_status = case when d.n % 3 = 0 then 'optimised' when d.n % 3 = 1 then 'not_required' else null end,
  upload_optimisation_version = case when d.n % 3 = 0 then 'webp-q80-v1' end,
  source_mime_type = case when d.n % 3 = 0 then 'image/jpeg' end,
  source_file_size = case when d.n % 3 = 0 then p.file_size * 3 end,
  source_object_checked_at = case when d.n % 3 = 0 then timestamptz '2026-11-20 02:00+00' + (d.n || ' seconds')::interval end,
  source_retention_status = case when d.n % 9 = 0 then 'deleted' else 'retained' end,
  source_deleted_at = case when d.n % 9 = 0 then timestamptz '2026-11-25 02:00+00' end,
  source_deleted_by = case when d.n % 9 = 0 then (select id from public.app_users order by id limit 1) end,
  source_delete_reason = case when d.n % 9 = 0 then 'synthetic: original removed after verified backup' end,
  compression_status = case when d.n % 17 = 0 then null else p.compression_status end
from d where d.id = p.id;

-- 2. file_number_reservations: created out of band in production (ASSUMED
-- types: integer seq, NOT NULL reason; different column order; forced RLS;
-- no seq > 0 check).
create temporary table _fnr_rows on commit drop as select * from public.file_number_reservations;
drop table public.file_number_reservations;
create table public.file_number_reservations (
  prefix      text not null,
  year        integer not null,
  seq         integer not null,
  consumed_at timestamptz,
  consumed_by uuid,
  created_at  timestamptz not null default now(),
  reason      text not null,
  constraint file_number_reservations_pkey primary key (prefix, year, seq)
);
alter table public.file_number_reservations enable row level security, force row level security;
revoke all on public.file_number_reservations from anon, authenticated;
insert into public.file_number_reservations (prefix, year, seq, consumed_at, consumed_by, created_at, reason)
select prefix, year, seq, consumed_at, consumed_by, created_at, coalesce(reason, 'synthetic reservation') from _fnr_rows;
insert into public.file_number_reservations (prefix, year, seq, reason)
values ('SEB', 2027, 1, 'synthetic: reserved for a returning patient'), ('FOU', 2027, 3, 'synthetic: reserved slot');

-- 3. Minor/identity guardrail validated in production (ASSUMED definition).
alter table public.patients validate constraint patients_identity_minor_guardrails;

-- 4. Accepted differences (not reconciled): practice_settings default and bucket limit.
alter table public.practice_settings alter column doctor_qualifications set default 'synthetic production default';
update storage.buckets set file_size_limit = 52428800 where id = 'patient-documents';

-- 5. Extra roles policy and a wider EXECUTE grant on write_audit_entry.
create policy roles_select_authenticated on public.roles for select to authenticated using (true);
grant execute on function public.write_audit_entry(text, text, uuid, public.role_name, public.audit_action, text, uuid, uuid, jsonb, inet, text, timestamptz) to public;

-- 6. Function drift: formatting only (set_updated_at), a stricter search_path
-- than the baseline (set_updated_at), and an older repository version
-- (try_acquire_maintenance_lock, from 0023; applied by the rehearsal script).
do $f$
declare v_def text;
begin
  v_def := pg_get_functiondef('public.set_updated_at()'::regprocedure);
  v_def := regexp_replace(v_def, '\$function\$\s*$', E'\n  -- reformatted in the SQL editor\n$function$');
  execute v_def;
end
$f$;
alter function public.set_updated_at() set search_path = '';

-- 7. Audit outbox: 4,942 dead-lettered, unprocessed events from 9 June to
-- 4 August 2026 (synthetic payloads; no pending events).
insert into public.audit_log_outbox (payload_json, reason, attempt_count, available_at, processed_at, last_error, created_at, dead_lettered_at)
select jsonb_build_object('actorUserId', null, 'actorRole', 'staff', 'action', 'patient_view', 'entityType', 'patients',
         'entityId', gen_random_uuid(), 'patientId', null, 'metadata', jsonb_build_object('synthetic', true),
         'occurredAt', ts),
       'synthetic_dead_letter', 10, ts, null, 'synthetic: permission denied for table audit_logs', ts, ts + interval '1 hour'
  from (select timestamptz '2026-06-09 08:00+00' + (g * interval '1 minute') * 16.21 as ts from generate_series(0, 4941) g) s;

commit;
