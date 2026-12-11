-- Campaign audience: active patients whose DTM file was created in a date window.
-- patients.created_at is when the file was created in DTM. Files imported in
-- bulk carry their import time, not the date the patient first registered.
-- Safe to run more than once.
begin;

alter table public.sms_campaigns drop constraint if exists sms_campaigns_audience_check,
  add constraint sms_campaigns_audience_check check (audience in
    ('active_patients','appointments_on_date','appointments_in_closure','selected_numbers',
     'registered_patients','registered_between'));

-- Same eligibility and preference as announcement_recipients, limited to files
-- created in [p_from, p_to). Paged by id so nothing is skipped or repeated.
create or replace function public.registration_window_recipients(p_from timestamptz, p_to timestamptz, p_after uuid, p_limit int)
returns table (patient_id uuid, first_names text, phone text, is_minor boolean, sms_announcements boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.first_names, p.phone, p.is_minor, coalesce(c.sms_announcements, true)
    from public.patients p
    left join public.patient_communication_preferences c on c.patient_id = p.id
   where p.status = 'active' and p.archived_at is null
     and p_from < p_to
     and p.created_at >= p_from and p.created_at < p_to
     and (p_after is null or p.id > p_after)
   order by p.id
   limit greatest(1, least(p_limit, 1000));
$$;
revoke all on function public.registration_window_recipients(timestamptz, timestamptz, uuid, int) from public, anon, authenticated;
grant execute on function public.registration_window_recipients(timestamptz, timestamptz, uuid, int) to service_role;

-- The approver sees which window a campaign targets. Parameters hold dates and
-- closure ids only, never numbers or names.
create or replace view public.doctor_sms_campaigns with (security_barrier=true) as
 select id,reference,audience,message_template,status,recipient_count,segment_total,created_at,snapshot_sha256,estimated_credits,
   audience_params
 from public.sms_campaigns where (select public.current_app_role())='doctor' and (select auth.jwt()->>'aal')='aal2';
grant select(audience_params) on public.sms_campaigns to authenticated;

commit;
