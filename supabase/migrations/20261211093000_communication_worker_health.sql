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
  halt_reason text check (halt_reason in ('auth','rate_limited','insufficient_credits','not_configured','provider_rejected'))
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

-- A concurrent negative lookup may only advance the lookup round it read.
-- Apply an accepted message's reported cost and status in the same transaction.
create function public.settle_sms_lookup(
  p_id uuid, p_checks integer, p_found boolean, p_provider_message_id text, p_provider_status text, p_credits numeric
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  dispatch public.sms_dispatches%rowtype;
  outcome text;
begin
  select * into dispatch from public.sms_dispatches where id = p_id for update;
  if not found or dispatch.status <> 'unknown' then return 'ignored'; end if;
  if not p_found and (dispatch.reconcile_checks <> p_checks or dispatch.next_check_at > now()) then
    return 'ignored';
  end if;
  outcome := public.record_sms_reconcile(p_id, p_found, p_provider_message_id, p_provider_status);
  if outcome='submitted' and p_credits is not null then
    update public.sms_dispatches set actual_credits = coalesce(actual_credits,p_credits)
    where id = p_id;
  end if;
  return outcome;
end $$;
revoke all on function public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric) from public,anon,authenticated;
grant execute on function public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric) to service_role;

create or replace function public.sms_dispatches_to_poll(p_limit int default 50)
returns table (id uuid, provider_message_id text)
language sql stable security definer set search_path = '' as $$
  select d.id, d.provider_message_id from public.sms_dispatches d
  where (d.status in ('submitted','sent') or (d.status in ('delivered','failed') and d.actual_credits is null))
    and d.provider_message_id is not null
    and d.submitted_at between now() - interval '3 days' and now() - interval '30 minutes'
    and d.updated_at < now() - interval '30 minutes'
  order by d.updated_at limit greatest(1, least(p_limit, 200))
$$;

-- Provider outcomes. Adds 'needs_review': the provider refused the whole
-- request for a reason DTM does not recognise. Nothing was accepted, so the
-- message is neither retried automatically nor failed: a doctor requeues it or
-- marks it failed (resolve_sms_dispatch). The stored reason is the HTTP status
-- and the provider's error code only (e.g. 'http_400:INVALID'), never text.
--   submitted     provider returned a message id
--   rejected      provider refused this message (definite: not sent)
--   unknown       no trustworthy answer (timeout, 5xx, network): reconcile first
--   released      refused before accepting anything, worth retrying (auth,
--                 rate limit, insufficient credit): back to the queue, attempt not counted
--   needs_review  refused before accepting anything, reason unrecognised: a person decides
create or replace function public.record_sms_results(p_claim_token uuid, p_results jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  r jsonb;
  v_n int := 0;
begin
  for r in select * from jsonb_array_elements(coalesce(p_results, '[]'::jsonb)) loop
    update public.sms_dispatches d set
      status = case r ->> 'outcome'
                 when 'submitted' then 'submitted'
                 when 'rejected' then 'failed'
                 when 'released' then 'queued'
                 when 'needs_review' then 'needs_review'
                 else 'unknown' end,
      provider_message_id = case when r ->> 'outcome' = 'submitted' then nullif(r ->> 'provider_message_id', '') end,
      submitted_at = case when r ->> 'outcome' = 'submitted' then now() end,
      final_at     = case when r ->> 'outcome' = 'rejected' then now() end,
      attempts     = case when r ->> 'outcome' = 'released' then greatest(d.attempts - 1, 0) else d.attempts end,
      next_check_at = case when r ->> 'outcome' not in ('submitted', 'rejected', 'released', 'needs_review')
                           then now() + interval '10 minutes' end,
      last_error   = left(nullif(r ->> 'error', ''), 200),
      claim_token = null, claim_expires_at = null,
      claimed_at  = case when r ->> 'outcome' = 'released' then null else d.claimed_at end,
      updated_at = now()
    where d.id = (r ->> 'id')::uuid and d.claim_token = p_claim_token and d.status = 'claimed';
    v_n := v_n + case when found then 1 else 0 end;
    -- A delivery report can arrive before this response is recorded; apply
    -- the latest one that could not be matched at the time.
    if found and r ->> 'outcome' = 'submitted' then
      perform public.apply_sms_status(e.provider_message_id, e.provider_status, null, 'webhook', 'replay:' || e.id)
         from (select x.id, x.provider_message_id, x.provider_status from public.sms_delivery_events x
                where x.provider_message_id = r ->> 'provider_message_id' and x.dispatch_id is null
                order by x.id desc limit 1) e;
    end if;
  end loop;

  -- A campaign is complete when none of its messages can still be sent.
  update public.sms_campaigns c set status = 'completed', completed_at = now()
   where c.status = 'sending'
     and not exists (select 1 from public.sms_dispatches d
                      where d.campaign_id = c.id and d.status in ('queued', 'claimed', 'unknown'));
  return v_n;
end;
$$;
revoke all on function public.record_sms_results(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_sms_results(uuid, jsonb) to service_role;
