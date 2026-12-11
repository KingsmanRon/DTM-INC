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
set http.curlopt_connecttimeout_ms = '5000'
set http.curlopt_timeout_ms = '55000'
set http.curlopt_ssl_verifyhost = '2'
set http.curlopt_ssl_verifypeer = '1'
as $$
declare
  bearer text;
  reply dtm_scheduler.http_response;
begin
  select decrypted_secret into strict bearer from vault.decrypted_secrets where name='dtm_cron_secret';
  if nullif(bearer,'') is null then raise exception 'Missing scheduler configuration'; end if;
  begin
    select * into reply from dtm_scheduler.http(row('GET',
      'https://dtmhealth.co.za/api/v1/internal/communications/tick',
      array[row('Authorization','Bearer ' || bearer)::dtm_scheduler.http_header],
      null,null)::dtm_scheduler.http_request);
    if reply.status <> 200 or (reply.content::jsonb->'ok') is distinct from 'true'::jsonb
    then raise exception 'Tick unsuccessful'; end if;
  exception when others then
    -- Omit upstream response bodies, headers and extension diagnostics from cron history.
    raise exception 'DTM communications tick unsuccessful';
  end;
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
