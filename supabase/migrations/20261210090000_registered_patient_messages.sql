-- No existing standing authority is implied. A doctor must approve version 1.
alter table public.messaging_settings add column medical_aid_daily_cap integer not null default 0
  check (medical_aid_daily_cap between 0 and 100);
alter table public.sms_campaigns drop constraint sms_campaigns_audience_check,
  add constraint sms_campaigns_audience_check check (audience in
    ('active_patients','appointments_on_date','appointments_in_closure','selected_numbers','registered_patients'));
alter table public.sms_dispatches drop constraint sms_dispatches_purpose_check,
  add constraint sms_dispatches_purpose_check check (purpose in ('campaign','booking_confirmation',
    'appointment_reminder','appointment_cancellation','appointment_rescheduled','birthday','medical_aid_submission'));
alter type public.audit_action add value if not exists 'medical_aid_notice_queued';

create function public.set_medical_aid_authority(p_daily_cap integer)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.current_app_role() is distinct from 'doctor' or (auth.jwt()->>'aal') is distinct from 'aal2' then
    raise exception 'doctor verification required' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(hashtext('sms-budget'));
  update public.messaging_settings set medical_aid_daily_cap = p_daily_cap where id=1;
  perform public.enqueue_record_mutation_audit(auth.uid(),'doctor','messaging_settings_update','messaging_settings',null,null,
    jsonb_build_object('template','medical_aid_v1','daily_cap',p_daily_cap));
end $$;
revoke all on function public.set_medical_aid_authority(integer) from public, anon, service_role;
grant execute on function public.set_medical_aid_authority(integer) to authenticated;

-- DTM's authenticated clinical registry is practice-wide. Revoked guardian contacts
-- never fall back to the child's number. Preserve input order for a stable preview.
create function public.registered_sms_contacts(p_ids uuid[])
returns table(patient_id uuid, first_names text, phone text, allowed boolean, exclusion text)
language sql stable security definer set search_path='' as $$
  select i.id, p.first_names,
    case when m.minor then g.phone_e164 else p.phone end,
    coalesce(c.sms_announcements,true),
    case when p.id is null then 'unavailable' when m.minor and g.patient_id is null then 'no_guardian' end
  from unnest(p_ids) with ordinality i(id,pos)
  left join public.patients p on p.id=i.id and p.status='active' and p.archived_at is null
  cross join lateral (select public.patient_is_minor(p.is_minor,p.date_of_birth,(now() at time zone 'Africa/Johannesburg')::date) as minor) m
  left join public.patient_sms_guardians g on g.patient_id=p.id and g.revoked_at is null
  left join public.patient_communication_preferences c on c.patient_id=p.id
  where cardinality(p_ids) between 1 and 50 order by i.pos;
$$;
revoke all on function public.registered_sms_contacts(uuid[]) from public,anon,authenticated;
grant execute on function public.registered_sms_contacts(uuid[]) to service_role;

-- Conservative comparison against the stored contact. Unknown formats fail closed.
create function public.registered_sms_contact_matches(p_id uuid,p_e164 text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.registered_sms_contacts(array[p_id]) c
    cross join lateral (select regexp_replace(c.phone,'[[:space:]().-]','','g') as n) v
    where c.allowed and c.exclusion is null and
      case when v.n like '00%' then '+'||substr(v.n,3)
           when v.n ~ '^0[0-9]{9}$' then '+27'||substr(v.n,2)
           when v.n ~ '^27[0-9]{9}$' then '+'||v.n else v.n end = p_e164
      and not exists(select 1 from public.sms_opt_outs o where o.phone_e164=p_e164));
$$;
revoke all on function public.registered_sms_contact_matches(uuid,text) from public,anon,authenticated;

create function public.queue_medical_aid_notice(p_actor uuid,p_patient uuid,p_e164 text,p_country text,p_request uuid,p_balance numeric)
returns table(dispatch_id uuid, delivery_status text) language plpgsql security definer set search_path='' as $$
declare
  actor_role public.role_name := public.app_role_of(p_actor);
  s public.messaging_settings%rowtype;
  a record;
  d public.sms_dispatches%rowtype;
  rate numeric;
  request_key text := 'medical-aid:v1:' || p_actor || ':' || p_request;
  message constant text := 'Dr Mtshali''s rooms: We have sent the requested documents to your medical aid scheme. Please contact the rooms if you have any questions.';
begin
  if actor_role is null or actor_role not in ('staff','doctor') then raise exception 'forbidden' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtext('sms-budget'));
  select * into d from public.sms_dispatches where dedupe_key=request_key;
  if found then
    if d.patient_id is distinct from p_patient then raise exception 'request reused' using errcode='PT409'; end if;
    return query select d.id,d.status; return;
  end if;
  select * into strict s from public.messaging_settings where id=1;
  if not s.sms_enabled or s.medical_aid_daily_cap=0 then raise exception 'routine sending unavailable' using errcode='PT409'; end if;
  if not public.registered_sms_contact_matches(p_patient,p_e164) then raise exception 'contact unavailable' using errcode='PT409'; end if;
  select * into a from public.sms_campaign_allowance(now());
  if exists(select 1 from public.sms_dispatches where purpose='medical_aid_submission' and patient_id=p_patient
      and created_at>=a.day_start and created_at<a.day_end) then raise exception 'already requested today' using errcode='PT409'; end if;
  if (select count(*) from public.sms_dispatches where purpose='medical_aid_submission' and created_at>=a.day_start and created_at<a.day_end)>=s.medical_aid_daily_cap then
    raise exception 'routine daily limit reached' using errcode='PT429'; end if;
  rate := (s.credit_rates->>p_country)::numeric;
  if p_balance is null or rate + (select coalesce(sum(estimated_credits),0) from public.sms_dispatches where status in ('queued','claimed')) > p_balance
     or rate is null or rate<=0 or rate+a.day_committed+a.day_reserve>a.daily_limit or rate+a.month_committed+a.month_reserve>a.monthly_limit then
    raise exception 'sending limit reached' using errcode='PT429'; end if;
  insert into public.sms_dispatches(purpose,dedupe_key,recipient_e164,country,body,segments,estimated_credits,status,patient_id,send_before)
    values('medical_aid_submission',request_key,p_e164,p_country,message,1,rate,'queued',p_patient,a.day_end) returning * into d;
  perform public.enqueue_record_mutation_audit(p_actor,actor_role,'medical_aid_notice_queued','sms_dispatch',d.id,p_patient,
    jsonb_build_object('dispatch_id',d.id,'template','medical_aid_v1','submission_confirmed',true));
  return query select d.id,d.status;
end $$;
revoke all on function public.queue_medical_aid_notice(uuid,uuid,text,text,uuid,numeric) from public,anon,authenticated;
grant execute on function public.queue_medical_aid_notice(uuid,uuid,text,text,uuid,numeric) to service_role;

-- Suppress stale authority/consent before the worker hands the snapshot to the provider.
create function public.check_registered_sms_claim() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.purpose='medical_aid_submission' or exists(select 1 from public.sms_campaigns c
      where c.id=new.campaign_id and c.audience='registered_patients') then
    if not public.registered_sms_contact_matches(new.patient_id,new.recipient_e164)
        or (new.purpose='medical_aid_submission' and (select medical_aid_daily_cap=0 from public.messaging_settings where id=1)) then
      new.status := 'suppressed'; new.final_at := now(); new.last_error := 'contact_or_authority_changed';
      new.claim_token := null; new.claimed_at := null; new.claim_expires_at := null; new.attempts := old.attempts;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.check_registered_sms_claim() from public,anon,authenticated;
create trigger registered_sms_before_claim before update of status on public.sms_dispatches
 for each row when (new.status='claimed' and old.status='queued') execute function public.check_registered_sms_claim();

-- Clinical reads remain RLS-bound. Doctor projections independently verify MFA.
revoke select on public.messaging_settings,public.sms_campaigns,public.sms_dispatches,public.sms_broadcasts from authenticated;
grant select(id,sms_enabled,birthday_enabled,birthday_minor_policy)
  on public.messaging_settings to authenticated;
grant select(id,reference,audience,message_template,status,recipient_count,segment_total,created_at)
  on public.sms_campaigns to authenticated;
grant select(id,purpose,campaign_id,status,updated_at,send_before)
  on public.sms_dispatches to authenticated;
grant select(id,audience,accepted_count,recipient_count,sent_at) on public.sms_broadcasts to authenticated;
revoke execute on function public.sms_spend_status(),public.sms_campaign_allowance(timestamptz) from authenticated;


-- These owner-read views deliberately project only permitted columns. Their
-- predicates check the requesting user before returning any practice data.
create view public.clinical_sms_availability with (security_barrier=true) as
 select sms_enabled, medical_aid_daily_cap>0 as medical_aid_available
 from public.messaging_settings where id=1 and (select public.current_app_role()) in ('doctor','staff');
create view public.clinical_sms_history with (security_barrier=true) as
 select id,purpose,status,right(recipient_e164,3) as phone_ending,updated_at
 from public.sms_dispatches where (select public.current_app_role()) in ('doctor','staff');
create view public.doctor_sms_settings with (security_barrier=true) as
 select sms_enabled,daily_credit_limit,monthly_credit_limit,max_campaign_credits,low_credit_threshold,
   reminders_enabled,reminder_offsets_minutes,confirmations_enabled,birthday_enabled,birthday_send_time,
   birthday_template,medical_aid_daily_cap
 from public.messaging_settings where id=1 and (select public.current_app_role())='doctor'
   and (select auth.jwt()->>'aal')='aal2';
create view public.doctor_sms_campaigns with (security_barrier=true) as
 select id,reference,audience,message_template,status,recipient_count,segment_total,created_at,snapshot_sha256,estimated_credits
 from public.sms_campaigns where (select public.current_app_role())='doctor' and (select auth.jwt()->>'aal')='aal2';
revoke all on public.clinical_sms_availability,public.clinical_sms_history,public.doctor_sms_settings,public.doctor_sms_campaigns
 from public,anon,authenticated;
grant select on public.clinical_sms_availability,public.clinical_sms_history,public.doctor_sms_settings,public.doctor_sms_campaigns to authenticated;

create function public.doctor_sms_spend() returns table(spent_today numeric,spent_month numeric,daily_limit numeric,monthly_limit numeric)
language plpgsql stable security definer set search_path='' as $$
begin
 if public.current_app_role() is distinct from 'doctor' or (auth.jwt()->>'aal') is distinct from 'aal2' then
   raise exception 'doctor verification required' using errcode='42501';
 end if;
 return query select * from public.sms_spend_status();
end $$;
revoke all on function public.doctor_sms_spend() from public,anon,service_role;
grant execute on function public.doctor_sms_spend() to authenticated;
