-- Run once as the database administrator, after the schema and route are qualified.
-- This script registers a DISABLED job. No credential belongs in the SQL editor.
begin;
create schema if not exists dtm_scheduler;
revoke all on schema dtm_scheduler from public, anon, authenticated, service_role;
create extension if not exists http with schema dtm_scheduler;
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'http' and extnamespace = 'dtm_scheduler'::regnamespace)
  then raise exception 'Existing http installation must be reviewed before installation'; end if;
end $$;

create or replace function dtm_scheduler.tick() returns void
language plpgsql security invoker
set search_path = ''
as $$
declare
  bearer text;
  reply dtm_scheduler.http_response;
begin
  select decrypted_secret into strict bearer from vault.decrypted_secrets where name='dtm_cron_secret';
  if nullif(bearer,'') is null then raise exception 'Missing scheduler configuration'; end if;
  begin
    -- These are libcurl options scoped to this dedicated cron connection.
    perform dtm_scheduler.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS','5000');
    perform dtm_scheduler.http_set_curlopt('CURLOPT_TIMEOUT_MS','55000');
    perform dtm_scheduler.http_set_curlopt('CURLOPT_SSL_VERIFYHOST','2');
    perform dtm_scheduler.http_set_curlopt('CURLOPT_SSL_VERIFYPEER','1');
    select * into reply from dtm_scheduler.http(row('GET',
      'https://dtmhealth.co.za/api/v1/internal/communications/tick',
      array[row('Authorization','Bearer ' || bearer)::dtm_scheduler.http_header],
      null,null)::dtm_scheduler.http_request);
    perform dtm_scheduler.http_reset_curlopt();
  exception when others then
    perform dtm_scheduler.http_reset_curlopt();
    -- Omit upstream response bodies, headers and extension diagnostics from cron history.
    raise exception 'DTM communications transport failed (%)', SQLSTATE;
  end;
  if reply.status is distinct from 200 then raise exception 'DTM worker HTTP %', reply.status; end if;
  begin
    if coalesce(reply.content::jsonb @> '{"ok":true}',false) and (reply.content::jsonb ->> 'halted') is null then return; end if;
  exception when invalid_text_representation then null;
  end;
  raise exception 'DTM worker reported an unsuccessful execution';
end $$;
revoke all on function dtm_scheduler.tick() from public,anon,authenticated,service_role;
do $$
declare job_id bigint;
begin
  if not exists (select 1 from cron.job where jobname='dtm-communications-tick') then
    job_id := cron.schedule('dtm-communications-tick','*/5 * * * *','select dtm_scheduler.tick()');
    perform cron.alter_job(job_id,active := false);
  elsif not exists (select 1 from cron.job where jobname='dtm-communications-tick' and command='select dtm_scheduler.tick()' and schedule='*/5 * * * *') then
    raise exception 'Review the existing communications job before installation';
  end if;
end $$;
commit;
