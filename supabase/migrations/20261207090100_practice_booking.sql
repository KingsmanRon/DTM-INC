-- 20261207090100_practice_booking.sql — in-person appointment booking.
--
-- Patients book an in-person appointment at the practice rooms from the public
-- /book pages (docs/booking/README.md): pick the rooms, pick an appointment
-- type, pick a free time, leave a name and cellphone number, get a confirmation
-- by SMS (Zoom Connect) and, if they gave one, by email (Resend). Reception
-- sees the day list at /appointments, cancels, and blocks days the doctor is
-- in theatre or away. Doctor and staff can send bulk SMS from /messages.
--
-- One doctor: two appointments may never overlap, whatever the rooms. The
-- exclusion constraint on appointments enforces that in the database, so two
-- patients racing for the same time cannot both get it.
--
-- Writes happen only through the functions below:
--   booking_busy_intervals / book_appointment / read_appointment_by_token /
--   cancel_appointment_by_token / set_appointment_confirmation_status
--                                                   service_role (public pages)
--   cancel_appointment / add_practice_closure / remove_practice_closure /
--   record_sms_broadcast                            doctor + staff
-- No API role may insert, update or delete these rows directly.
--
-- Depends on 20261207090000 (audit action values), which must be applied first.

begin;

do $$ begin
  if not exists (select 1 from pg_type where typname = 'appointment_status') then
    create type public.appointment_status as enum ('booked', 'cancelled');
  end if;
end $$;

-- ── Where and what ──────────────────────────────────────────────────────────

create table if not exists public.booking_locations (
  id            uuid primary key default gen_random_uuid(),
  slug          text not null unique
                check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 60),
  name          text not null check (char_length(name) between 2 and 120),
  address       text not null check (char_length(address) between 2 and 300),
  phone         text check (phone is null or char_length(phone) <= 40),
  active        boolean not null default true,
  display_order int not null default 100,
  created_at    timestamptz not null default now()
);

comment on table public.booking_locations is
  'Rooms where patients can book an in-person appointment. Deactivate instead of deleting.';

-- The Fountain rooms start inactive: their consulting hours are not known yet.
-- Add rows to practice_hours, then set active = true (docs/booking/README.md).
insert into public.booking_locations (slug, name, address, phone, active, display_order) values
  ('sebokeng', 'Rooms at Nkanyezi Private Hospital',
   'Clinix Naledi-Nkanyezi Private Hospital, 1 Moshoeshoe Street, Sebokeng 1982', '016 420 3160', true, 10),
  ('fountain', 'Rooms at The Fountain Private Hospital',
   'The Fountain Private Hospital, R500 Annan Road, between Carletonville and Fochville', '018 788 1285', false, 20)
on conflict (slug) do nothing;

create table if not exists public.appointment_types (
  id               uuid primary key default gen_random_uuid(),
  slug             text not null unique
                   check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 60),
  name             text not null check (char_length(name) between 2 and 120),
  description      text not null default '' check (char_length(description) <= 1000),
  duration_minutes int  not null check (duration_minutes between 5 and 240),
  active           boolean not null default true,
  display_order    int not null default 100,
  created_at       timestamptz not null default now()
);

comment on table public.appointment_types is
  'What a patient can book (new consultation, follow-up, ...). Every type is in person.';

insert into public.appointment_types (slug, name, description, duration_minutes, display_order) values
  ('new-consultation', 'New patient consultation',
   'First visit. Bring your ID, medical aid card, and any referral letter, scans or test results.', 30, 10),
  ('follow-up', 'Follow-up consultation',
   'Return visit for an existing patient.', 15, 20),
  ('post-op-review', 'Post-operative review',
   'Wound check and review after your operation.', 15, 30),
  ('pre-op-assessment', 'Pre-operative assessment',
   'Assessment and paperwork before a planned operation.', 30, 40)
on conflict (slug) do nothing;

-- ── When ────────────────────────────────────────────────────────────────────

-- Consulting windows per rooms and weekday (ISO: 1 = Monday ... 7 = Sunday),
-- in practice-local time (Africa/Johannesburg). Several windows a day are
-- allowed, e.g. a morning and an afternoon session around lunch.
create table if not exists public.practice_hours (
  id          uuid primary key default gen_random_uuid(),
  location_id uuid not null references public.booking_locations(id) on delete cascade,
  iso_weekday smallint not null check (iso_weekday between 1 and 7),
  opens_at    time not null,
  closes_at   time not null,
  constraint practice_hours_order check (closes_at > opens_at),
  unique (location_id, iso_weekday, opens_at)
);

-- Starting hours for the Sebokeng rooms: weekdays 08:00-13:00 and 14:00-16:00.
-- Adjust to the doctor's real consulting sessions before going live.
insert into public.practice_hours (location_id, iso_weekday, opens_at, closes_at)
select l.id, d.wd, w.opens_at, w.closes_at
  from public.booking_locations l
 cross join generate_series(1, 5) as d(wd)
 cross join (values (time '08:00', time '13:00'), (time '14:00', time '16:00')) as w(opens_at, closes_at)
 where l.slug = 'sebokeng'
on conflict (location_id, iso_weekday, opens_at) do nothing;

-- Days nobody can book: theatre days, leave, public holidays. location_id null
-- closes every rooms.
create table if not exists public.practice_closures (
  id          uuid primary key default gen_random_uuid(),
  starts_on   date not null,
  ends_on     date not null,
  location_id uuid references public.booking_locations(id) on delete cascade,
  reason      text not null check (char_length(reason) between 2 and 200),
  created_by  uuid references public.app_users(id),
  created_at  timestamptz not null default now(),
  constraint practice_closures_order check (ends_on >= starts_on)
);

create index if not exists practice_closures_dates_idx on public.practice_closures (ends_on, starts_on);

-- ── Appointments ────────────────────────────────────────────────────────────

create sequence if not exists public.appointment_reference_seq;

create table if not exists public.appointments (
  id                        uuid primary key default gen_random_uuid(),
  -- Reference reception and the patient can quote ("AP-000042"). Not a secret:
  -- the manage link uses a separate random token.
  reference                 text not null unique
                            default ('AP-' || lpad(nextval('public.appointment_reference_seq')::text, 6, '0')),
  location_id               uuid not null references public.booking_locations(id) on delete restrict,
  appointment_type_id       uuid not null references public.appointment_types(id) on delete restrict,
  starts_at                 timestamptz not null,
  ends_at                   timestamptz not null,
  status                    public.appointment_status not null default 'booked',
  -- The minimum needed to confirm and remind: no ID number, no clinical detail.
  patient_name              text not null check (char_length(patient_name) between 2 and 120),
  patient_phone             text not null check (patient_phone ~ '^\+27[6-8][0-9]{8}$'),
  patient_email             text check (patient_email is null
                              or (char_length(patient_email) <= 254 and patient_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  is_existing_patient       boolean not null,
  -- Exactly one active file with the same cellphone number, if any. A hint for
  -- reception, never an automatic link.
  suggested_patient_id      uuid references public.patients(id) on delete set null,
  -- sha256 of the patient's manage-link token; the token itself is never stored.
  manage_token_sha256       text not null unique check (manage_token_sha256 ~ '^[0-9a-f]{64}$'),
  contact_consent_at        timestamptz not null,
  confirmation_sms_status   text check (confirmation_sms_status in ('sent', 'failed', 'not_configured')),
  confirmation_email_status text check (confirmation_email_status in ('sent', 'failed', 'not_configured', 'no_email')),
  created_at                timestamptz not null default now(),
  cancelled_at              timestamptz,
  cancelled_via             text check (cancelled_via in ('patient', 'practice')),
  cancelled_by              uuid references public.app_users(id),
  cancel_reason             text check (cancel_reason is null or char_length(cancel_reason) <= 300),
  constraint appointments_time_order check (ends_at > starts_at),
  constraint appointments_cancel_shape check (
       (status = 'booked'    and cancelled_at is null and cancelled_via is null and cancelled_by is null)
    or (status = 'cancelled' and cancelled_at is not null and cancelled_via is not null)
  ),
  -- One doctor: booked appointments never overlap, across all rooms.
  constraint appointments_no_overlap
    exclude using gist (tstzrange(starts_at, ends_at, '[)') with &&) where (status = 'booked')
);

create index if not exists appointments_starts_idx on public.appointments (starts_at);
create index if not exists appointments_phone_idx  on public.appointments (patient_phone, starts_at);

comment on table public.appointments is
  'In-person appointments booked from the public /book pages. Written only by the booking functions.';

-- ── Bulk SMS log ────────────────────────────────────────────────────────────
-- One row per bulk send: who, which audience, the message template and the
-- counts. Recipient numbers are not kept here (they live on the source rows).
create table if not exists public.sms_broadcasts (
  id               uuid primary key default gen_random_uuid(),
  audience         text not null check (audience in ('appointments_on_date', 'active_patients', 'custom_numbers')),
  audience_date    date,
  message_template text not null check (char_length(message_template) between 1 and 918),
  recipient_count  int not null check (recipient_count >= 0),
  accepted_count   int not null check (accepted_count >= 0),
  failed_count     int not null check (failed_count >= 0),
  provider         text not null default 'zoomconnect',
  sent_by          uuid not null references public.app_users(id),
  sent_at          timestamptz not null default now(),
  constraint sms_broadcasts_date check ((audience = 'appointments_on_date') = (audience_date is not null))
);

-- ── RLS and grants ──────────────────────────────────────────────────────────
-- Rooms, types and hours are practice metadata (like hospitals): any signed-in
-- user may read them. Appointments, closures and the SMS log are for doctor and
-- staff, the same audience as patient demographics. Nobody writes directly.
alter table public.booking_locations enable row level security;
alter table public.appointment_types enable row level security;
alter table public.practice_hours    enable row level security;
alter table public.practice_closures enable row level security;
alter table public.appointments      enable row level security;
alter table public.sms_broadcasts    enable row level security;

drop policy if exists booking_locations_read on public.booking_locations;
create policy booking_locations_read on public.booking_locations for select to authenticated using (true);
drop policy if exists appointment_types_read on public.appointment_types;
create policy appointment_types_read on public.appointment_types for select to authenticated using (true);
drop policy if exists practice_hours_read on public.practice_hours;
create policy practice_hours_read on public.practice_hours for select to authenticated using (true);

drop policy if exists practice_closures_clinical_read on public.practice_closures;
create policy practice_closures_clinical_read on public.practice_closures
  for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));
drop policy if exists appointments_clinical_read on public.appointments;
create policy appointments_clinical_read on public.appointments
  for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));
drop policy if exists sms_broadcasts_clinical_read on public.sms_broadcasts;
create policy sms_broadcasts_clinical_read on public.sms_broadcasts
  for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));

revoke all on public.booking_locations, public.appointment_types, public.practice_hours,
              public.practice_closures, public.appointments, public.sms_broadcasts
  from public, anon, authenticated, service_role;
-- The public pages read rooms, types, hours and closure dates with the service
-- role to work out free times. They never read appointments directly.
grant select on public.booking_locations, public.appointment_types, public.practice_hours,
                public.practice_closures
  to authenticated, service_role;
grant select on public.appointments, public.sms_broadcasts to authenticated;
revoke all on sequence public.appointment_reference_seq from public, anon, authenticated, service_role;

-- ── Public booking (service_role only) ──────────────────────────────────────

-- Busy time between two instants: start and end only, no patient data.
create or replace function public.booking_busy_intervals(
  p_from timestamptz,
  p_to   timestamptz
)
returns table (
  starts_at timestamptz,
  ends_at   timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '120 days' then
    raise exception 'a window of up to 120 days is required' using errcode = '22023';
  end if;
  return query
    select a.starts_at, a.ends_at
      from public.appointments a
     where a.status = 'booked'
       and a.starts_at < p_to
       and a.ends_at > p_from
     order by a.starts_at;
end;
$$;

-- Book one appointment. Re-checks everything the public page showed: the rooms
-- and type are active, the time is in the future, inside one consulting window
-- and on its slot grid, not on a closed day, and the cellphone number has fewer
-- than two upcoming bookings. The exclusion constraint settles races.
create or replace function public.book_appointment(
  p_location_slug       text,
  p_type_slug           text,
  p_starts_at           timestamptz,
  p_patient_name        text,
  p_patient_phone       text,
  p_patient_email       text,
  p_is_existing_patient boolean,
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
  v_location    public.booking_locations%rowtype;
  v_type        public.appointment_types%rowtype;
  v_row         public.appointments%rowtype;
  v_ends        timestamptz;
  v_local_start timestamp;
  v_local_end   timestamp;
  v_day         date;
  v_upcoming    int;
  v_matches     uuid[];
  v_digits      text;
begin
  if p_starts_at is null or p_patient_phone is null or p_is_existing_patient is null
     or p_manage_token_sha256 is null or p_patient_name is null then
    raise exception 'missing booking details' using errcode = '22023';
  end if;

  select * into v_location from public.booking_locations l where l.slug = p_location_slug and l.active;
  if not found then
    raise exception 'rooms not available for booking' using errcode = 'PT404';
  end if;
  select * into v_type from public.appointment_types t where t.slug = p_type_slug and t.active;
  if not found then
    raise exception 'appointment type not available' using errcode = 'PT404';
  end if;

  if p_starts_at <= now() or p_starts_at > now() + interval '120 days' then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  v_ends        := p_starts_at + make_interval(mins => v_type.duration_minutes);
  v_local_start := p_starts_at at time zone 'Africa/Johannesburg';
  v_local_end   := v_ends at time zone 'Africa/Johannesburg';
  v_day         := v_local_start::date;

  if v_local_end::date <> v_day or not exists (
    select 1
      from public.practice_hours h
     where h.location_id = v_location.id
       and h.iso_weekday = extract(isodow from v_local_start)::int
       and v_local_start::time >= h.opens_at
       and v_local_end::time <= h.closes_at
       and (extract(epoch from (v_local_start::time - h.opens_at))::bigint
            % (v_type.duration_minutes * 60)) = 0
  ) then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  if exists (
    select 1 from public.practice_closures c
     where v_day between c.starts_on and c.ends_on
       and (c.location_id is null or c.location_id = v_location.id)
  ) then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end if;

  -- Serialise bookings per cellphone number so the limit below holds.
  perform pg_advisory_xact_lock(hashtext('booking-phone:' || p_patient_phone));
  select count(*) into v_upcoming
    from public.appointments a
   where a.patient_phone = p_patient_phone
     and a.status = 'booked'
     and a.starts_at > now();
  if v_upcoming >= 2 then
    raise exception 'too_many_upcoming_bookings' using errcode = 'PT429';
  end if;

  -- One exact, active file with this cellphone number, or none.
  v_digits := substr(p_patient_phone, 2);                 -- 27821234567
  select array_agg(p.id) into v_matches
    from public.patients p
   where p.status = 'active'
     and regexp_replace(p.phone, '[^0-9]', '', 'g') in (v_digits, '0' || substr(v_digits, 3));

  begin
    insert into public.appointments (
      location_id, appointment_type_id, starts_at, ends_at,
      patient_name, patient_phone, patient_email, is_existing_patient,
      suggested_patient_id, manage_token_sha256, contact_consent_at
    ) values (
      v_location.id, v_type.id, p_starts_at, v_ends,
      btrim(p_patient_name), p_patient_phone, nullif(lower(btrim(coalesce(p_patient_email, ''))), ''),
      p_is_existing_patient,
      case when cardinality(v_matches) = 1 then v_matches[1] end,
      p_manage_token_sha256, now()
    )
    returning * into v_row;
  exception when exclusion_violation then
    raise exception 'slot_unavailable' using errcode = 'PT409';
  end;

  return query select v_row.id, v_row.reference, v_row.starts_at, v_row.ends_at,
    v_type.name, v_location.name, v_location.address, v_location.phone;
end;
$$;

-- What the patient's manage link may show: their first name, never the rest.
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
   limit 1;
$$;

-- The patient cancels from their manage link, any time before the start.
create or replace function public.cancel_appointment_by_token(p_token_sha256 text)
returns table (
  id        uuid,
  reference text,
  starts_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_row public.appointments%rowtype;
begin
  select * into v_row from public.appointments a where a.manage_token_sha256 = p_token_sha256 for update;
  if not found then
    raise exception 'appointment not found' using errcode = 'PT404';
  end if;
  if v_row.status <> 'booked' or v_row.starts_at <= now() then
    raise exception 'appointment can no longer be cancelled' using errcode = 'PT409';
  end if;

  update public.appointments a
     set status = 'cancelled', cancelled_at = now(), cancelled_via = 'patient'
   where a.id = v_row.id;

  return query select v_row.id, v_row.reference, v_row.starts_at;
end;
$$;

-- Record how the confirmation went, once the app has tried SMS and email.
create or replace function public.set_appointment_confirmation_status(
  p_appointment_id uuid,
  p_sms_status     text,
  p_email_status   text
)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.appointments a
     set confirmation_sms_status = p_sms_status,
         confirmation_email_status = p_email_status
   where a.id = p_appointment_id;
$$;

revoke all on function public.booking_busy_intervals(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.booking_busy_intervals(timestamptz, timestamptz) to service_role;
revoke all on function public.book_appointment(text, text, timestamptz, text, text, text, boolean, text)
  from public, anon, authenticated;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, boolean, text)
  to service_role;
revoke all on function public.read_appointment_by_token(text) from public, anon, authenticated;
grant execute on function public.read_appointment_by_token(text) to service_role;
revoke all on function public.cancel_appointment_by_token(text) from public, anon, authenticated;
grant execute on function public.cancel_appointment_by_token(text) to service_role;
revoke all on function public.set_appointment_confirmation_status(uuid, text, text) from public, anon, authenticated;
grant execute on function public.set_appointment_confirmation_status(uuid, text, text) to service_role;

-- ── Reception actions (doctor + staff, under their own session) ─────────────

create or replace function public.cancel_appointment(
  p_appointment_id uuid,
  p_reason         text
)
returns table (
  id        uuid,
  reference text,
  starts_at timestamptz
)
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
#variable_conflict use_column
declare
  v_actor  uuid := auth.uid();
  v_role   public.role_name;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_row    public.appointments%rowtype;
begin
  if v_actor is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  v_role := (select public.current_app_role());
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'cancelling appointments is restricted to staff and doctor' using errcode = '42501';
  end if;
  if v_reason is not null and char_length(v_reason) > 300 then
    raise exception 'the reason is limited to 300 characters' using errcode = '22023';
  end if;

  select * into v_row from public.appointments a where a.id = p_appointment_id for update;
  if not found then
    raise exception 'appointment not found' using errcode = 'PT404';
  end if;
  if v_row.status <> 'booked' then
    raise exception 'appointment is already cancelled' using errcode = 'PT409';
  end if;

  update public.appointments a
     set status = 'cancelled', cancelled_at = now(), cancelled_via = 'practice',
         cancelled_by = v_actor, cancel_reason = v_reason
   where a.id = v_row.id;

  return query select v_row.id, v_row.reference, v_row.starts_at;
end;
$$;

create or replace function public.add_practice_closure(
  p_starts_on   date,
  p_ends_on     date,
  p_location_id uuid,
  p_reason      text
)
returns uuid
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_role  public.role_name;
  v_id    uuid;
begin
  if v_actor is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  v_role := (select public.current_app_role());
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'blocking days is restricted to staff and doctor' using errcode = '42501';
  end if;
  if p_starts_on is null or p_ends_on is null or p_ends_on < p_starts_on
     or p_ends_on - p_starts_on > 366 then
    raise exception 'choose a start and end date, at most a year apart' using errcode = '22023';
  end if;
  if p_location_id is not null and not exists (select 1 from public.booking_locations l where l.id = p_location_id) then
    raise exception 'rooms not found' using errcode = 'PT404';
  end if;

  insert into public.practice_closures (starts_on, ends_on, location_id, reason, created_by)
  values (p_starts_on, p_ends_on, p_location_id, btrim(coalesce(p_reason, '')), v_actor)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.remove_practice_closure(p_closure_id uuid)
returns void
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_role public.role_name;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  v_role := (select public.current_app_role());
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'reopening days is restricted to staff and doctor' using errcode = '42501';
  end if;
  delete from public.practice_closures c where c.id = p_closure_id;
  if not found then
    raise exception 'closure not found' using errcode = 'PT404';
  end if;
end;
$$;

create or replace function public.record_sms_broadcast(
  p_audience         text,
  p_audience_date    date,
  p_message_template text,
  p_recipient_count  int,
  p_accepted_count   int,
  p_failed_count     int
)
returns uuid
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_role  public.role_name;
  v_id    uuid;
begin
  if v_actor is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  v_role := (select public.current_app_role());
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'bulk SMS is restricted to staff and doctor' using errcode = '42501';
  end if;

  insert into public.sms_broadcasts (
    audience, audience_date, message_template, recipient_count, accepted_count, failed_count, sent_by
  ) values (
    p_audience, p_audience_date, p_message_template, p_recipient_count, p_accepted_count, p_failed_count, v_actor
  )
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.cancel_appointment(uuid, text) from public, anon, service_role;
grant execute on function public.cancel_appointment(uuid, text) to authenticated;
revoke all on function public.add_practice_closure(date, date, uuid, text) from public, anon, service_role;
grant execute on function public.add_practice_closure(date, date, uuid, text) to authenticated;
revoke all on function public.remove_practice_closure(uuid) from public, anon, service_role;
grant execute on function public.remove_practice_closure(uuid) to authenticated;
revoke all on function public.record_sms_broadcast(text, date, text, int, int, int) from public, anon, service_role;
grant execute on function public.record_sms_broadcast(text, date, text, int, int, int) to authenticated;

commit;
