-- READ-ONLY checks after applying 20261211093000 and install-scheduler.sql.
-- One result table (the SQL editor shows only the last result). Every row
-- should read true; none selects a secret value. 'job active' is false until
-- Step 5 and 'vault entry named dtm_cron_secret' until the Vault entry exists.

-- Telemetry migration
select 'runs table exists' as check, to_regclass('public.communication_worker_runs') is not null as ok
union all select 'RLS enabled', relrowsecurity from pg_class where oid='public.communication_worker_runs'::regclass
union all select 'anon denied', not (has_table_privilege('anon','public.communication_worker_runs','select')
  or has_table_privilege('anon','public.communication_worker_runs','insert'))
union all select 'authenticated denied', not (has_table_privilege('authenticated','public.communication_worker_runs','select')
  or has_table_privilege('authenticated','public.communication_worker_runs','insert')
  or has_table_privilege('authenticated','public.communication_worker_runs','update'))
union all select 'service_role allowed', has_table_privilege('service_role','public.communication_worker_runs','insert')
  and has_table_privilege('service_role','public.communication_worker_runs','update')
union all select 'functions present', to_regprocedure('public.communication_queue_health()') is not null
  and to_regprocedure('public.communication_worker_health()') is not null
  and to_regprocedure('public.finish_communication_worker_run(uuid,boolean,integer,integer,integer,integer,text)') is not null
union all select 'functions private', not has_function_privilege('authenticated','public.communication_worker_health()','execute')
  and not has_function_privilege('anon','public.finish_communication_worker_run(uuid,boolean,integer,integer,integer,integer,text)','execute')
  and has_function_privilege('service_role','public.communication_worker_health()','execute')
union all select 'record_sms_results knows needs_review', prosrc like '%when ''needs_review'' then ''needs_review''%'
  from pg_proc where oid='public.record_sms_results(uuid,jsonb)'::regprocedure
union all select 'provider_rejected halt allowed', pg_get_constraintdef(oid) like '%provider_rejected%'
  from pg_constraint where conrelid='public.communication_worker_runs'::regclass and contype='c' and conname like '%halt_reason%'
-- Scheduler
union all select 'http in dtm_scheduler', exists(select 1 from pg_extension where extname='http' and extnamespace='dtm_scheduler'::regnamespace)
union all select 'job present', exists(select 1 from cron.job where jobname='dtm-communications-tick'
  and schedule='*/5 * * * *' and command='select dtm_scheduler.tick()')
union all select 'no other command in job', not exists(select 1 from cron.job where jobname='dtm-communications-tick'
  and command <> 'select dtm_scheduler.tick()')
union all select 'app roles lack dtm_scheduler USAGE', not (has_schema_privilege('anon','dtm_scheduler','USAGE')
  or has_schema_privilege('authenticated','dtm_scheduler','USAGE'))
union all select 'tick not callable by app roles', not (has_function_privilege('anon','dtm_scheduler.tick()','execute')
  or has_function_privilege('authenticated','dtm_scheduler.tick()','execute'))
union all select 'vault entry named dtm_cron_secret', exists(select 1 from vault.secrets where name='dtm_cron_secret')
union all select 'queue health runs as owner', prosecdef from pg_proc where oid='public.communication_queue_health()'::regprocedure
union all select 'settle lookup runs as owner', prosecdef from pg_proc where oid='public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric)'::regprocedure
union all select 'job active', coalesce((select active from cron.job where jobname='dtm-communications-tick'), false);
