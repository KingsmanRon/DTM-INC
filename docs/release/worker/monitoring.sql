-- Communications worker health. Read-only; run in the SQL editor at any time.
-- pg_net keeps responses for pg_net.ttl (6 hours by default); the only
-- pg_net callers are the tick and the watchdog alert.
select
  (select max(created) from net._http_response
    where status_code = 200 and content like '{"ok":true%')                         as last_successful_tick,
  (select count(*) from net._http_response
    where created > now() - interval '1 hour' and content like '{"ok":true%')        as ok_ticks_last_hour,
  (select count(*) from net._http_response
    where created > now() - interval '1 hour' and content like '{"ok":false%')       as ticks_with_errors_last_hour,
  (select count(*) from net._http_response
    where created > now() - interval '1 hour'
      and (coalesce(timed_out, false) or error_msg is not null or status_code is distinct from 200)) as failed_calls_last_hour,
  (select count(*) from cron.job_run_details d join cron.job j using (jobid)
    where j.jobname = 'dtm-communications-tick' and d.start_time > now() - interval '1 hour'
      and d.status <> 'succeeded')                                                    as failed_cron_runs_last_hour,
  (select active from cron.job where jobname = 'dtm-communications-tick')            as tick_job_active,
  (select count(*) from public.sms_dispatches where status = 'queued' and send_after <= now()) as due_messages_waiting,
  (select max(now() - send_after) from public.sms_dispatches
    where status = 'queued' and send_after <= now())                                  as oldest_due_message_age,
  (select count(*) from public.sms_dispatches where status in ('unknown', 'needs_review')) as messages_needing_review;
