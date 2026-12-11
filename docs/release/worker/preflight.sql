-- READ-ONLY production inventory, one result table (the SQL editor shows only
-- the last result). Run before apply-production.sql. Names and states only:
-- no secret value, request header, phone number or message text is selected.
-- STOP if an `extension | http` row shows a schema other than dtm_scheduler.
select * from (
  select 1 as n, 'extension' as section, extname::text as item,
         extnamespace::regnamespace::text || ' ' || extversion as detail
  from pg_extension where extname in ('pg_cron','pg_net','http','supabase_vault','pgsodium')
  union all
  select 2, 'cron job', jobname::text, schedule || ' | active=' || active || ' | ' || left(command, 80) from cron.job
  union all
  select 3, 'vault name', name::text, 'updated ' || updated_at::text from vault.secrets
  union all
  select 4, 'migration', version::text, name::text
  from (select version, name from supabase_migrations.schema_migrations order by version desc limit 5) m
  union all
  select 5, 'object', 'dtm_scheduler schema', (exists(select 1 from pg_namespace where nspname='dtm_scheduler'))::text
  union all
  select 5, 'object', 'communication_worker_runs', coalesce(to_regclass('public.communication_worker_runs')::text, 'absent')
  union all
  select 6, 'pg_net queue', r.rolname::text,
         'can_read_queue=' || has_table_privilege(r.rolname, 'net.http_request_queue', 'select')
  from pg_roles r
  where r.rolname in ('anon','authenticated','service_role')
    and exists (select 1 from pg_class c join pg_namespace s on s.oid = c.relnamespace
                where s.nspname = 'net' and c.relname = 'http_request_queue')
  union all
  select 7, 'pg_net caller fn', p.oid::regprocedure::text, p.pronamespace::regnamespace::text
  from pg_proc p
  where p.prosrc ~* 'net\.http_(get|post|delete)' and p.pronamespace::regnamespace::text not in ('net','extensions')
  union all
  select 7, 'pg_net trigger', t.tgname::text, t.tgrelid::regclass::text
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
  where not t.tgisinternal and p.prosrc ~* 'net\.http_'
  union all
  select 8, 'open dispatch', d.id::text,
         d.status || ' | attempts=' || d.attempts || ' | ' || coalesce(d.last_error, '-')
         || ' | provider_id=' || (d.provider_message_id is not null)
         || ' | send_before=' || coalesce(d.send_before::text, '-') || ' | campaign=' || coalesce(c.status, '-')
  from public.sms_dispatches d left join public.sms_campaigns c on c.id = d.campaign_id
  where d.status not in ('delivered','failed','cancelled','suppressed','stale')
) inventory order by n, item;
