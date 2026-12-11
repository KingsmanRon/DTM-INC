-- Production's service_role has no SELECT on public.appointments (record
-- protection). communication_queue_health() read it with the caller's rights,
-- so finish_communication_worker_run() failed and every scheduled tick
-- returned 503 although dispatch itself succeeded. settle_sms_lookup() locks
-- sms_dispatches FOR UPDATE with the caller's rights and has the same exposure.
-- Both run as their owner instead. Each keeps search_path = '' and stays
-- executable by service_role only; queue health returns aggregates only.
alter function public.communication_queue_health() security definer;
alter function public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric) security definer;
revoke all on function public.communication_queue_health(),
  public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric) from public, anon, authenticated;
grant execute on function public.communication_queue_health(),
  public.settle_sms_lookup(uuid,integer,boolean,text,text,numeric) to service_role;
