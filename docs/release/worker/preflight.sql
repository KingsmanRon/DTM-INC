-- READ-ONLY production inventory. Run in the Supabase SQL editor before
-- applying 20261211093000 or install-scheduler.sql. Returns names only:
-- no secret value, request header or patient data is selected.

-- 1. Extensions and their schemas. install-scheduler.sql aborts if `http`
--    already exists outside dtm_scheduler: review it, never force it.
select extname, extnamespace::regnamespace as schema, extversion
from pg_extension where extname in ('pg_cron','pg_net','http','supabase_vault','pgsodium') order by 1;

-- 2. Cron jobs (expect zero, or a disabled dtm-communications-tick).
select jobid, jobname, schedule, command, active from cron.job order by jobid;

-- 3. Vault secret NAMES only.
select name, created_at, updated_at from vault.secrets order by name;

-- 4. Latest applied migrations (expect 20261210090000 last, 20261211093000 absent).
select version, name from supabase_migrations.schema_migrations order by version desc limit 5;

-- 5. Scheduler schema and telemetry objects.
select exists(select 1 from pg_namespace where nspname='dtm_scheduler') as dtm_scheduler_exists,
       to_regclass('public.communication_worker_runs') as worker_runs_table,
       to_regprocedure('public.communication_worker_health()') as health_fn;

-- 6. pg_net queue exposure to application roles (finding for Step 8).
select r.rolname,
       has_table_privilege(r.rolname,'net.http_request_queue','select') as can_read_queue,
       has_table_privilege(r.rolname,'net._http_response','select') as can_read_responses
from pg_roles r where r.rolname in ('anon','authenticated','service_role')
  and to_regclass('net.http_request_queue') is not null;

-- 7. pg_net consumers: functions/triggers referencing net.http_*.
select p.oid::regprocedure from pg_proc p
where p.prosrc ~* 'net\.http_(get|post|delete)' and p.pronamespace::regnamespace::text not in ('net','extensions');
select tgname, tgrelid::regclass from pg_trigger where not tgisinternal
  and tgfoid in (select oid from pg_proc where prosrc ~* 'net\.http_');

-- 8. The original approved SMS: state only (no number, no body).
select d.id, d.status, d.attempts, d.last_error, d.provider_message_id is not null as has_provider_id,
       d.send_after, d.send_before, d.actual_credits, c.status as campaign_status
from public.sms_dispatches d left join public.sms_campaigns c on c.id = d.campaign_id
where d.status not in ('delivered','failed','cancelled','suppressed','stale')
order by d.created_at limit 20;
