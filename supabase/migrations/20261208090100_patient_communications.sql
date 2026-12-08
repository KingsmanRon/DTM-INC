-- 20261208090100_patient_communications.sql — durable SMS outbox, spending
-- controls, communication preferences, opt-outs, patient date of birth and a
-- shared rate limiter. Design: docs/hardening/03-adr-communications-outbox.md.
--
-- Additive only. Nothing here sends a message: the application drains the
-- outbox, and sending stays off until messaging_settings.sms_enabled is set by
-- a doctor AND the Zoom Connect credentials are configured.
--
-- Depends on 20261208090000 (audit actions) and 20261207090100 (booking).

begin;

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- Role of an active user, for service-role functions that act for a session
-- the route has already authenticated (same pattern as finalize_document_upload).
create or replace function public.app_role_of(p_user uuid)
returns public.role_name
language sql
stable
security definer
set search_path = ''
as $$
  select r.name from public.app_users u join public.roles r on r.id = u.role_id
   where u.id = p_user and u.status = 'active';
$$;
revoke all on function public.app_role_of(uuid) from public, anon, authenticated;
grant execute on function public.app_role_of(uuid) to service_role;

-- ── Settings (one row) ──────────────────────────────────────────────────────
create table if not exists public.messaging_settings (
  id                          smallint primary key default 1 check (id = 1),
  -- Database kill switch, independent of the Zoom Connect credentials.
  sms_enabled                 boolean not null default false,
  -- Credits per SMS part by destination country. A country not listed here is
  -- not a supported destination (coverage and cost in one place).
  credit_rates                jsonb   not null default '{"ZA": 1}'::jsonb,
  daily_credit_limit          numeric not null default 300   check (daily_credit_limit >= 0),
  monthly_credit_limit        numeric not null default 3000  check (monthly_credit_limit >= 0),
  max_campaign_credits        numeric not null default 2500  check (max_campaign_credits >= 0),
  low_credit_threshold        numeric not null default 200   check (low_credit_threshold >= 0),
  max_campaign_recipients     int     not null default 5000  check (max_campaign_recipients between 1 and 20000),
  -- Public booking may not be used to run up SMS charges.
  public_confirmations_per_day int    not null default 150   check (public_confirmations_per_day >= 0),
  confirmations_per_number_per_day int not null default 3     check (confirmations_per_number_per_day >= 0),
  -- Birthdays (UC01)
  birthday_enabled            boolean not null default false,
  birthday_send_time          time    not null default '09:00',
  birthday_template           text    not null default 'Happy birthday {first_name}! Best wishes from Dr Mtshali and the team.'
                              check (char_length(birthday_template) between 1 and 459),
  birthday_leap_policy        text    not null default 'feb28' check (birthday_leap_policy in ('feb28', 'mar1')),
  birthday_minor_policy       text    not null default 'guardian' check (birthday_minor_policy in ('guardian', 'skip')),
  -- Reminders (UC03)
  reminders_enabled           boolean not null default false,
  reminder_offsets_minutes    int[]   not null default '{1440}'
                              check (cardinality(reminder_offsets_minutes) between 1 and 2
                                     and 60 <= all (reminder_offsets_minutes)
                                     and 10080 >= all (reminder_offsets_minutes)),
  confirmations_enabled       boolean not null default true,
  updated_at                  timestamptz not null default now(),
  updated_by                  uuid references public.app_users(id)
);
insert into public.messaging_settings (id) values (1) on conflict (id) do nothing;

-- ── Preferences and opt-outs ────────────────────────────────────────────────
-- No row means the defaults below. Birthday messages are opt-in (POPIA s.69:
-- they are relationship messages, not service messages).
create table if not exists public.patient_communication_preferences (
  patient_id        uuid primary key references public.patients(id) on delete restrict,
  sms_appointments  boolean not null default true,
  sms_announcements boolean not null default true,
  sms_birthday      boolean not null default false,
  email_appointments boolean not null default true,
  updated_at        timestamptz not null default now(),
  updated_by        uuid references public.app_users(id)
);

-- The parent or legal guardian who may receive a minor's relationship
-- messages (birthdays). The number on a minor's file may be the child's own,
-- a relative's or out of date, so it is never assumed to be the guardian's:
-- staff record a guardian only after checking who they are and that they are
-- the parent or legal guardian. No row (or a revoked one) means a minor gets
-- no birthday SMS.
create table if not exists public.patient_sms_guardians (
  patient_id          uuid primary key references public.patients(id) on delete restrict,
  full_name           text not null check (char_length(btrim(full_name)) between 2 and 120),
  phone_e164          text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  relationship        text not null check (relationship in ('parent', 'legal_guardian')),
  verification_method text not null check (verification_method in
                        ('identity_document_and_birth_certificate', 'identity_document_and_court_order')),
  verified_by         uuid not null references public.app_users(id),
  verified_at         timestamptz not null default now(),
  revoked_at          timestamptz,
  revoked_by          uuid references public.app_users(id),
  constraint patient_sms_guardians_revoked check ((revoked_at is null) = (revoked_by is null))
);

-- Numbers that asked to stop (provider FAILED_OPTOUT, a STOP reply, or
-- reception). Applies to every non-appointment message.
create table if not exists public.sms_opt_outs (
  phone_e164   text primary key check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  source       text not null check (source in ('provider_optout', 'reply_stop', 'reception')),
  opted_out_at timestamptz not null default now(),
  recorded_by  uuid references public.app_users(id)
);

-- ── Patient date of birth (UC01) ────────────────────────────────────────────
-- Canonical DOB of the patient (not the account-responsible person). Null
-- until derived from a valid SA ID number or entered and verified by staff.
alter table public.patients add column if not exists date_of_birth date;
alter table public.patients add column if not exists date_of_birth_source text;
alter table public.patients add column if not exists date_of_birth_set_at timestamptz;
alter table public.patients add column if not exists date_of_birth_set_by uuid references public.app_users(id);
alter table public.patients drop constraint if exists patients_date_of_birth_shape;
alter table public.patients add constraint patients_date_of_birth_shape check (
  (date_of_birth is null and date_of_birth_source is null)
  or (date_of_birth is not null and date_of_birth_source in ('sa_id', 'verified')
      and date_of_birth between date '1900-01-01' and current_date)
);
create index if not exists patients_birthday_idx
  on public.patients (extract(month from date_of_birth), extract(day from date_of_birth))
  where date_of_birth is not null;

-- Derive a birth date from a South African ID number (YYMMDD SSSS C A Z).
-- Returns the date only when it is unambiguous; otherwise an outcome code.
create or replace function public.sa_id_birth_date(p_id text, p_is_minor boolean, p_today date)
returns table (birth_date date, outcome text)
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := regexp_replace(coalesce(p_id, ''), '\s', '', 'g');
  v_sum int := 0;
  v_digit int;
  i int;
  yy int; mm int; dd int;
  c19 date; c20 date;
  age19 int; age20 int;
begin
  if v !~ '^[0-9]{13}$' then
    return query select null::date, 'not_sa_id'; return;
  end if;
  -- Luhn check over all 13 digits.
  for i in reverse 13..1 loop
    v_digit := substr(v, i, 1)::int;
    if (13 - i) % 2 = 1 then
      v_digit := v_digit * 2;
      if v_digit > 9 then v_digit := v_digit - 9; end if;
    end if;
    v_sum := v_sum + v_digit;
  end loop;
  if v_sum % 10 <> 0 then
    return query select null::date, 'checksum_invalid'; return;
  end if;

  yy := substr(v, 1, 2)::int; mm := substr(v, 3, 2)::int; dd := substr(v, 5, 2)::int;
  begin c19 := make_date(1900 + yy, mm, dd); exception when others then c19 := null; end;
  begin c20 := make_date(2000 + yy, mm, dd); exception when others then c20 := null; end;
  if c19 is null and c20 is null then
    return query select null::date, 'date_invalid'; return;
  end if;
  if c20 is not null and c20 > p_today then c20 := null; end if;
  age19 := case when c19 is not null then extract(year from age(p_today, c19))::int end;
  age20 := case when c20 is not null then extract(year from age(p_today, c20))::int end;

  if c20 is null then
    if coalesce(p_is_minor, false) then
      return query select null::date, 'conflicts_with_minor_flag'; return;
    end if;
    return query select c19, 'derived'; return;
  end if;
  -- Both centuries are possible dates.
  if coalesce(p_is_minor, false) then
    if age20 < 18 then return query select c20, 'derived'; return; end if;
    return query select null::date, 'conflicts_with_minor_flag'; return;
  end if;
  if age20 >= 18 and (c19 is null or age19 > 105) then
    return query select c20, 'derived'; return;
  end if;
  -- An adult file whose ID reads as a child born this century, or a
  -- centenarian: ask reception rather than guess.
  return query select null::date, 'ambiguous_century';
end;
$$;
grant execute on function public.sa_id_birth_date(text, boolean, date) to service_role;
revoke all on function public.sa_id_birth_date(text, boolean, date) from public, anon, authenticated;

-- Reviewed, two-phase backfill. p_apply = false is a dry run that only counts.
-- Never overwrites a DOB already set. Where the account-responsible person is
-- recorded as the patient themself, their DOB must agree; otherwise skipped.
create or replace function public.backfill_patient_dates_of_birth(p_apply boolean default false)
returns table (outcome text, patients bigint)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'Africa/Johannesburg')::date;
begin
  create temp table if not exists _dob_candidates (patient_id uuid, birth_date date, outcome text) on commit drop;
  truncate pg_temp._dob_candidates;
  insert into pg_temp._dob_candidates
  select p.id,
         d.birth_date,
         case
           when d.outcome = 'derived' and r.same_as_patient and r.date_of_birth is distinct from d.birth_date
             then 'conflicts_with_responsible_dob'
           else d.outcome
         end
    from public.patients p
    left join public.patient_account_responsible r on r.patient_id = p.id
   cross join lateral public.sa_id_birth_date(
           case when p.id_type::text = 'sa_id' then p.id_number end, p.is_minor, v_today) d
   where p.date_of_birth is null;

  if p_apply then
    update public.patients p
       set date_of_birth = c.birth_date,
           date_of_birth_source = 'sa_id',
           date_of_birth_set_at = now()
      from pg_temp._dob_candidates c
     where c.patient_id = p.id and c.outcome = 'derived' and p.date_of_birth is null;
    perform public.enqueue_record_mutation_audit(null, null, 'patient_date_of_birth_set', 'patients', null, null,
      jsonb_build_object('source', 'sa_id_backfill',
                         'derived', (select count(*) from pg_temp._dob_candidates c where c.outcome = 'derived')));
  end if;

  return query
    select c.outcome, count(*) from pg_temp._dob_candidates c group by c.outcome
    union all
    select 'already_set', count(*) from public.patients p where p.date_of_birth is not null and not p_apply;
end;
$$;
revoke all on function public.backfill_patient_dates_of_birth(boolean) from public, anon, authenticated;
grant execute on function public.backfill_patient_dates_of_birth(boolean) to service_role;

-- Reception enters a verified DOB (passport holders, ambiguous IDs).
create or replace function public.set_patient_date_of_birth(p_patient_id uuid, p_date_of_birth date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  if p_date_of_birth is null or p_date_of_birth < date '1900-01-01'
     or p_date_of_birth > (now() at time zone 'Africa/Johannesburg')::date then
    raise exception 'date of birth is not plausible' using errcode = '22023';
  end if;
  update public.patients
     set date_of_birth = p_date_of_birth, date_of_birth_source = 'verified',
         date_of_birth_set_at = now(), date_of_birth_set_by = v_actor
   where id = p_patient_id and status = 'active';
  if not found then
    raise exception 'patient not found' using errcode = 'PT404';
  end if;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'patient_date_of_birth_set',
    'patient', p_patient_id, p_patient_id, jsonb_build_object('source', 'verified'));
end;
$$;
revoke all on function public.set_patient_date_of_birth(uuid, date) from public, anon, service_role;
grant execute on function public.set_patient_date_of_birth(uuid, date) to authenticated;

create or replace function public.set_patient_communication_preferences(
  p_patient_id uuid, p_sms_appointments boolean, p_sms_announcements boolean,
  p_sms_birthday boolean, p_email_appointments boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  if not exists (select 1 from public.patients where id = p_patient_id) then
    raise exception 'patient not found' using errcode = 'PT404';
  end if;
  insert into public.patient_communication_preferences as c
    (patient_id, sms_appointments, sms_announcements, sms_birthday, email_appointments, updated_at, updated_by)
  values (p_patient_id, coalesce(p_sms_appointments, true), coalesce(p_sms_announcements, true),
          coalesce(p_sms_birthday, false), coalesce(p_email_appointments, true), now(), v_actor)
  on conflict (patient_id) do update
     set sms_appointments = excluded.sms_appointments, sms_announcements = excluded.sms_announcements,
         sms_birthday = excluded.sms_birthday, email_appointments = excluded.email_appointments,
         updated_at = now(), updated_by = v_actor;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'communication_preferences_update',
    'patient', p_patient_id, p_patient_id,
    jsonb_build_object('sms_appointments', p_sms_appointments, 'sms_announcements', p_sms_announcements,
                       'sms_birthday', p_sms_birthday, 'email_appointments', p_email_appointments));
end;
$$;
revoke all on function public.set_patient_communication_preferences(uuid, boolean, boolean, boolean, boolean)
  from public, anon, service_role;
grant execute on function public.set_patient_communication_preferences(uuid, boolean, boolean, boolean, boolean)
  to authenticated;

-- A minor is a patient flagged as one or, when the date of birth is known,
-- anyone under 18 on p_on: a stale flag does not make a child an adult.
create or replace function public.patient_is_minor(p_is_minor boolean, p_date_of_birth date, p_on date)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_is_minor, false)
      or (p_date_of_birth is not null and p_date_of_birth > (p_on - interval '18 years')::date);
$$;
revoke all on function public.patient_is_minor(boolean, date, date) from public, anon, authenticated;
grant execute on function public.patient_is_minor(boolean, date, date) to service_role;

-- Record the verified parent or legal guardian of a minor. Staff confirm the
-- person's identity document and the birth certificate or court order before
-- calling this; the method is kept, the documents are not.
create or replace function public.set_patient_sms_guardian(
  p_patient_id uuid, p_full_name text, p_phone_e164 text, p_relationship text, p_verification_method text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
  p public.patients%rowtype;
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  select * into p from public.patients where id = p_patient_id and status = 'active';
  if not found then raise exception 'patient not found' using errcode = 'PT404'; end if;
  if not public.patient_is_minor(p.is_minor, p.date_of_birth, (now() at time zone 'Africa/Johannesburg')::date) then
    raise exception 'guardian contacts are for minors only' using errcode = '22023';
  end if;
  insert into public.patient_sms_guardians
    (patient_id, full_name, phone_e164, relationship, verification_method, verified_by, verified_at, revoked_at, revoked_by)
  values (p_patient_id, btrim(p_full_name), p_phone_e164, p_relationship, p_verification_method, v_actor, now(), null, null)
  on conflict (patient_id) do update
     set full_name = excluded.full_name, phone_e164 = excluded.phone_e164, relationship = excluded.relationship,
         verification_method = excluded.verification_method, verified_by = v_actor, verified_at = now(),
         revoked_at = null, revoked_by = null;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'patient_sms_guardian_set', 'patient', p_patient_id,
    p_patient_id, jsonb_build_object('relationship', p_relationship, 'verification_method', p_verification_method));
end;
$$;
revoke all on function public.set_patient_sms_guardian(uuid, text, text, text, text) from public, anon, service_role;
grant execute on function public.set_patient_sms_guardian(uuid, text, text, text, text) to authenticated;

create or replace function public.revoke_patient_sms_guardian(p_patient_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  update public.patient_sms_guardians set revoked_at = now(), revoked_by = v_actor
   where patient_id = p_patient_id and revoked_at is null;
  if not found then raise exception 'no active guardian contact' using errcode = 'PT404'; end if;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'patient_sms_guardian_revoked', 'patient', p_patient_id,
    p_patient_id, '{}'::jsonb);
end;
$$;
revoke all on function public.revoke_patient_sms_guardian(uuid) from public, anon, service_role;
grant execute on function public.revoke_patient_sms_guardian(uuid) to authenticated;

-- ── Campaigns and dispatches ────────────────────────────────────────────────
create sequence if not exists public.sms_campaign_reference_seq;

create table if not exists public.sms_campaigns (
  id                     uuid primary key default gen_random_uuid(),
  reference              text not null unique
                         default ('SC-' || lpad(nextval('public.sms_campaign_reference_seq')::text, 6, '0')),
  kind                   text not null check (kind in ('broadcast', 'closure_announcement')),
  audience               text not null check (audience in
                           ('active_patients', 'appointments_on_date', 'appointments_in_closure', 'selected_numbers')),
  audience_params        jsonb not null default '{}'::jsonb,
  closure_id             uuid references public.practice_closures(id) on delete restrict,
  message_template       text not null check (char_length(message_template) between 1 and 918),
  status                 text not null default 'draft'
                         check (status in ('draft', 'scheduled', 'sending', 'completed', 'cancelled')),
  scheduled_for          timestamptz,
  recipient_count        int not null default 0,
  segment_total          int not null default 0,
  estimated_credits      numeric not null default 0,
  exclusions             jsonb not null default '{}'::jsonb,
  snapshot_sha256        text check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  approved_snapshot_sha256 text,
  approved_by            uuid references public.app_users(id),
  approved_at            timestamptz,
  created_by             uuid not null references public.app_users(id),
  created_at             timestamptz not null default now(),
  cancelled_by           uuid references public.app_users(id),
  cancelled_at           timestamptz,
  completed_at           timestamptz,
  constraint sms_campaigns_closure check ((kind = 'closure_announcement') = (closure_id is not null)),
  constraint sms_campaigns_approval check (
    (status = 'draft' and approved_at is null)
    or (status in ('scheduled', 'sending', 'completed') and approved_at is not null
        and approved_snapshot_sha256 = snapshot_sha256 and scheduled_for is not null)
    or status = 'cancelled')
);

create table if not exists public.sms_dispatches (
  id                    uuid primary key default gen_random_uuid(),
  campaign_id           uuid references public.sms_campaigns(id) on delete restrict,
  purpose               text not null check (purpose in
                          ('campaign', 'booking_confirmation', 'appointment_reminder',
                           'appointment_cancellation', 'appointment_rescheduled', 'birthday')),
  -- Idempotency: the same logical message can only ever be queued once.
  dedupe_key            text not null unique check (char_length(dedupe_key) between 3 and 200),
  recipient_e164        text not null check (recipient_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  country               text not null check (country ~ '^[A-Z]{2}$'),
  body                  text not null check (char_length(body) between 1 and 918),
  segments              int not null check (segments between 1 and 6),
  estimated_credits     numeric not null check (estimated_credits >= 0),
  status                text not null check (status in
                          ('draft', 'queued', 'claimed', 'submitted', 'sent', 'delivered', 'failed',
                           'unknown', 'needs_review', 'cancelled', 'suppressed', 'stale')),
  send_after            timestamptz not null default now(),
  -- Campaign messages only: the end of the approved send day. A message still
  -- queued then is settled as stale (send_window_closed) instead of spilling
  -- into the next day's budget.
  send_before           timestamptz,
  attempts              int not null default 0,
  max_attempts          int not null default 3 check (max_attempts between 1 and 5),
  claim_token           uuid,
  claimed_at            timestamptz,
  claim_expires_at      timestamptz,
  -- Which adapter sent it (src/lib/notify/sms-provider.ts). One provider is
  -- active at a time; a second one needs (provider, provider_message_id) as
  -- the key in apply_sms_status (docs/hardening/04-zoomconnect-api-contract.md).
  provider              text not null default 'zoomconnect' check (provider ~ '^[a-z][a-z0-9_]{1,30}$'),
  provider_message_id   text unique,
  provider_status       text,
  submitted_at          timestamptz,
  final_at              timestamptz,
  actual_credits        numeric,
  last_error            text check (last_error is null or char_length(last_error) <= 200),
  reconcile_checks      int not null default 0,
  next_check_at         timestamptz,
  appointment_id        uuid references public.appointments(id) on delete restrict,
  appointment_starts_at timestamptz,
  patient_id            uuid references public.patients(id) on delete restrict,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint sms_dispatches_campaign check ((purpose = 'campaign') = (campaign_id is not null)),
  constraint sms_dispatches_claim check ((status = 'claimed') = (claim_token is not null))
);
create index if not exists sms_dispatches_due_idx on public.sms_dispatches (send_after) where status = 'queued';
create index if not exists sms_dispatches_check_idx on public.sms_dispatches (next_check_at) where status = 'unknown';
create index if not exists sms_dispatches_claim_idx on public.sms_dispatches (claim_expires_at) where status = 'claimed';
create index if not exists sms_dispatches_campaign_idx on public.sms_dispatches (campaign_id, status);
create index if not exists sms_dispatches_appointment_idx on public.sms_dispatches (appointment_id);
create index if not exists sms_dispatches_spend_idx on public.sms_dispatches (claimed_at) where claimed_at is not null;
create index if not exists sms_dispatches_recipient_idx on public.sms_dispatches (recipient_e164, purpose, created_at);

-- Delivery reports and status lookups, append-only. The unique key turns a
-- re-delivered webhook into a no-op.
create table if not exists public.sms_delivery_events (
  id                  bigint generated always as identity primary key,
  provider_message_id text not null,
  provider_status     text not null check (char_length(provider_status) <= 40),
  source              text not null check (source in ('webhook', 'poll', 'reconcile')),
  event_key           text not null unique,
  dispatch_id         uuid references public.sms_dispatches(id) on delete restrict,
  applied             boolean not null,
  received_at         timestamptz not null default now()
);

-- ── Shared rate limiter ─────────────────────────────────────────────────────
-- Fixed windows, keyed by an HMAC of the client address (never the raw IP).
create table if not exists public.api_rate_limits (
  bucket       text not null check (char_length(bucket) <= 200),
  window_start timestamptz not null,
  hits         int not null default 0,
  primary key (bucket, window_start)
);

create or replace function public.consume_rate_limit(p_bucket text, p_limit int, p_window_seconds int)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_window timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_hits int;
begin
  insert into public.api_rate_limits as r (bucket, window_start, hits)
  values (p_bucket, v_window, 1)
  on conflict (bucket, window_start) do update set hits = r.hits + 1
  returning r.hits into v_hits;
  return v_hits <= p_limit;
end;
$$;
revoke all on function public.consume_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text, int, int) to service_role;

-- ── RLS and grants ──────────────────────────────────────────────────────────
alter table public.messaging_settings               enable row level security;
alter table public.patient_communication_preferences enable row level security;
alter table public.patient_sms_guardians            enable row level security;
alter table public.sms_opt_outs                     enable row level security;
alter table public.sms_campaigns                    enable row level security;
alter table public.sms_dispatches                   enable row level security;
alter table public.sms_delivery_events              enable row level security;
alter table public.api_rate_limits                  enable row level security;

revoke all on public.messaging_settings, public.patient_communication_preferences, public.patient_sms_guardians,
  public.sms_opt_outs, public.sms_campaigns, public.sms_dispatches, public.sms_delivery_events, public.api_rate_limits
  from public, anon, authenticated, service_role;
revoke all on sequence public.sms_campaign_reference_seq from public, anon, authenticated, service_role;

do $$
declare t text;
begin
  foreach t in array array['messaging_settings', 'patient_communication_preferences', 'patient_sms_guardians',
                           'sms_opt_outs', 'sms_campaigns', 'sms_dispatches'] loop
    execute format('drop policy if exists %I on public.%I', t || '_clinical_read', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using ((select public.current_app_role()) in (''doctor''::public.role_name, ''staff''::public.role_name))',
      t || '_clinical_read', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;
-- The server reads these with the service role for the worker; nobody writes
-- directly: every write goes through the functions below.
grant select on public.messaging_settings, public.patient_communication_preferences, public.sms_opt_outs,
  public.sms_campaigns, public.sms_dispatches, public.sms_delivery_events to service_role;

-- ── Settings writes (doctor only) ───────────────────────────────────────────
create or replace function public.update_messaging_settings(p_settings jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
  v_allowed text[] := array['sms_enabled', 'credit_rates', 'daily_credit_limit', 'monthly_credit_limit',
    'max_campaign_credits', 'low_credit_threshold', 'max_campaign_recipients', 'public_confirmations_per_day',
    'confirmations_per_number_per_day', 'birthday_enabled', 'birthday_send_time', 'birthday_template',
    'birthday_leap_policy', 'birthday_minor_policy', 'reminders_enabled', 'reminder_offsets_minutes',
    'confirmations_enabled'];
  k text;
begin
  if v_actor is null or v_role is distinct from 'doctor' then
    raise exception 'messaging settings are restricted to the doctor' using errcode = '42501';
  end if;
  for k in select jsonb_object_keys(coalesce(p_settings, '{}'::jsonb)) loop
    if not k = any (v_allowed) then
      raise exception 'unknown setting %', k using errcode = '22023';
    end if;
  end loop;
  if p_settings ? 'credit_rates' and exists (
      select 1 from jsonb_each(p_settings -> 'credit_rates') e
       where e.key !~ '^[A-Z]{2}$' or jsonb_typeof(e.value) <> 'number'
          or (e.value)::text::numeric <= 0 or (e.value)::text::numeric > 20) then
    raise exception 'credit rates must map country codes to 0 < credits <= 20' using errcode = '22023';
  end if;

  update public.messaging_settings s set
    sms_enabled                 = coalesce((p_settings ->> 'sms_enabled')::boolean, s.sms_enabled),
    credit_rates                = coalesce(p_settings -> 'credit_rates', s.credit_rates),
    daily_credit_limit          = coalesce((p_settings ->> 'daily_credit_limit')::numeric, s.daily_credit_limit),
    monthly_credit_limit        = coalesce((p_settings ->> 'monthly_credit_limit')::numeric, s.monthly_credit_limit),
    max_campaign_credits        = coalesce((p_settings ->> 'max_campaign_credits')::numeric, s.max_campaign_credits),
    low_credit_threshold        = coalesce((p_settings ->> 'low_credit_threshold')::numeric, s.low_credit_threshold),
    max_campaign_recipients     = coalesce((p_settings ->> 'max_campaign_recipients')::int, s.max_campaign_recipients),
    public_confirmations_per_day = coalesce((p_settings ->> 'public_confirmations_per_day')::int, s.public_confirmations_per_day),
    confirmations_per_number_per_day = coalesce((p_settings ->> 'confirmations_per_number_per_day')::int, s.confirmations_per_number_per_day),
    birthday_enabled            = coalesce((p_settings ->> 'birthday_enabled')::boolean, s.birthday_enabled),
    birthday_send_time          = coalesce((p_settings ->> 'birthday_send_time')::time, s.birthday_send_time),
    birthday_template           = coalesce(p_settings ->> 'birthday_template', s.birthday_template),
    birthday_leap_policy        = coalesce(p_settings ->> 'birthday_leap_policy', s.birthday_leap_policy),
    birthday_minor_policy       = coalesce(p_settings ->> 'birthday_minor_policy', s.birthday_minor_policy),
    reminders_enabled           = coalesce((p_settings ->> 'reminders_enabled')::boolean, s.reminders_enabled),
    reminder_offsets_minutes    = coalesce(
                                    (select array_agg(x::int) from jsonb_array_elements_text(p_settings -> 'reminder_offsets_minutes') x),
                                    s.reminder_offsets_minutes),
    confirmations_enabled       = coalesce((p_settings ->> 'confirmations_enabled')::boolean, s.confirmations_enabled),
    updated_at = now(), updated_by = v_actor
  where s.id = 1;

  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'messaging_settings_update',
    'messaging_settings', null, null, jsonb_build_object('changed', (select jsonb_agg(k2) from jsonb_object_keys(p_settings) k2)));
end;
$$;
revoke all on function public.update_messaging_settings(jsonb) from public, anon, service_role;
grant execute on function public.update_messaging_settings(jsonb) to authenticated;

-- ── Enqueue (service role) ──────────────────────────────────────────────────
-- One logical message, queued at most once per dedupe key. Public booking
-- confirmations are capped per number and per day so the public form cannot be
-- used to spend SMS credit. Returns the dispatch id, or null when it was
-- already queued (dedupe) or capped.
create or replace function public.enqueue_sms_dispatch(
  p_purpose        text,
  p_dedupe_key     text,
  p_recipient_e164 text,
  p_country        text,
  p_body           text,
  p_segments       int,
  p_send_after     timestamptz default now(),
  p_appointment_id uuid default null,
  p_patient_id     uuid default null
)
returns table (dispatch_id uuid, outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.messaging_settings%rowtype;
  v_rate numeric;
  v_starts timestamptz;
  v_id uuid;
  v_count int;
begin
  select * into v_settings from public.messaging_settings where id = 1;
  v_rate := (v_settings.credit_rates ->> p_country)::numeric;
  if v_rate is null then
    return query select null::uuid, 'unsupported_country'; return;
  end if;

  if p_appointment_id is not null then
    select a.starts_at into v_starts from public.appointments a where a.id = p_appointment_id;
  end if;

  if p_purpose = 'booking_confirmation' then
    perform pg_advisory_xact_lock(hashtext('sms-public-confirmations'));
    select count(*) into v_count from public.sms_dispatches d
     where d.purpose = 'booking_confirmation' and d.recipient_e164 = p_recipient_e164
       and d.created_at > now() - interval '24 hours';
    if v_count >= v_settings.confirmations_per_number_per_day then
      return query select null::uuid, 'capped_per_number'; return;
    end if;
    select count(*) into v_count from public.sms_dispatches d
     where d.purpose = 'booking_confirmation' and d.created_at > now() - interval '24 hours';
    if v_count >= v_settings.public_confirmations_per_day then
      return query select null::uuid, 'capped_daily'; return;
    end if;
  end if;

  insert into public.sms_dispatches (purpose, dedupe_key, recipient_e164, country, body, segments,
    estimated_credits, status, send_after, appointment_id, appointment_starts_at, patient_id)
  values (p_purpose, p_dedupe_key, p_recipient_e164, p_country, p_body, p_segments,
    p_segments * v_rate, 'queued', coalesce(p_send_after, now()), p_appointment_id, v_starts, p_patient_id)
  on conflict (dedupe_key) do nothing
  returning id into v_id;

  return query select v_id, case when v_id is null then 'duplicate' else 'queued' end;
end;
$$;
revoke all on function public.enqueue_sms_dispatch(text, text, text, text, text, int, timestamptz, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.enqueue_sms_dispatch(text, text, text, text, text, int, timestamptz, uuid, uuid)
  to service_role;

-- ── Budget ──────────────────────────────────────────────────────────────────
-- Credits committed today and this month (practice time). A message counts
-- from the moment it is claimed until it is known to have failed.
create or replace function public.sms_spend_status()
returns table (spent_today numeric, spent_month numeric, daily_limit numeric, monthly_limit numeric)
language sql
stable
security definer
set search_path = ''
as $$
  with t as (select (now() at time zone 'Africa/Johannesburg') as local_now)
  select
    coalesce(sum(coalesce(d.actual_credits, d.estimated_credits)) filter (
      where date_trunc('day', d.claimed_at at time zone 'Africa/Johannesburg') = date_trunc('day', t.local_now)), 0),
    coalesce(sum(coalesce(d.actual_credits, d.estimated_credits)) filter (
      where date_trunc('month', d.claimed_at at time zone 'Africa/Johannesburg') = date_trunc('month', t.local_now)), 0),
    (select s.daily_credit_limit from public.messaging_settings s where s.id = 1),
    (select s.monthly_credit_limit from public.messaging_settings s where s.id = 1)
  from t
  left join public.sms_dispatches d
    on d.claimed_at >= (date_trunc('month', t.local_now) at time zone 'Africa/Johannesburg') - interval '1 day'
   and d.status in ('claimed', 'submitted', 'sent', 'delivered', 'unknown', 'needs_review')
  group by t.local_now;
$$;
revoke all on function public.sms_spend_status() from public, anon;
grant execute on function public.sms_spend_status() to service_role, authenticated;

-- What a campaign starting at p_when competes with, for its practice day and
-- month. committed = credits already claimed in the window (as in
-- sms_spend_status) + messages queued for the window, including any backlog
-- that is already due, other approved campaigns and outstanding claims that
-- have not expired. reserve = room kept for service messages that are not
-- queued yet: the busier of the peak non-campaign day of the last 14 days and
-- the reminders due that day for appointments already booked (day); the
-- average non-campaign day for each day left in the month (month).
create or replace function public.sms_campaign_allowance(p_when timestamptz)
returns table (day_start timestamptz, day_end timestamptz,
               daily_limit numeric, day_committed numeric, day_reserve numeric,
               monthly_limit numeric, month_committed numeric, month_reserve numeric)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz constant text := 'Africa/Johannesburg';
  v_local timestamp := coalesce(p_when, now()) at time zone 'Africa/Johannesburg';
  v_ds timestamptz := date_trunc('day', v_local) at time zone 'Africa/Johannesburg';
  v_de timestamptz := (date_trunc('day', v_local) + interval '1 day') at time zone 'Africa/Johannesburg';
  v_ms timestamptz := date_trunc('month', v_local) at time zone 'Africa/Johannesburg';
  v_me timestamptz := (date_trunc('month', v_local) + interval '1 month') at time zone 'Africa/Johannesburg';
  v_today timestamptz := date_trunc('day', now() at time zone 'Africa/Johannesburg') at time zone 'Africa/Johannesburg';
  s public.messaging_settings%rowtype;
  v_rate numeric;
  v_peak numeric; v_avg numeric; v_reminders numeric;
  v_spent_day numeric; v_spent_month numeric; v_queued_day numeric; v_queued_month numeric;
begin
  if auth.uid() is not null
     and coalesce(public.current_app_role()::text, '') not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  select * into s from public.messaging_settings where id = 1;
  v_rate := coalesce((s.credit_rates ->> 'ZA')::numeric, 1);

  select coalesce(sum(coalesce(d.actual_credits, d.estimated_credits)) filter (where d.claimed_at >= v_ds and d.claimed_at < v_de), 0),
         coalesce(sum(coalesce(d.actual_credits, d.estimated_credits)) filter (where d.claimed_at >= v_ms and d.claimed_at < v_me), 0)
    into v_spent_day, v_spent_month
    from public.sms_dispatches d
   where d.claimed_at >= least(v_ds, v_ms) and d.claimed_at < greatest(v_de, v_me)
     and d.status in ('claimed', 'submitted', 'sent', 'delivered', 'unknown', 'needs_review');

  -- Queued for the window, or already due and waiting (a backlog is sent
  -- before anything scheduled later). Rows whose send window closes before
  -- the window starts will never be sent in it.
  select coalesce(sum(d.estimated_credits) filter (where d.send_after < v_de
                    and (d.send_after >= v_ds or d.send_after <= now())
                    and (d.send_before is null or d.send_before > greatest(v_ds, now()))), 0),
         coalesce(sum(d.estimated_credits) filter (where d.send_after < v_me
                    and (d.send_after >= v_ms or d.send_after <= now())
                    and (d.send_before is null or d.send_before > greatest(v_ms, now()))), 0)
    into v_queued_day, v_queued_month
    from public.sms_dispatches d
   where d.status = 'queued';

  select coalesce(max(x.credits), 0), coalesce(sum(x.credits) / 14, 0) into v_peak, v_avg
    from (select date_trunc('day', d.claimed_at at time zone v_tz) as day,
                 sum(coalesce(d.actual_credits, d.estimated_credits)) as credits
            from public.sms_dispatches d
           where d.purpose <> 'campaign'
             and d.claimed_at >= v_today - interval '14 days' and d.claimed_at < v_today
             and d.status in ('claimed', 'submitted', 'sent', 'delivered', 'unknown', 'needs_review')
           group by 1) x;

  v_reminders := 0;
  if s.reminders_enabled then
    select coalesce(count(*), 0) * v_rate into v_reminders
      from public.appointments a
      cross join unnest(s.reminder_offsets_minutes) o(minutes)
     where a.status = 'booked'
       and a.starts_at - make_interval(mins => o.minutes) >= greatest(v_ds, now())
       and a.starts_at - make_interval(mins => o.minutes) < v_de
       and not exists (select 1 from public.sms_dispatches x
                        where x.appointment_id = a.id and x.purpose = 'appointment_reminder');
  end if;

  return query select v_ds, v_de,
    s.daily_credit_limit, v_spent_day + v_queued_day, greatest(v_peak, v_reminders),
    s.monthly_credit_limit, v_spent_month + v_queued_month,
    ceil(v_avg * greatest(0, extract(epoch from (v_me - greatest(now(), v_ms))) / 86400));
end;
$$;
revoke all on function public.sms_campaign_allowance(timestamptz) from public, anon;
grant execute on function public.sms_campaign_allowance(timestamptz) to service_role, authenticated;

-- ── Claim (service role) ────────────────────────────────────────────────────
-- Atomically claims due messages for one worker. Serialised by an advisory
-- lock so concurrent workers can never overspend the daily/monthly budget.
-- Messages that should no longer go out are settled here, not sent:
--   suppressed  the number opted out (non-appointment messages)
--   stale       the appointment was cancelled or moved since it was queued
--   cancelled   the campaign was cancelled
create or replace function public.claim_sms_dispatches(p_limit int default 100, p_lease_seconds int default 120)
returns table (id uuid, recipient_e164 text, body text, segments int, claim_token uuid, budget_blocked boolean)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_settings public.messaging_settings%rowtype;
  v_token uuid := gen_random_uuid();
  v_spent_day numeric; v_spent_month numeric;
  v_blocked boolean := false;
  r record;
  v_claimed int := 0;
begin
  select * into v_settings from public.messaging_settings where id = 1;
  if not v_settings.sms_enabled then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtext('sms-budget'));

  -- Settle messages that must not be sent.
  update public.sms_dispatches d set status = 'stale', last_error = 'send_window_closed', updated_at = now(), final_at = now()
   where d.status = 'queued' and d.send_before is not null and d.send_before <= now();
  update public.sms_dispatches d set status = 'cancelled', updated_at = now(), final_at = now()
    from public.sms_campaigns c
   where d.campaign_id = c.id and c.status = 'cancelled' and d.status = 'queued';
  update public.sms_dispatches d set status = 'stale', updated_at = now(), final_at = now()
    from public.appointments a
   where d.appointment_id = a.id and d.status = 'queued' and d.send_after <= now()
     and d.purpose in ('appointment_reminder', 'booking_confirmation')
     and (a.status <> 'booked' or a.starts_at is distinct from d.appointment_starts_at or a.starts_at <= now());
  update public.sms_dispatches d set status = 'suppressed', updated_at = now(), final_at = now()
   where d.status = 'queued' and d.send_after <= now()
     and d.purpose in ('campaign', 'birthday')
     and exists (select 1 from public.sms_opt_outs o where o.phone_e164 = d.recipient_e164);

  select s.spent_today, s.spent_month into v_spent_day, v_spent_month from public.sms_spend_status() s;

  for r in
    select d.id, d.estimated_credits
      from public.sms_dispatches d
     where d.status = 'queued' and d.send_after <= now()
     order by case when d.purpose = 'campaign' then 1 else 0 end, d.send_after, d.id
     limit greatest(1, least(coalesce(p_limit, 100), 500))
       for update skip locked
  loop
    if v_spent_day + r.estimated_credits > v_settings.daily_credit_limit
       or v_spent_month + r.estimated_credits > v_settings.monthly_credit_limit then
      v_blocked := true;
      exit;
    end if;
    v_spent_day := v_spent_day + r.estimated_credits;
    v_spent_month := v_spent_month + r.estimated_credits;
    update public.sms_dispatches d
       set status = 'claimed', claim_token = v_token, claimed_at = now(),
           claim_expires_at = now() + make_interval(secs => greatest(30, least(p_lease_seconds, 600))),
           attempts = d.attempts + 1, updated_at = now()
     where d.id = r.id;
    v_claimed := v_claimed + 1;
  end loop;

  update public.sms_campaigns c set status = 'sending'
   where c.status = 'scheduled'
     and exists (select 1 from public.sms_dispatches d where d.campaign_id = c.id and d.claim_token = v_token);
  -- A campaign whose remaining messages were settled above is complete.
  update public.sms_campaigns c set status = 'completed', completed_at = now()
   where c.status in ('scheduled', 'sending')
     and exists (select 1 from public.sms_dispatches d where d.campaign_id = c.id)
     and not exists (select 1 from public.sms_dispatches d
                      where d.campaign_id = c.id and d.status in ('queued', 'claimed', 'unknown'));

  return query
    select d.id, d.recipient_e164, d.body, d.segments, d.claim_token, v_blocked
      from public.sms_dispatches d where d.claim_token = v_token
    union all
    select null, null, null, null, null, true where v_blocked and v_claimed = 0;
end;
$$;
revoke all on function public.claim_sms_dispatches(int, int) from public, anon, authenticated;
grant execute on function public.claim_sms_dispatches(int, int) to service_role;

-- Results of one provider call. Only rows still claimed by this token change,
-- so a worker whose lease expired cannot overwrite the reconciler's outcome.
--   submitted  provider returned a message id
--   rejected   provider returned an error for this message (definite: not sent)
--   unknown    no trustworthy answer (timeout, 5xx, network): reconcile first
--   released   provider refused the whole request before accepting anything
--              (401/403/422): back to the queue, attempt not counted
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
                 else 'unknown' end,
      provider_message_id = case when r ->> 'outcome' = 'submitted' then nullif(r ->> 'provider_message_id', '') end,
      submitted_at = case when r ->> 'outcome' = 'submitted' then now() end,
      final_at     = case when r ->> 'outcome' = 'rejected' then now() end,
      attempts     = case when r ->> 'outcome' = 'released' then greatest(d.attempts - 1, 0) else d.attempts end,
      next_check_at = case when r ->> 'outcome' not in ('submitted', 'rejected', 'released') then now() + interval '10 minutes' end,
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

-- A worker that died mid-call leaves claimed rows: they may or may not have
-- reached the provider, so they become unknown and are reconciled.
create or replace function public.expire_sms_claims()
returns int
language sql
security definer
set search_path = ''
as $$
  with x as (
    update public.sms_dispatches d
       set status = 'unknown', claim_token = null, claim_expires_at = null,
           next_check_at = now() + interval '10 minutes', last_error = 'claim_expired', updated_at = now()
     where d.status = 'claimed' and d.claim_expires_at < now()
    returning 1)
  select count(*)::int from x;
$$;
revoke all on function public.expire_sms_claims() from public, anon, authenticated;
grant execute on function public.expire_sms_claims() to service_role;

create or replace function public.sms_dispatches_to_reconcile(p_limit int default 50)
returns table (id uuid, reconcile_checks int)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.reconcile_checks from public.sms_dispatches d
   where d.status = 'unknown' and d.next_check_at <= now()
   order by d.next_check_at limit greatest(1, least(p_limit, 200));
$$;
revoke all on function public.sms_dispatches_to_reconcile(int) from public, anon, authenticated;
grant execute on function public.sms_dispatches_to_reconcile(int) to service_role;

-- Outcome of searching the provider for a message by its dataField (= id).
-- Found: it was submitted. Not found: the provider does not promise that a
-- missing search result means the message was never accepted (its search can
-- lag, and a send that timed out may still be in flight), so a miss never
-- requeues automatically. The first miss checks again 10 minutes later; the
-- second hands the message to a person (needs_review), who can see the risk of
-- a duplicate SMS and charge before deciding with resolve_sms_dispatch.
create or replace function public.record_sms_reconcile(
  p_id uuid, p_found boolean, p_provider_message_id text, p_provider_status text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.sms_dispatches%rowtype;
  v_new text;
begin
  select * into d from public.sms_dispatches where id = p_id for update;
  if not found or d.status <> 'unknown' then
    return 'ignored';
  end if;
  if p_found then
    update public.sms_dispatches set status = 'submitted', provider_message_id = p_provider_message_id,
      submitted_at = coalesce(submitted_at, now()), next_check_at = null, updated_at = now()
     where id = p_id;
    if p_provider_status is not null then
      perform public.apply_sms_status(p_provider_message_id, p_provider_status, null, 'reconcile', 'reconcile:' || p_id::text);
    end if;
    return 'submitted';
  end if;
  if d.reconcile_checks + 1 < 2 then
    v_new := 'unknown';
    update public.sms_dispatches set reconcile_checks = d.reconcile_checks + 1,
      next_check_at = now() + interval '10 minutes', updated_at = now() where id = p_id;
  else
    v_new := 'needs_review';
    update public.sms_dispatches set status = 'needs_review', reconcile_checks = d.reconcile_checks + 1,
      next_check_at = null, last_error = 'not_found_after_reconcile', updated_at = now() where id = p_id;
  end if;
  return v_new;
end;
$$;

-- Apply a provider status. Monotonic: a final status is never overwritten
-- and 'sent' never replaces 'delivered', so late or out-of-order reports are
-- harmless. The event row is stored once per event key (webhook nonce).
create or replace function public.apply_sms_status(
  p_provider_message_id text, p_provider_status text, p_credits numeric, p_source text, p_event_key text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.sms_dispatches%rowtype;
  v_status text := upper(coalesce(p_provider_status, ''));
  v_target text;
  v_rank_old int; v_rank_new int;
  v_applied boolean := false;
begin
  if exists (select 1 from public.sms_delivery_events e where e.event_key = p_event_key) then
    return 'duplicate';
  end if;
  select * into d from public.sms_dispatches where provider_message_id = p_provider_message_id for update;

  v_target := case
    when v_status = 'DELIVERED' then 'delivered'
    when v_status in ('FAILED', 'FAILED_REFUNDED', 'FAILED_OPTOUT') then 'failed'
    when v_status = 'SENT' then 'sent'
    else 'submitted' end;

  if found then
    v_rank_old := case d.status when 'submitted' then 1 when 'sent' then 2
                    when 'delivered' then 3 when 'failed' then 3 else 0 end;
    v_rank_new := case v_target when 'submitted' then 1 when 'sent' then 2 else 3 end;
    if d.status in ('submitted', 'sent') and v_rank_new > v_rank_old then
      update public.sms_dispatches set
        status = v_target,
        provider_status = v_status,
        final_at = case when v_target in ('delivered', 'failed') then now() else final_at end,
        actual_credits = case when v_status = 'FAILED_REFUNDED' then 0 else coalesce(p_credits, actual_credits) end,
        next_check_at = null, updated_at = now()
       where id = d.id;
      v_applied := true;
    elsif p_credits is not null and d.actual_credits is null then
      update public.sms_dispatches set actual_credits = p_credits, updated_at = now() where id = d.id;
    end if;
    if v_status = 'FAILED_OPTOUT' then
      insert into public.sms_opt_outs (phone_e164, source) values (d.recipient_e164, 'provider_optout')
      on conflict (phone_e164) do nothing;
    end if;
  end if;

  insert into public.sms_delivery_events (provider_message_id, provider_status, source, event_key, dispatch_id, applied)
  values (p_provider_message_id, left(v_status, 40), p_source, p_event_key, d.id, v_applied)
  on conflict (event_key) do nothing;

  update public.sms_campaigns c set status = 'completed', completed_at = now()
   where c.status = 'sending' and c.id = d.campaign_id
     and not exists (select 1 from public.sms_dispatches x
                      where x.campaign_id = c.id and x.status in ('queued', 'claimed', 'unknown'));
  return case when d.id is null then 'unmatched' when v_applied then 'applied' else 'ignored' end;
end;
$$;
revoke all on function public.apply_sms_status(text, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.apply_sms_status(text, text, numeric, text, text) to service_role;
revoke all on function public.record_sms_reconcile(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.record_sms_reconcile(uuid, boolean, text, text) to service_role;

-- Submitted messages without a final status after 30 minutes are looked up.
create or replace function public.sms_dispatches_to_poll(p_limit int default 50)
returns table (id uuid, provider_message_id text)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.provider_message_id from public.sms_dispatches d
   where d.status in ('submitted', 'sent') and d.provider_message_id is not null
     and d.submitted_at < now() - interval '30 minutes'
     and d.submitted_at > now() - interval '3 days'
     and d.updated_at < now() - interval '30 minutes'
   order by d.updated_at limit greatest(1, least(p_limit, 200));
$$;
revoke all on function public.sms_dispatches_to_poll(int) from public, anon, authenticated;
grant execute on function public.sms_dispatches_to_poll(int) to service_role;

-- Mark a poll so the same message is not looked up again for 30 minutes.
create or replace function public.touch_sms_dispatch(p_id uuid)
returns void language sql security definer set search_path = '' as $$
  update public.sms_dispatches set updated_at = now() where id = p_id;
$$;
revoke all on function public.touch_sms_dispatch(uuid) from public, anon, authenticated;
grant execute on function public.touch_sms_dispatch(uuid) to service_role;

-- ── Campaigns ───────────────────────────────────────────────────────────────
-- The route resolves and renders recipients (phone validation, templates),
-- then stores the snapshot here. The snapshot hash is computed by the database
-- over exactly the rows stored, so approval binds to what will be sent.
create or replace function public.create_sms_campaign(
  p_actor            uuid,
  p_kind             text,
  p_audience         text,
  p_audience_params  jsonb,
  p_closure_id       uuid,
  p_message_template text,
  p_recipients       jsonb,     -- [{e164, country, body, segments, patient_id}]
  p_exclusions       jsonb
)
returns table (id uuid, reference text, recipient_count int, segment_total int,
               estimated_credits numeric, snapshot_sha256 text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_role public.role_name := public.app_role_of(p_actor);
  v_settings public.messaging_settings%rowtype;
  v_id uuid;
  v_ref text;
  v_count int; v_segments int; v_credits numeric; v_hash text;
begin
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  -- Pasted numbers are doctor-only: no arbitrary-number broadcasts by staff.
  if p_audience = 'selected_numbers' and v_role is distinct from 'doctor' then
    raise exception 'only the doctor may message pasted numbers' using errcode = '42501';
  end if;
  select * into v_settings from public.messaging_settings where id = 1;
  if jsonb_array_length(coalesce(p_recipients, '[]'::jsonb)) > v_settings.max_campaign_recipients then
    raise exception 'too_many_recipients' using errcode = 'PT422';
  end if;
  if p_audience = 'selected_numbers' and jsonb_array_length(coalesce(p_recipients, '[]'::jsonb)) > 50 then
    raise exception 'pasted numbers are limited to 50' using errcode = 'PT422';
  end if;

  if exists (select 1 from jsonb_array_elements(coalesce(p_recipients, '[]'::jsonb)) x
              where not (v_settings.credit_rates ? (x ->> 'country'))) then
    raise exception 'unsupported destination country in snapshot' using errcode = '22023';
  end if;

  insert into public.sms_campaigns (kind, audience, audience_params, closure_id, message_template,
                                    exclusions, created_by)
  values (p_kind, p_audience, coalesce(p_audience_params, '{}'::jsonb), p_closure_id, p_message_template,
          coalesce(p_exclusions, '{}'::jsonb), p_actor)
  returning sms_campaigns.id, sms_campaigns.reference into v_id, v_ref;

  insert into public.sms_dispatches (campaign_id, purpose, dedupe_key, recipient_e164, country, body,
                                     segments, estimated_credits, status, patient_id)
  select v_id, 'campaign', 'campaign:' || v_id || ':' || (x ->> 'e164'), x ->> 'e164', x ->> 'country',
         x ->> 'body', (x ->> 'segments')::int,
         (x ->> 'segments')::int * (v_settings.credit_rates ->> (x ->> 'country'))::numeric,
         'draft', nullif(x ->> 'patient_id', '')::uuid
    from jsonb_array_elements(coalesce(p_recipients, '[]'::jsonb)) x;

  select count(*), coalesce(sum(d.segments), 0), coalesce(sum(d.estimated_credits), 0),
         encode(extensions.digest(coalesce(string_agg(d.recipient_e164 || E'\t' || d.body, E'\n'
                                                     order by d.recipient_e164), ''), 'sha256'), 'hex')
    into v_count, v_segments, v_credits, v_hash
    from public.sms_dispatches d where d.campaign_id = v_id;

  update public.sms_campaigns c set recipient_count = v_count, segment_total = v_segments,
         estimated_credits = v_credits, snapshot_sha256 = v_hash
   where c.id = v_id;

  perform public.enqueue_record_mutation_audit(p_actor, v_role, 'sms_campaign_created', 'sms_campaign', v_id, null,
    jsonb_build_object('reference', v_ref, 'kind', p_kind, 'audience', p_audience, 'recipients', v_count,
                       'segments', v_segments, 'estimated_credits', v_credits::text, 'exclusions', p_exclusions));

  return query select v_id, v_ref, v_count, v_segments, v_credits, v_hash;
end;
$$;
revoke all on function public.create_sms_campaign(uuid, text, text, jsonb, uuid, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_sms_campaign(uuid, text, text, jsonb, uuid, text, jsonb, jsonb)
  to service_role;

-- Approval binds to the exact snapshot, counts and estimate the approver saw.
-- Doctor only. The database recomputes the hash; any difference refuses.
create or replace function public.approve_sms_campaign(
  p_campaign_id uuid, p_snapshot_sha256 text, p_recipient_count int,
  p_segment_total int, p_estimated_credits numeric, p_scheduled_for timestamptz
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
  c public.sms_campaigns%rowtype;
  v_settings public.messaging_settings%rowtype;
  v_hash text; v_count int; v_segments int; v_credits numeric;
  v_when timestamptz := greatest(coalesce(p_scheduled_for, now()), now());
  a record;
begin
  if v_actor is null or v_role is distinct from 'doctor' then
    raise exception 'campaign approval is restricted to the doctor' using errcode = '42501';
  end if;
  select * into c from public.sms_campaigns where id = p_campaign_id for update;
  if not found then raise exception 'campaign not found' using errcode = 'PT404'; end if;
  if c.status <> 'draft' then raise exception 'campaign is already %', c.status using errcode = 'PT409'; end if;
  if v_when > now() + interval '90 days' then
    raise exception 'schedule within 90 days' using errcode = '22023';
  end if;
  -- A campaign is sent within one practice day. Starting by 18:00 leaves the
  -- worker six hours to finish before the day's window closes.
  if (v_when at time zone 'Africa/Johannesburg')::time > time '18:00' then
    raise exception 'campaign_starts_too_late' using errcode = '22023';
  end if;

  select count(*), coalesce(sum(d.segments), 0), coalesce(sum(d.estimated_credits), 0),
         encode(extensions.digest(coalesce(string_agg(d.recipient_e164 || E'\t' || d.body, E'\n'
                                                     order by d.recipient_e164), ''), 'sha256'), 'hex')
    into v_count, v_segments, v_credits, v_hash
    from public.sms_dispatches d where d.campaign_id = c.id and d.status = 'draft';

  if v_hash is distinct from c.snapshot_sha256 or v_hash is distinct from p_snapshot_sha256
     or v_count <> p_recipient_count or v_segments <> p_segment_total or v_credits <> p_estimated_credits then
    raise exception 'campaign_changed' using errcode = 'PT409';
  end if;
  if v_count = 0 then raise exception 'no recipients' using errcode = 'PT422'; end if;

  select * into v_settings from public.messaging_settings where id = 1;
  if v_credits > v_settings.max_campaign_credits then
    raise exception 'campaign_over_spend_limit' using errcode = 'PT422';
  end if;
  -- The worker spends at most daily_credit_limit a day. A larger campaign
  -- would trickle out over several days (a closure notice arriving late), so
  -- it is refused until the doctor raises the daily limit.
  if v_credits > v_settings.daily_credit_limit then
    raise exception 'campaign_over_daily_limit' using errcode = 'PT422';
  end if;
  -- It must also fit in what is left of its day and month once spending so
  -- far, other approved campaigns, queued and claimed messages and the room
  -- kept for service messages are counted. Serialised with the claim lock so
  -- two approvals cannot both take the same remaining allowance.
  perform pg_advisory_xact_lock(hashtext('sms-budget'));
  select * into a from public.sms_campaign_allowance(v_when);
  if a.day_committed + a.day_reserve + v_credits > a.daily_limit then
    raise exception 'campaign_over_daily_allowance' using errcode = 'PT422',
      detail = json_build_object('limit', a.daily_limit, 'committed', a.day_committed,
                                 'reserve', a.day_reserve, 'campaign', v_credits)::text;
  end if;
  if a.month_committed + a.month_reserve + v_credits > a.monthly_limit then
    raise exception 'campaign_over_monthly_allowance' using errcode = 'PT422',
      detail = json_build_object('limit', a.monthly_limit, 'committed', a.month_committed,
                                 'reserve', a.month_reserve, 'campaign', v_credits)::text;
  end if;

  update public.sms_campaigns set status = 'scheduled', scheduled_for = v_when,
         approved_by = v_actor, approved_at = now(), approved_snapshot_sha256 = v_hash
   where id = c.id;
  update public.sms_dispatches set status = 'queued', send_after = v_when, send_before = a.day_end, updated_at = now()
   where campaign_id = c.id and status = 'draft';

  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'sms_campaign_approved', 'sms_campaign', c.id, null,
    jsonb_build_object('reference', c.reference, 'recipients', v_count, 'segments', v_segments,
                       'estimated_credits', v_credits::text, 'snapshot_sha256', v_hash,
                       'scheduled_for', v_when));
  return 'scheduled';
end;
$$;
revoke all on function public.approve_sms_campaign(uuid, text, int, int, numeric, timestamptz) from public, anon, service_role;
grant execute on function public.approve_sms_campaign(uuid, text, int, int, numeric, timestamptz) to authenticated;

create or replace function public.cancel_sms_campaign(p_campaign_id uuid)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
  c public.sms_campaigns%rowtype;
  v_n int;
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'restricted to staff and doctor' using errcode = '42501';
  end if;
  select * into c from public.sms_campaigns where id = p_campaign_id for update;
  if not found then raise exception 'campaign not found' using errcode = 'PT404'; end if;
  if c.status in ('completed', 'cancelled') then
    raise exception 'campaign is already %', c.status using errcode = 'PT409';
  end if;
  update public.sms_campaigns set status = 'cancelled', cancelled_by = v_actor, cancelled_at = now() where id = c.id;
  -- Messages already claimed are in flight and finish; the rest never go out.
  with x as (
    update public.sms_dispatches set status = 'cancelled', final_at = now(), updated_at = now()
     where campaign_id = c.id and status in ('draft', 'queued') returning 1)
  select count(*) into v_n from x;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'sms_campaign_cancelled', 'sms_campaign', c.id, null,
    jsonb_build_object('reference', c.reference, 'previous_status', c.status, 'messages_cancelled', v_n));
  return v_n;
end;
$$;
revoke all on function public.cancel_sms_campaign(uuid) from public, anon, service_role;
grant execute on function public.cancel_sms_campaign(uuid) to authenticated;

-- Manual review queue (dead letter): the doctor decides what happened.
create or replace function public.resolve_sms_dispatch(p_dispatch_id uuid, p_resolution text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.role_name := public.current_app_role();
  d public.sms_dispatches%rowtype;
begin
  if v_actor is null or v_role is distinct from 'doctor' then
    raise exception 'restricted to the doctor' using errcode = '42501';
  end if;
  if p_resolution not in ('requeue', 'mark_failed') then
    raise exception 'resolution must be requeue or mark_failed' using errcode = '22023';
  end if;
  select * into d from public.sms_dispatches where id = p_dispatch_id for update;
  if not found or d.status <> 'needs_review' then
    raise exception 'message is not waiting for review' using errcode = 'PT409';
  end if;
  if p_resolution = 'requeue' then
    update public.sms_dispatches set status = 'queued', send_after = now(), max_attempts = least(d.attempts + 1, 5),
      reconcile_checks = 0, claimed_at = null, updated_at = now() where id = d.id;
  else
    update public.sms_dispatches set status = 'failed', final_at = now(), last_error = 'resolved_failed',
      updated_at = now() where id = d.id;
  end if;
  perform public.enqueue_record_mutation_audit(v_actor, v_role, 'sms_dispatch_resolved', 'sms_dispatch', d.id,
    d.patient_id, jsonb_build_object('resolution', p_resolution, 'purpose', d.purpose));
end;
$$;
revoke all on function public.resolve_sms_dispatch(uuid, text) from public, anon, service_role;
grant execute on function public.resolve_sms_dispatch(uuid, text) to authenticated;

-- ── Automation inputs ───────────────────────────────────────────────────────
-- Patients whose birthday is p_date (practice time), opted in, active, with a
-- verified DOB. 29 February birthdays follow the configured policy in other
-- years. A minor (flagged, or under 18 by date of birth) is wished only
-- through a verified, unrevoked parent or legal guardian contact
-- (patient_sms_guardians) and only under the 'guardian' policy; the number on
-- the minor's own file is never used. Dependants are not patient files and
-- are not included.
create or replace function public.due_birthday_patients(p_date date)
returns table (patient_id uuid, first_names text, phone text, is_minor boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with s as (select * from public.messaging_settings where id = 1),
  leap as (
    -- In a non-leap year, 29 February birthdays are celebrated on 28 February
    -- or 1 March, as configured.
    select (extract(day from make_date(extract(year from p_date)::int, 3, 1) - 1) = 28)
           and ((s.birthday_leap_policy = 'feb28' and extract(month from p_date) = 2 and extract(day from p_date) = 28)
             or (s.birthday_leap_policy = 'mar1' and extract(month from p_date) = 3 and extract(day from p_date) = 1))
           as celebrate_feb29
      from s
  )
  select p.id, p.first_names,
         case when public.patient_is_minor(p.is_minor, p.date_of_birth, p_date) then g.phone_e164 else p.phone end,
         public.patient_is_minor(p.is_minor, p.date_of_birth, p_date)
    from public.patients p
    join public.patient_communication_preferences c on c.patient_id = p.id and c.sms_birthday
    left join public.patient_sms_guardians g on g.patient_id = p.id and g.revoked_at is null
   cross join s cross join leap
   where p.status = 'active' and p.archived_at is null and p.date_of_birth is not null
     and (not public.patient_is_minor(p.is_minor, p.date_of_birth, p_date)
          or (s.birthday_minor_policy = 'guardian' and g.patient_id is not null))
     and (
       (extract(month from p.date_of_birth) = extract(month from p_date)
        and extract(day from p.date_of_birth) = extract(day from p_date))
       or (leap.celebrate_feb29
           and extract(month from p.date_of_birth) = 2 and extract(day from p.date_of_birth) = 29)
     );
$$;
revoke all on function public.due_birthday_patients(date) from public, anon, authenticated;
grant execute on function public.due_birthday_patients(date) to service_role;

-- Patients and their numbers for announcements, with effective preferences.
-- Paged by id (unique, stable) so nothing is skipped or repeated.
create or replace function public.announcement_recipients(p_after uuid, p_limit int)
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
     and (p_after is null or p.id > p_after)
   order by p.id
   limit greatest(1, least(p_limit, 1000));
$$;
revoke all on function public.announcement_recipients(uuid, int) from public, anon, authenticated;
grant execute on function public.announcement_recipients(uuid, int) to service_role;

-- Housekeeping for the rate limiter.
create or replace function public.prune_rate_limits()
returns int language sql security definer set search_path = '' as $$
  with x as (delete from public.api_rate_limits where window_start < now() - interval '2 days' returning 1)
  select count(*)::int from x;
$$;
revoke all on function public.prune_rate_limits() from public, anon, authenticated;
grant execute on function public.prune_rate_limits() to service_role;

commit;
