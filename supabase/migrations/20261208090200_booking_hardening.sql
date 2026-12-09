-- 20261208090200_booking_hardening.sql — booking hardening (docs/hardening/).
--
--   * Cellphone numbers: any E.164 number, not only South African mobiles.
--     Which countries may actually receive SMS is decided by
--     messaging_settings.credit_rates (20261208090100).
--   * Reception books for a patient (staff_book_appointment) and links a public
--     booking to the patient's file (link_appointment_patient).
--   * Reschedule, by the practice or from the patient's manage link, with the
--     same slot checks as a new booking; the exclusion constraint still
--     settles races.
--   * Queued reminders and confirmations go stale in the same transaction as a
--     cancellation or a move, so no stale SMS can be claimed afterwards.
--   * due_appointment_reminders: what the communications tick should queue.
--   * Manage links stop working seven days after the appointment.
--
-- Depends on 20261208090000 (audit action values) and 20261208090100.

begin;

-- ── Columns ─────────────────────────────────────────────────────────────────
alter table public.appointments drop constraint if exists appointments_patient_phone_check;
alter table public.appointments add constraint appointments_patient_phone_check
  check (patient_phone ~ '^\+[1-9][0-9]{7,14}$');

alter table public.appointments drop constraint if exists appointments_confirmation_sms_status_check;
alter table public.appointments add constraint appointments_confirmation_sms_status_check
  check (confirmation_sms_status in ('sent', 'failed', 'not_configured', 'queued', 'capped', 'unsupported'));

alter table public.appointments
  add column if not exists patient_id      uuid references public.patients(id) on delete restrict,
  add column if not exists booked_via      text not null default 'public'
                                           check (booked_via in ('public', 'reception')),
  add column if not exists booked_by       uuid references public.app_users(id),
  add column if not exists reschedule_count int not null default 0 check (reschedule_count >= 0),
  add column if not exists rescheduled_at  timestamptz,
  add column if not exists rescheduled_by  uuid references public.app_users(id);

alter table public.appointments drop constraint if exists appointments_booked_via_shape;
alter table public.appointments add constraint appointments_booked_via_shape
  check ((booked_via = 'reception') = (booked_by is not null));

create index if not exists appointments_patient_idx on public.appointments (patient_id, starts_at)
  where patient_id is not null;

comment on column public.appointments.patient_id is
  'The patient file this appointment belongs to, confirmed by reception. suggested_patient_id stays a hint.';

-- ── Slot validation (internal) ──────────────────────────────────────────────
-- The one place that decides whether a time can be booked at a rooms for a
-- type: future, within the horizon, inside one consulting window, on the slot
-- grid, and not on a closed day. Returns the end time. Overlap is left to the
-- exclusion constraint. Not executable by any API role.
create or replace function public.assert_bookable_slot(
  p_location_id uuid,
  p_type_id     uuid,
  p_starts_at   timestamptz,
  p_horizon     interval
)
returns timestamptz
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_duration    int;
  v_ends        timestamptz;
  v_local_start timestamp;
  v_local_end   timestamp;
  v_day         date;
begin
  select t.duration_minutes into v_duration from public.appointment_types t where t.id = p_type_id and t.active;
  if v_duration is null
     or not exists (select 1 from public.booking_locations l where l.id = p_location_id and l.active) then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;
  if p_starts_at is null or p_starts_at <= now() or p_starts_at > now() + p_horizon then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  v_ends        := p_starts_at + make_interval(mins => v_duration);
  v_local_start := p_starts_at at time zone 'Africa/Johannesburg';
  v_local_end   := v_ends at time zone 'Africa/Johannesburg';
  v_day         := v_local_start::date;

  if v_local_end::date <> v_day or not exists (
    select 1
      from public.practice_hours h
     where h.location_id = p_location_id
       and h.iso_weekday = extract(isodow from v_local_start)::int
       and v_local_start::time >= h.opens_at
       and v_local_end::time <= h.closes_at
       and (extract(epoch from (v_local_start::time - h.opens_at))::bigint % (v_duration * 60)) = 0
  ) then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  if exists (
    select 1 from public.practice_closures c
     where v_day between c.starts_on and c.ends_on
       and (c.location_id is null or c.location_id = p_location_id)
  ) then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  return v_ends;
end;
$$;
revoke all on function public.assert_bookable_slot(uuid, uuid, timestamptz, interval)
  from public, anon, authenticated, service_role;

-- ── Stale reminders ─────────────────────────────────────────────────────────
-- Cancelling or moving an appointment settles every queued reminder and
-- confirmation for it in the same transaction. Messages already claimed by a
-- worker are past the point of no return; claim_sms_dispatches also re-checks.
create or replace function public.appointments_settle_queued_sms()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status is distinct from old.status or new.starts_at is distinct from old.starts_at then
    update public.sms_dispatches d
       set status = 'stale', final_at = now(), updated_at = now()
     where d.appointment_id = new.id
       and d.status in ('queued', 'draft')
       and d.purpose in ('appointment_reminder', 'booking_confirmation', 'appointment_rescheduled');
  end if;
  return new;
end;
$$;
revoke all on function public.appointments_settle_queued_sms() from public, anon, authenticated, service_role;

drop trigger if exists appointments_settle_queued_sms on public.appointments;
create trigger appointments_settle_queued_sms
  after update of status, starts_at on public.appointments
  for each row execute function public.appointments_settle_queued_sms();

-- ── Reception booking (doctor + staff) ──────────────────────────────────────
-- Reception books on behalf of a patient, optionally for a known file. Same
-- slot rules as the public page, a longer horizon, and no per-number cap
-- (reception decides). The patient still gets a manage link.
create or replace function public.staff_book_appointment(
  p_location_slug       text,
  p_type_slug           text,
  p_starts_at           timestamptz,
  p_patient_id          uuid,
  p_patient_name        text,
  p_patient_phone       text,
  p_patient_email       text,
  p_manage_token_sha256 text
)
returns table (
  id               uuid,
  reference        text,
  starts_at        timestamptz,
  ends_at          timestamptz,
  type_name        text,
  location_name    text,
  location_address text,
  location_phone   text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_actor    uuid := auth.uid();
  v_role     public.role_name := public.app_role_of(auth.uid());
  v_location public.booking_locations%rowtype;
  v_type     public.appointment_types%rowtype;
  v_ends     timestamptz;
  v_row      public.appointments%rowtype;
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'booking for a patient is restricted to staff and doctor' using errcode = '42501';
  end if;
  if p_patient_name is null or p_patient_phone is null or p_manage_token_sha256 is null then
    raise exception 'missing booking details' using errcode = '22023';
  end if;
  if p_patient_id is not null and not exists (
    select 1 from public.patients p where p.id = p_patient_id and p.status = 'active'
  ) then
    raise exception 'patient not found' using errcode = 'PT404';
  end if;

  select * into v_location from public.booking_locations l where l.slug = p_location_slug and l.active;
  select * into v_type from public.appointment_types t where t.slug = p_type_slug and t.active;
  if v_location.id is null or v_type.id is null then
    raise exception 'rooms or appointment type not available' using errcode = 'PT404';
  end if;
  v_ends := public.assert_bookable_slot(v_location.id, v_type.id, p_starts_at, interval '366 days');

  begin
    insert into public.appointments (
      location_id, appointment_type_id, starts_at, ends_at,
      patient_name, patient_phone, patient_email, is_existing_patient,
      patient_id, suggested_patient_id, manage_token_sha256, contact_consent_at,
      booked_via, booked_by
    ) values (
      v_location.id, v_type.id, p_starts_at, v_ends,
      btrim(p_patient_name), p_patient_phone, nullif(lower(btrim(coalesce(p_patient_email, ''))), ''),
      p_patient_id is not null,
      p_patient_id, p_patient_id, p_manage_token_sha256, now(),
      'reception', v_actor
    )
    returning * into v_row;
  exception when exclusion_violation then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end;

  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'appointment_booked',
    'appointment', v_row.id, p_patient_id,
    jsonb_build_object('reference', v_row.reference, 'via', 'reception'));

  return query select v_row.id, v_row.reference, v_row.starts_at, v_row.ends_at,
    v_type.name, v_location.name, v_location.address, v_location.phone;
end;
$$;
revoke all on function public.staff_book_appointment(text, text, timestamptz, uuid, text, text, text, text)
  from public, anon, service_role;
grant execute on function public.staff_book_appointment(text, text, timestamptz, uuid, text, text, text, text)
  to authenticated;

-- Reception confirms which file a booking belongs to (or clears it).
create or replace function public.link_appointment_patient(p_appointment_id uuid, p_patient_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role  public.role_name := public.app_role_of(auth.uid());
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'linking appointments is restricted to staff and doctor' using errcode = '42501';
  end if;
  if p_patient_id is not null and not exists (
    select 1 from public.patients p where p.id = p_patient_id and p.status = 'active'
  ) then
    raise exception 'patient not found' using errcode = 'PT404';
  end if;
  update public.appointments a set patient_id = p_patient_id where a.id = p_appointment_id;
  if not found then
    raise exception 'appointment not found' using errcode = 'PT404';
  end if;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'appointment_booked',
    'appointment', p_appointment_id, p_patient_id, jsonb_build_object('action', 'link_patient'));
end;
$$;
revoke all on function public.link_appointment_patient(uuid, uuid) from public, anon, service_role;
grant execute on function public.link_appointment_patient(uuid, uuid) to authenticated;

-- ── Reschedule ──────────────────────────────────────────────────────────────
-- Shared core: lock, check, move. The old reminders go stale via the trigger.
create or replace function public.move_appointment(
  p_appointment_id uuid,
  p_new_starts_at  timestamptz,
  p_horizon        interval,
  p_actor          uuid
)
returns table (
  id            uuid,
  reference     text,
  old_starts_at timestamptz,
  starts_at     timestamptz,
  ends_at       timestamptz,
  patient_phone text,
  patient_id    uuid,
  location_name text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_row  public.appointments%rowtype;
  v_ends timestamptz;
  v_loc  text;
begin
  select * into v_row from public.appointments a where a.id = p_appointment_id for update;
  if not found then
    raise exception 'appointment not found' using errcode = 'PT404';
  end if;
  if v_row.status <> 'booked' or v_row.starts_at <= now() then
    raise exception 'appointment can no longer be moved' using errcode = 'PT409';
  end if;
  if p_new_starts_at = v_row.starts_at then
    raise exception 'choose a different time' using errcode = '22023';
  end if;
  v_ends := public.assert_bookable_slot(v_row.location_id, v_row.appointment_type_id, p_new_starts_at, p_horizon);

  begin
    update public.appointments a
       set starts_at = p_new_starts_at, ends_at = v_ends,
           reschedule_count = a.reschedule_count + 1,
           rescheduled_at = now(), rescheduled_by = p_actor
     where a.id = v_row.id;
  exception when exclusion_violation then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end;

  select l.name into v_loc from public.booking_locations l where l.id = v_row.location_id;
  return query select v_row.id, v_row.reference, v_row.starts_at, p_new_starts_at, v_ends,
    v_row.patient_phone, v_row.patient_id, v_loc;
end;
$$;
revoke all on function public.move_appointment(uuid, timestamptz, interval, uuid)
  from public, anon, authenticated, service_role;

create or replace function public.reschedule_appointment(
  p_appointment_id uuid,
  p_new_starts_at  timestamptz,
  p_reason         text
)
returns table (
  id            uuid,
  reference     text,
  old_starts_at timestamptz,
  starts_at     timestamptz,
  ends_at       timestamptz,
  patient_phone text,
  patient_id    uuid,
  location_name text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_actor  uuid := auth.uid();
  v_role   public.role_name := public.app_role_of(auth.uid());
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  r record;
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'rescheduling is restricted to staff and doctor' using errcode = '42501';
  end if;
  if v_reason is not null and char_length(v_reason) > 300 then
    raise exception 'the reason is limited to 300 characters' using errcode = '22023';
  end if;
  select * into r from public.move_appointment(p_appointment_id, p_new_starts_at, interval '366 days', v_actor);
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'appointment_rescheduled',
    'appointment', r.id, r.patient_id,
    jsonb_build_object('reference', r.reference, 'from', r.old_starts_at, 'to', r.starts_at,
                       'via', 'practice', 'reason', v_reason));
  return query select r.id, r.reference, r.old_starts_at, r.starts_at, r.ends_at,
    r.patient_phone, r.patient_id, r.location_name;
end;
$$;
revoke all on function public.reschedule_appointment(uuid, timestamptz, text) from public, anon, service_role;
grant execute on function public.reschedule_appointment(uuid, timestamptz, text) to authenticated;

-- From the patient's manage link: at most twice per appointment, within the
-- public 120-day horizon, and not inside the last two hours.
create or replace function public.reschedule_appointment_by_token(
  p_token_sha256  text,
  p_new_starts_at timestamptz
)
returns table (
  id            uuid,
  reference     text,
  old_starts_at timestamptz,
  starts_at     timestamptz,
  ends_at       timestamptz,
  patient_phone text,
  patient_id    uuid,
  location_name text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_row public.appointments%rowtype;
  r record;
begin
  select * into v_row from public.appointments a where a.manage_token_sha256 = p_token_sha256;
  if not found then
    raise exception 'appointment not found' using errcode = 'PT404';
  end if;
  if v_row.reschedule_count >= 2 then
    raise exception 'reschedule_limit' using errcode = 'PT429';
  end if;
  if v_row.starts_at <= now() + interval '2 hours' then
    raise exception 'appointment can no longer be moved' using errcode = 'PT409';
  end if;
  select * into r from public.move_appointment(v_row.id, p_new_starts_at, interval '120 days', null);
  perform public.enqueue_record_mutation_audit(null, null, 'appointment_rescheduled',
    'appointment', r.id, r.patient_id,
    jsonb_build_object('reference', r.reference, 'from', r.old_starts_at, 'to', r.starts_at, 'via', 'patient'));
  return query select r.id, r.reference, r.old_starts_at, r.starts_at, r.ends_at,
    r.patient_phone, r.patient_id, r.location_name;
end;
$$;
revoke all on function public.reschedule_appointment_by_token(text, timestamptz) from public, anon, authenticated;
grant execute on function public.reschedule_appointment_by_token(text, timestamptz) to service_role;

-- ── Manage-link expiry ──────────────────────────────────────────────────────
-- A manage link reads nothing once the appointment is more than seven days in
-- the past. Same columns as before.
create or replace function public.read_appointment_by_token(p_token_sha256 text)
returns table (
  reference        text,
  status           public.appointment_status,
  starts_at        timestamptz,
  ends_at          timestamptz,
  first_name       text,
  type_slug        text,
  type_name        text,
  location_slug    text,
  location_name    text,
  location_address text,
  location_phone   text
)
language sql
stable
security definer
set search_path = ''
as $$
  select a.reference, a.status, a.starts_at, a.ends_at,
         split_part(a.patient_name, ' ', 1),
         t.slug, t.name, l.slug, l.name, l.address, l.phone
    from public.appointments a
    join public.appointment_types t on t.id = a.appointment_type_id
    join public.booking_locations l on l.id = a.location_id
   where a.manage_token_sha256 = p_token_sha256
     and a.starts_at > now() - interval '7 days'
   limit 1;
$$;

-- ── Reminders due ───────────────────────────────────────────────────────────
-- What the communications tick should queue now: one row per booked
-- appointment and configured offset whose send time falls in
-- [now - 6h, now + lookahead], is not before the booking (or last move) was
-- made, and that has not been queued yet. Respects the linked patient's
-- sms_appointments preference and the opt-out list.
create or replace function public.due_appointment_reminders(p_lookahead interval default interval '10 minutes')
returns table (
  appointment_id uuid,
  offset_minutes int,
  dedupe_key     text,
  send_after     timestamptz,
  starts_at      timestamptz,
  first_name     text,
  patient_phone  text,
  patient_id     uuid,
  location_name  text,
  location_phone text
)
language sql
stable
security definer
set search_path = ''
as $$
  with s as (
    select m.reminder_offsets_minutes as offsets from public.messaging_settings m
     where m.id = 1 and m.reminders_enabled
  ), c as (
    select a.*, o.off,
           a.starts_at - make_interval(mins => o.off) as send_at,
           'appt:' || a.id || ':reminder:' || o.off || ':' || extract(epoch from a.starts_at)::bigint as key
      from s
     cross join lateral unnest(s.offsets) as o(off)
      join public.appointments a
        on a.status = 'booked'
       and a.starts_at > now() + interval '30 minutes'
       and a.starts_at <= now() + make_interval(mins => o.off) + least(p_lookahead, interval '1 hour')
  )
  select c.id, c.off, c.key, greatest(c.send_at, now()), c.starts_at,
         split_part(c.patient_name, ' ', 1), c.patient_phone, c.patient_id, l.name, l.phone
    from c
    join public.booking_locations l on l.id = c.location_id
   where c.send_at >= now() - interval '6 hours'
     and c.send_at >= coalesce(c.rescheduled_at, c.created_at)
     and not exists (select 1 from public.sms_dispatches d where d.dedupe_key = c.key)
     and not exists (select 1 from public.sms_opt_outs o where o.phone_e164 = c.patient_phone)
     and coalesce((select p.sms_appointments from public.patient_communication_preferences p
                    where p.patient_id = c.patient_id), true)
   order by c.send_at
   limit 500;
$$;
revoke all on function public.due_appointment_reminders(interval) from public, anon, authenticated;
grant execute on function public.due_appointment_reminders(interval) to service_role;

commit;
