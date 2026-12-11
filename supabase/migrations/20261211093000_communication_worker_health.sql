-- Scheduled invocations only. Inline sends must never advance the scheduler heartbeat.
create table public.communication_worker_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  ok boolean,
  duration_ms integer check (duration_ms >= 0),
  claimed integer not null default 0,
  submitted integer not null default 0,
  failed integer not null default 0,
  released integer not null default 0,
  awaiting_reconciliation integer,
  oldest_overdue_at timestamptz,
  halt_reason text check (halt_reason in ('auth','rate_limited','insufficient_credits','not_configured'))
);
create index communication_worker_runs_started on public.communication_worker_runs (started_at desc);
alter table public.communication_worker_runs enable row level security;
revoke all on public.communication_worker_runs from public, anon, authenticated;
grant select, insert, update, delete on public.communication_worker_runs to service_role;

create function public.communication_queue_health()
returns table (oldest_overdue_at timestamptz, awaiting_reconciliation integer, manual_review integer)
language sql stable security invoker set search_path = '' as $$
  select min(d.send_after) filter (where s.sms_enabled and d.status = 'queued' and d.send_after <= now()
    and (d.send_before is null or d.send_before > now())
    and (d.campaign_id is null or c.status in ('sending','scheduled'))
    and (d.appointment_id is null or d.purpose not in ('booking_confirmation','appointment_reminder')
      or (a.status = 'booked' and a.starts_at = d.appointment_starts_at and a.starts_at > now()))
    and (d.purpose not in ('campaign','birthday') or not exists (
      select 1 from public.sms_opt_outs o where o.phone_e164 = d.recipient_e164))),
    count(*) filter (where d.status in ('unknown','needs_review'))::integer,
    count(*) filter (where d.status = 'needs_review')::integer
  from public.sms_dispatches d
  cross join public.messaging_settings s
  left join public.sms_campaigns c on c.id = d.campaign_id
  left join public.appointments a on a.id = d.appointment_id
  where s.id = 1 and d.status in ('queued','unknown','needs_review')
$$;

create function public.finish_communication_worker_run(
  p_id uuid, p_ok boolean, p_claimed integer, p_submitted integer, p_failed integer, p_released integer, p_halt text
) returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.communication_worker_runs r set
    finished_at = clock_timestamp(), ok = p_ok,
    duration_ms = greatest(0,round(extract(epoch from (clock_timestamp()-r.started_at))*1000))::integer,
    claimed = p_claimed, submitted = p_submitted, failed = p_failed, released = p_released,
    halt_reason = p_halt, oldest_overdue_at = h.oldest_overdue_at,
    awaiting_reconciliation = h.awaiting_reconciliation
  from public.communication_queue_health() h
  where r.id = p_id and r.finished_at is null;
  if not found then raise exception 'worker run unavailable'; end if;
  delete from public.communication_worker_runs where started_at < now() - interval '90 days';
end
$$;

create function public.communication_worker_health()
returns table(last_success timestamptz, consecutive_failures bigint, oldest_overdue_at timestamptz,
              manual_review integer, provider_auth boolean, credit_halt boolean, low_credit_threshold numeric)
language sql stable security invoker set search_path = '' as $$
  with success as (
    select max(finished_at) as last_success from public.communication_worker_runs where ok
  ), latest as (
    select halt_reason from public.communication_worker_runs where finished_at is not null order by finished_at desc limit 1
  )
  select s.last_success, (select count(*) from public.communication_worker_runs r
    where (r.finished_at > coalesce(s.last_success,'-infinity'::timestamptz) and not r.ok)
       or (r.finished_at is null and r.started_at > coalesce(s.last_success,'-infinity'::timestamptz)
           and r.started_at < now() - interval '2 minutes')),
    h.oldest_overdue_at,h.manual_review,coalesce(l.halt_reason='auth',false),
    coalesce(l.halt_reason='insufficient_credits',false),m.low_credit_threshold
  from success s cross join public.communication_queue_health() h
  cross join public.messaging_settings m left join latest l on true where m.id=1
$$;
revoke all on function public.communication_queue_health(), public.communication_worker_health(),
  public.finish_communication_worker_run(uuid,boolean,integer,integer,integer,integer,text) from public, anon, authenticated;
grant execute on function public.communication_queue_health(), public.communication_worker_health(),
  public.finish_communication_worker_run(uuid,boolean,integer,integer,integer,integer,text) to service_role;
