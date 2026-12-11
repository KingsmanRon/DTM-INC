-- READ-ONLY, Step 5. automatic runs matched to worker runs (manual ticks are excluded by
-- requiring a cron.job_run_details row within 60 s of the worker run start).
select r.start_time, r.end_time, r.status, w.started_at, w.ok, w.claimed, w.submitted, w.halt_reason
from cron.job_run_details r join cron.job j using (jobid)
left join lateral (select * from public.communication_worker_runs w
  where w.started_at between r.start_time and r.start_time + interval '60 seconds'
  order by w.started_at limit 1) w on true
where j.jobname='dtm-communications-tick' order by r.start_time desc limit 10;
