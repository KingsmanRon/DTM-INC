-- 20261208090300_native_referrals.sql — DTM's own referral model
-- (docs/hardening/02-adr-native-referrals.md).
--
-- One source-neutral inbox for every referral: phoned, emailed or handed in at
-- reception, submitted by a referring practice through a scoped invitation, or
-- delivered by the optional ACCESS adapter. Two separate states:
--   status       received → under_review → awaiting_information → accepted
--                → appointment_booked → completed, or declined
--   link_status  unlinked → awaiting_onboarding → linked
-- Linking to a patient file waits for in-person onboarding (Section G consent)
-- and never blocks accepting the referral or booking the first appointment.
--
-- Every change goes through the SECURITY DEFINER functions below, records a
-- referral_events row (append-only) and enqueues an audit event in the same
-- transaction. Nobody writes these tables directly.
--
-- Documents live in the private patient-documents bucket under
-- referrals/<referral id>/, are registered only after the server has measured
-- them (size, sha256, magic bytes), and are covered by the off-site backup
-- before any patient file exists. Documents from an external referrer start
-- quarantined until reception releases them.
--
-- ACCESS: every existing access_referral_inbox row is backfilled (history kept,
-- nothing deleted); new ACCESS deliveries also create the canonical row, and
-- read-back reports the canonical status. The ACCESS-only accept/decline
-- functions are withdrawn from reception in 20261208090400.
--
-- Depends on 20261208090000 (audit action values) and 20261208090200.

begin;

do $$ begin
  if not exists (select 1 from pg_type where typname = 'referral_status') then
    create type public.referral_status as enum
      ('received', 'under_review', 'awaiting_information', 'accepted', 'declined',
       'appointment_booked', 'completed');
  end if;
  if not exists (select 1 from pg_type where typname = 'referral_link_status') then
    create type public.referral_link_status as enum ('unlinked', 'awaiting_onboarding', 'linked');
  end if;
  if not exists (select 1 from pg_type where typname = 'referral_source') then
    create type public.referral_source as enum
      ('reception_phone', 'reception_email', 'reception_in_person', 'referrer_intake', 'access');
  end if;
end $$;

-- ── Invitations ─────────────────────────────────────────────────────────────
-- A link reception sends to one referring practice. Only the sha256 of the
-- token is stored. Expires (at most 30 days), limited uses, revocable.
create table if not exists public.referrer_invitations (
  id               uuid primary key default gen_random_uuid(),
  token_sha256     text not null unique check (token_sha256 ~ '^[0-9a-f]{64}$'),
  referrer_name    text not null check (char_length(referrer_name) between 2 and 200),
  referrer_practice text check (referrer_practice is null or char_length(referrer_practice) <= 200),
  referrer_type    public.referrer_type not null default 'gp' check (referrer_type <> 'self'),
  referrer_email   text check (referrer_email is null or char_length(referrer_email) <= 254),
  referrer_phone   text check (referrer_phone is null or referrer_phone ~ '^\+[1-9][0-9]{7,14}$'),
  max_uses         int not null default 1 check (max_uses between 1 and 50),
  uses             int not null default 0 check (uses >= 0),
  expires_at       timestamptz not null,
  revoked_at       timestamptz,
  revoked_by       uuid references public.app_users(id),
  issued_by        uuid not null references public.app_users(id),
  created_at       timestamptz not null default now(),
  constraint referrer_invitations_uses check (uses <= max_uses),
  constraint referrer_invitations_expiry check (expires_at <= created_at + interval '30 days'),
  constraint referrer_invitations_revoked check ((revoked_at is null) = (revoked_by is null))
);

-- ── Referrals ───────────────────────────────────────────────────────────────
create sequence if not exists public.referral_reference_seq;

create table if not exists public.referrals (
  id                     uuid primary key default gen_random_uuid(),
  reference              text not null unique
                         default ('RF-' || lpad(nextval('public.referral_reference_seq')::text, 6, '0')),
  -- The reference the referral had before (ACCESS inbox "IN-000042").
  legacy_reference       text,
  legacy_access_inbox_id uuid unique references public.access_referral_inbox(id) on delete restrict,
  source                 public.referral_source not null,
  status                 public.referral_status not null default 'received',
  link_status            public.referral_link_status not null default 'unlinked',
  -- Who the referral is for: the minimum reception needs to find or onboard them.
  patient_given_name     text not null check (char_length(patient_given_name) between 1 and 200),
  patient_family_name    text not null check (char_length(patient_family_name) between 1 and 200),
  patient_date_of_birth  date check (patient_date_of_birth is null or patient_date_of_birth between date '1900-01-01' and date '2100-01-01'),
  patient_identifier     text check (patient_identifier is null or char_length(patient_identifier) between 1 and 100),
  patient_phone          text check (patient_phone is null or patient_phone ~ '^\+[1-9][0-9]{7,14}$'),
  patient_email          text check (patient_email is null or char_length(patient_email) <= 254),
  -- Who referred.
  referrer_type          public.referrer_type not null default 'gp',
  referrer_name          text not null check (char_length(referrer_name) between 1 and 200),
  referrer_practice      text check (referrer_practice is null or char_length(referrer_practice) <= 200),
  referrer_phone         text check (referrer_phone is null or char_length(referrer_phone) <= 40),
  referrer_email         text check (referrer_email is null or char_length(referrer_email) <= 254),
  -- Clinical: stays in DTM, never in an SMS.
  reason                 text check (reason is null or char_length(reason) <= 4000),
  requested_service      text check (requested_service is null or char_length(requested_service) <= 120),
  urgency                text not null default 'routine' check (urgency in ('routine', 'soon', 'urgent')),
  referral_date          date,
  -- Exactly one active file with the same ID/passport number, if any: a hint.
  suggested_patient_id   uuid references public.patients(id) on delete restrict,
  patient_id             uuid references public.patients(id) on delete restrict,
  patient_referral_id    uuid references public.patient_referrals(id) on delete restrict,
  appointment_id         uuid references public.appointments(id) on delete restrict,
  invitation_id          uuid references public.referrer_invitations(id) on delete restrict,
  information_request    text check (information_request is null or char_length(information_request) between 3 and 1000),
  decline_reason         text check (decline_reason is null or char_length(decline_reason) between 3 and 500),
  received_at            timestamptz not null default now(),
  created_by             uuid references public.app_users(id),
  status_changed_at      timestamptz not null default now(),
  status_changed_by      uuid references public.app_users(id),
  constraint referrals_link_shape check (
       (link_status = 'linked') = (patient_id is not null and patient_referral_id is not null)),
  constraint referrals_declined_shape check ((status = 'declined') = (decline_reason is not null)),
  constraint referrals_booked_shape check (status <> 'appointment_booked' or appointment_id is not null),
  constraint referrals_info_shape check (status <> 'awaiting_information' or information_request is not null),
  constraint referrals_intake_shape check ((source = 'referrer_intake') = (invitation_id is not null)),
  constraint referrals_access_shape check (source <> 'access' or legacy_access_inbox_id is not null)
);

create index if not exists referrals_status_idx on public.referrals (status, received_at desc);
create index if not exists referrals_patient_idx on public.referrals (patient_id) where patient_id is not null;
create index if not exists referrals_identifier_idx on public.referrals (upper(patient_identifier))
  where patient_identifier is not null;

comment on table public.referrals is
  'Every referral, whatever its source. Written only by the referral functions; history in referral_events.';

alter table public.appointments
  add column if not exists referral_id uuid references public.referrals(id) on delete restrict;

-- Append-only history: who did what, when.
create table if not exists public.referral_events (
  id          bigint generated always as identity primary key,
  referral_id uuid not null references public.referrals(id) on delete restrict,
  at          timestamptz not null default now(),
  actor_id    uuid references public.app_users(id),
  actor_kind  text not null check (actor_kind in ('staff', 'referrer', 'access', 'system')),
  event       text not null check (event in
                ('created', 'imported', 'status_change', 'linked', 'awaiting_onboarding',
                 'appointment_booked', 'appointment_cancelled', 'document_added', 'document_released',
                 'document_rejected')),
  from_status public.referral_status,
  to_status   public.referral_status,
  note        text check (note is null or char_length(note) <= 1000)
);
create index if not exists referral_events_referral_idx on public.referral_events (referral_id, at);

create or replace function public.referral_events_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'referral history is append-only' using errcode = '42501';
end;
$$;
revoke all on function public.referral_events_append_only() from public, anon, authenticated, service_role;
drop trigger if exists referral_events_append_only on public.referral_events;
create trigger referral_events_append_only
  before update or delete on public.referral_events
  for each row execute function public.referral_events_append_only();

-- ── Documents ───────────────────────────────────────────────────────────────
create table if not exists public.referral_documents (
  id                uuid primary key default gen_random_uuid(),
  referral_id       uuid not null references public.referrals(id) on delete restrict,
  storage_key       text not null unique,
  original_filename text not null check (char_length(original_filename) between 1 and 300),
  mime_type         text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp')),
  file_size         bigint not null check (file_size between 1 and 10485760),
  sha256_hash       text not null check (sha256_hash ~ '^[0-9a-f]{64}$'),
  -- quarantined: from an external referrer, not yet looked at by reception.
  status            text not null check (status in ('quarantined', 'released', 'rejected')),
  uploaded_via      text not null check (uploaded_via in ('reception', 'referrer_intake')),
  uploaded_by       uuid references public.app_users(id),
  invitation_id     uuid references public.referrer_invitations(id),
  uploaded_at       timestamptz not null default now(),
  reviewed_at       timestamptz,
  reviewed_by       uuid references public.app_users(id),
  constraint referral_documents_key check (storage_key like 'referrals/' || referral_id::text || '/%'),
  constraint referral_documents_uploader check (
       (uploaded_via = 'reception' and uploaded_by is not null and invitation_id is null)
    or (uploaded_via = 'referrer_intake' and uploaded_by is null and invitation_id is not null))
);
create index if not exists referral_documents_referral_idx on public.referral_documents (referral_id);

create table if not exists public.referral_upload_intents (
  id                uuid primary key default gen_random_uuid(),
  referral_id       uuid not null references public.referrals(id) on delete restrict,
  actor_user_id     uuid references public.app_users(id),
  invitation_id     uuid references public.referrer_invitations(id),
  storage_key       text not null unique,
  original_filename text not null check (char_length(original_filename) between 1 and 300),
  mime_type         text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp')),
  declared_size     bigint not null check (declared_size between 1 and 10485760),
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null default (now() + interval '1 hour'),
  document_id       uuid unique references public.referral_documents(id) on delete restrict,
  constraint referral_upload_intents_actor check ((actor_user_id is null) <> (invitation_id is null)),
  constraint referral_upload_intents_key check (storage_key like 'referrals/' || referral_id::text || '/%')
);

-- ── RLS and grants ──────────────────────────────────────────────────────────
alter table public.referrals               enable row level security;
alter table public.referral_events         enable row level security;
alter table public.referral_documents      enable row level security;
alter table public.referrer_invitations    enable row level security;
alter table public.referral_upload_intents enable row level security;

drop policy if exists referrals_clinical_read on public.referrals;
create policy referrals_clinical_read on public.referrals for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));
drop policy if exists referral_events_clinical_read on public.referral_events;
create policy referral_events_clinical_read on public.referral_events for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));
drop policy if exists referral_documents_clinical_read on public.referral_documents;
create policy referral_documents_clinical_read on public.referral_documents for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));
drop policy if exists referrer_invitations_clinical_read on public.referrer_invitations;
create policy referrer_invitations_clinical_read on public.referrer_invitations for select to authenticated
  using ((select public.current_app_role()) in ('doctor'::public.role_name, 'staff'::public.role_name));

revoke all on public.referrals, public.referral_events, public.referral_documents,
              public.referrer_invitations, public.referral_upload_intents
  from public, anon, authenticated, service_role;
grant select on public.referrals, public.referral_events, public.referral_documents to authenticated;
-- The token hash is useless without the token, but there is no reason to show it.
grant select (id, referrer_name, referrer_practice, referrer_type, referrer_email, referrer_phone,
              max_uses, uses, expires_at, revoked_at, revoked_by, issued_by, created_at)
  on public.referrer_invitations to authenticated;
-- The backup job (service role) reads documents to copy them off-site.
grant select on public.referral_documents to service_role;
revoke all on sequence public.referral_reference_seq from public, anon, authenticated, service_role;

-- ── Helpers (internal) ──────────────────────────────────────────────────────
create or replace function public.referral_suggest_patient(p_identifier text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when count(*) = 1 then (array_agg(p.id))[1] end
    from public.patients p
   where p_identifier is not null
     and upper(btrim(p.id_number)) = upper(btrim(p_identifier))
     and p.status = 'active';
$$;
revoke all on function public.referral_suggest_patient(text) from public, anon, authenticated, service_role;

create or replace function public.referral_require_staff()
returns table (actor uuid, role public.role_name)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_role  public.role_name := public.app_role_of(auth.uid());
begin
  if v_actor is null or v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'referrals are restricted to staff and doctor' using errcode = '42501';
  end if;
  return query select v_actor, v_role;
end;
$$;
revoke all on function public.referral_require_staff() from public, anon, authenticated, service_role;

-- Insert a referral from validated jsonb. Shared by reception capture,
-- referrer intake and ACCESS.
create or replace function public.referral_insert(
  p_source        public.referral_source,
  p_fields        jsonb,
  p_created_by    uuid,
  p_invitation_id uuid,
  p_legacy_inbox  uuid,
  p_legacy_ref    text,
  p_received_at   timestamptz
)
returns public.referrals
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.referrals%rowtype;
  v_identifier text := nullif(upper(btrim(p_fields ->> 'patient_identifier')), '');
begin
  insert into public.referrals (
    source, legacy_access_inbox_id, legacy_reference,
    patient_given_name, patient_family_name, patient_date_of_birth, patient_identifier,
    patient_phone, patient_email,
    referrer_type, referrer_name, referrer_practice, referrer_phone, referrer_email,
    reason, requested_service, urgency, referral_date,
    suggested_patient_id, invitation_id, received_at, created_by, status_changed_by
  ) values (
    p_source, p_legacy_inbox, p_legacy_ref,
    btrim(p_fields ->> 'patient_given_name'), btrim(p_fields ->> 'patient_family_name'),
    nullif(p_fields ->> 'patient_date_of_birth', '')::date, v_identifier,
    nullif(btrim(p_fields ->> 'patient_phone'), ''), nullif(lower(btrim(p_fields ->> 'patient_email')), ''),
    coalesce(nullif(p_fields ->> 'referrer_type', '')::public.referrer_type, 'gp'),
    btrim(p_fields ->> 'referrer_name'), nullif(btrim(p_fields ->> 'referrer_practice'), ''),
    nullif(btrim(p_fields ->> 'referrer_phone'), ''), nullif(lower(btrim(p_fields ->> 'referrer_email')), ''),
    nullif(btrim(p_fields ->> 'reason'), ''), nullif(btrim(p_fields ->> 'requested_service'), ''),
    coalesce(nullif(p_fields ->> 'urgency', ''), 'routine'), nullif(p_fields ->> 'referral_date', '')::date,
    public.referral_suggest_patient(v_identifier), p_invitation_id, coalesce(p_received_at, now()),
    p_created_by, p_created_by
  )
  returning * into v_row;
  return v_row;
end;
$$;
revoke all on function public.referral_insert(public.referral_source, jsonb, uuid, uuid, uuid, text, timestamptz)
  from public, anon, authenticated, service_role;

-- ── Reception capture (doctor + staff) ──────────────────────────────────────
create or replace function public.create_referral(p_source public.referral_source, p_fields jsonb)
returns table (id uuid, reference text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  s   record;
  v_row public.referrals%rowtype;
begin
  select * into s from public.referral_require_staff();
  if p_source not in ('reception_phone', 'reception_email', 'reception_in_person') then
    raise exception 'reception can record phone, email or in-person referrals only' using errcode = '22023';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'referral details are required' using errcode = '22023';
  end if;
  v_row := public.referral_insert(p_source, p_fields, s.actor, null, null, null, now());
  insert into public.referral_events (referral_id, actor_id, actor_kind, event, to_status)
  values (v_row.id, s.actor, 'staff', 'created', v_row.status);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_created', 'referral', v_row.id,
    null, jsonb_build_object('reference', v_row.reference, 'source', p_source));
  return query select v_row.id, v_row.reference;
end;
$$;
revoke all on function public.create_referral(public.referral_source, jsonb) from public, anon, service_role;
grant execute on function public.create_referral(public.referral_source, jsonb) to authenticated;

-- Reception opened a referral: the access trail for POPIA.
create or replace function public.record_referral_view(p_referral_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s record;
begin
  select * into s from public.referral_require_staff();
  if not exists (select 1 from public.referrals r where r.id = p_referral_id) then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_view', 'referral', p_referral_id,
    (select r.patient_id from public.referrals r where r.id = p_referral_id), '{}'::jsonb);
end;
$$;
revoke all on function public.record_referral_view(uuid) from public, anon, service_role;
grant execute on function public.record_referral_view(uuid) to authenticated;

-- ── Workflow ────────────────────────────────────────────────────────────────
-- The only transitions a person may make. appointment_booked is reached only
-- through book_referral_appointment, and left (back to accepted) only by
-- cancelling that appointment.
create or replace function public.referral_transition_allowed(
  p_from public.referral_status,
  p_to   public.referral_status
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select (p_from, p_to) in (
    ('received'::public.referral_status,             'under_review'::public.referral_status),
    ('received',             'awaiting_information'),
    ('received',             'accepted'),
    ('received',             'declined'),
    ('under_review',         'awaiting_information'),
    ('under_review',         'accepted'),
    ('under_review',         'declined'),
    ('awaiting_information', 'under_review'),
    ('awaiting_information', 'accepted'),
    ('awaiting_information', 'declined'),
    ('accepted',             'completed'),
    ('appointment_booked',   'completed')
  );
$$;
revoke all on function public.referral_transition_allowed(public.referral_status, public.referral_status)
  from public, anon;
grant execute on function public.referral_transition_allowed(public.referral_status, public.referral_status)
  to authenticated, service_role;

create or replace function public.transition_referral(
  p_referral_id uuid,
  p_to          public.referral_status,
  p_note        text
)
returns table (id uuid, reference text, status public.referral_status)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  s      record;
  v_row  public.referrals%rowtype;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  select * into s from public.referral_require_staff();
  select * into v_row from public.referrals r where r.id = p_referral_id for update;
  if not found then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  if p_to = 'appointment_booked' or not public.referral_transition_allowed(v_row.status, p_to) then
    raise exception 'a referral that is % cannot become %', v_row.status, p_to using errcode = 'PT409';
  end if;
  if p_to = 'declined' and (v_note is null or char_length(v_note) not between 3 and 500) then
    raise exception 'a reason of 3 to 500 characters is required' using errcode = '22023';
  end if;
  if p_to = 'awaiting_information' and (v_note is null or char_length(v_note) not between 3 and 1000) then
    raise exception 'say what information is needed (3 to 1000 characters)' using errcode = '22023';
  end if;
  if v_note is not null and char_length(v_note) > 1000 then
    raise exception 'the note is limited to 1000 characters' using errcode = '22023';
  end if;

  update public.referrals r
     set status = p_to,
         decline_reason = case when p_to = 'declined' then v_note end,
         information_request = case when p_to = 'awaiting_information' then v_note else r.information_request end,
         status_changed_at = now(), status_changed_by = s.actor
   where r.id = v_row.id;

  insert into public.referral_events (referral_id, actor_id, actor_kind, event, from_status, to_status, note)
  values (v_row.id, s.actor, 'staff', 'status_change', v_row.status, p_to, v_note);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_status_change', 'referral', v_row.id,
    v_row.patient_id, jsonb_build_object('from', v_row.status, 'to', p_to));
  return query select v_row.id, v_row.reference, p_to;
end;
$$;
revoke all on function public.transition_referral(uuid, public.referral_status, text) from public, anon, service_role;
grant execute on function public.transition_referral(uuid, public.referral_status, text) to authenticated;

-- ── Matching and linking ────────────────────────────────────────────────────
-- Candidate files for reception to choose from, with the reasons they match.
-- Never links anything by itself.
create or replace function public.referral_patient_candidates(p_referral_id uuid)
returns table (
  patient_id  uuid,
  file_number text,
  first_names text,
  surname     text,
  date_of_birth date,
  reasons     text[]
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  s     record;
  v_ref public.referrals%rowtype;
begin
  select * into s from public.referral_require_staff();
  select * into v_ref from public.referrals r where r.id = p_referral_id;
  if not found then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  return query
    with m as (
      select p.id, 'identifier'::text as why from public.patients p
       where v_ref.patient_identifier is not null and p.status = 'active'
         and upper(btrim(p.id_number)) = v_ref.patient_identifier
      union all
      select p.id, 'name_and_date_of_birth' from public.patients p
       where v_ref.patient_date_of_birth is not null and p.status = 'active'
         and p.date_of_birth = v_ref.patient_date_of_birth
         and lower(btrim(p.surname)) = lower(v_ref.patient_family_name)
      union all
      select p.id, 'phone' from public.patients p
       where v_ref.patient_phone is not null and p.status = 'active'
         and regexp_replace(p.phone, '[^0-9]', '', 'g') in
             (substr(v_ref.patient_phone, 2), '0' || substr(v_ref.patient_phone, 4))
    )
    select p.id, p.file_number, p.first_names, p.surname, p.date_of_birth, array_agg(distinct m.why order by m.why)
      from m join public.patients p on p.id = m.id
     group by p.id, p.file_number, p.first_names, p.surname, p.date_of_birth
     order by count(distinct m.why) desc, p.surname
     limit 10;
end;
$$;
revoke all on function public.referral_patient_candidates(uuid) from public, anon, service_role;
grant execute on function public.referral_patient_candidates(uuid) to authenticated;

-- Reception confirms the file. Records the referral on the patient
-- (patient_referrals) in the same transaction.
create or replace function public.link_referral_patient(p_referral_id uuid, p_patient_id uuid)
returns table (id uuid, patient_referral_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  s       record;
  v_row   public.referrals%rowtype;
  v_pr_id uuid;
  v_notes text;
begin
  select * into s from public.referral_require_staff();
  select * into v_row from public.referrals r where r.id = p_referral_id for update;
  if not found then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  if v_row.status = 'declined' then
    raise exception 'a declined referral cannot be linked' using errcode = 'PT409';
  end if;
  if v_row.link_status = 'linked' then
    raise exception 'referral is already linked to a patient file' using errcode = 'PT409';
  end if;
  if not exists (select 1 from public.patients p where p.id = p_patient_id and p.status = 'active') then
    raise exception 'patient not found or archived' using errcode = 'PT404';
  end if;

  v_notes := concat_ws(E'\n',
    format('Referral %s (%s).', v_row.reference, v_row.source),
    case when v_row.requested_service is not null then 'Requested service: ' || v_row.requested_service end,
    case when v_row.reason is not null then 'Reason: ' || v_row.reason end);
  insert into public.patient_referrals (patient_id, referrer_type, referrer_name, referrer_phone,
    referral_notes, created_by, updated_by)
  values (p_patient_id, case when v_row.referrer_type = 'self' then 'other' else v_row.referrer_type end,
    v_row.referrer_name, v_row.referrer_phone, v_notes, s.actor, s.actor)
  returning patient_referrals.id into v_pr_id;

  update public.referrals r
     set patient_id = p_patient_id, patient_referral_id = v_pr_id, link_status = 'linked'
   where r.id = v_row.id;
  update public.appointments a set patient_id = p_patient_id
   where a.referral_id = v_row.id and a.patient_id is null;

  insert into public.referral_events (referral_id, actor_id, actor_kind, event, from_status, to_status)
  values (v_row.id, s.actor, 'staff', 'linked', v_row.status, v_row.status);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_patient_linked', 'referral', v_row.id,
    p_patient_id, jsonb_build_object('reference', v_row.reference, 'patient_referral_id', v_pr_id));
  return query select v_row.id, v_pr_id;
end;
$$;
revoke all on function public.link_referral_patient(uuid, uuid) from public, anon, service_role;
grant execute on function public.link_referral_patient(uuid, uuid) to authenticated;

-- No file yet: the patient is onboarded in person at the first visit.
create or replace function public.mark_referral_awaiting_onboarding(p_referral_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s     record;
  v_row public.referrals%rowtype;
begin
  select * into s from public.referral_require_staff();
  select * into v_row from public.referrals r where r.id = p_referral_id for update;
  if not found then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  if v_row.link_status <> 'unlinked' or v_row.status = 'declined' then
    raise exception 'referral is already % ', v_row.link_status using errcode = 'PT409';
  end if;
  update public.referrals r set link_status = 'awaiting_onboarding' where r.id = v_row.id;
  insert into public.referral_events (referral_id, actor_id, actor_kind, event, from_status, to_status)
  values (v_row.id, s.actor, 'staff', 'awaiting_onboarding', v_row.status, v_row.status);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_patient_linked', 'referral', v_row.id,
    null, jsonb_build_object('reference', v_row.reference, 'link_status', 'awaiting_onboarding'));
end;
$$;
revoke all on function public.mark_referral_awaiting_onboarding(uuid) from public, anon, service_role;
grant execute on function public.mark_referral_awaiting_onboarding(uuid) to authenticated;

-- ── Booking from a referral ─────────────────────────────────────────────────
-- An accepted referral gets its first appointment. Same rules as reception
-- booking (staff_book_appointment); the referral moves to appointment_booked
-- in the same transaction.
create or replace function public.book_referral_appointment(
  p_referral_id         uuid,
  p_location_slug       text,
  p_type_slug           text,
  p_starts_at           timestamptz,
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
  s     record;
  v_ref public.referrals%rowtype;
  b     record;
begin
  select * into s from public.referral_require_staff();
  select * into v_ref from public.referrals r where r.id = p_referral_id for update;
  if not found then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;
  if v_ref.status <> 'accepted' then
    raise exception 'accept the referral before booking (it is %)', v_ref.status using errcode = 'PT409';
  end if;

  select * into b from public.staff_book_appointment(
    p_location_slug, p_type_slug, p_starts_at, v_ref.patient_id,
    v_ref.patient_given_name || ' ' || v_ref.patient_family_name,
    coalesce(p_patient_phone, v_ref.patient_phone), coalesce(p_patient_email, v_ref.patient_email),
    p_manage_token_sha256);

  update public.appointments a set referral_id = v_ref.id where a.id = b.id;
  update public.referrals r
     set status = 'appointment_booked', appointment_id = b.id,
         status_changed_at = now(), status_changed_by = s.actor
   where r.id = v_ref.id;
  insert into public.referral_events (referral_id, actor_id, actor_kind, event, from_status, to_status, note)
  values (v_ref.id, s.actor, 'staff', 'appointment_booked', v_ref.status, 'appointment_booked', b.reference);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_status_change', 'referral', v_ref.id,
    v_ref.patient_id, jsonb_build_object('from', v_ref.status, 'to', 'appointment_booked', 'appointment', b.reference));

  return query select b.id, b.reference, b.starts_at, b.ends_at, b.type_name, b.location_name,
    b.location_address, b.location_phone;
end;
$$;
revoke all on function public.book_referral_appointment(uuid, text, text, timestamptz, text, text, text)
  from public, anon, service_role;
grant execute on function public.book_referral_appointment(uuid, text, text, timestamptz, text, text, text)
  to authenticated;

-- A cancelled first appointment sends the referral back to accepted, so it
-- shows up again as needing a booking.
create or replace function public.appointments_sync_referral()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.referral_id is not null and new.status = 'cancelled' and old.status = 'booked' then
    update public.referrals r
       set status = 'accepted', appointment_id = null, status_changed_at = now()
     where r.id = new.referral_id and r.status = 'appointment_booked' and r.appointment_id = new.id;
    if found then
      insert into public.referral_events (referral_id, actor_kind, event, from_status, to_status, note)
      values (new.referral_id, 'system', 'appointment_cancelled', 'appointment_booked', 'accepted', new.reference);
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.appointments_sync_referral() from public, anon, authenticated, service_role;
drop trigger if exists appointments_sync_referral on public.appointments;
create trigger appointments_sync_referral
  after update of status on public.appointments
  for each row execute function public.appointments_sync_referral();

-- ── Invitations (doctor + staff issue; service role reads for the intake page)
create or replace function public.issue_referrer_invitation(
  p_token_sha256     text,
  p_referrer_name    text,
  p_referrer_practice text,
  p_referrer_type    public.referrer_type,
  p_referrer_email   text,
  p_referrer_phone   text,
  p_max_uses         int,
  p_valid_days       int
)
returns table (id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  s    record;
  v_id uuid;
  v_exp timestamptz;
begin
  select * into s from public.referral_require_staff();
  if p_valid_days is null or p_valid_days not between 1 and 30 then
    raise exception 'an invitation is valid for 1 to 30 days' using errcode = '22023';
  end if;
  insert into public.referrer_invitations (token_sha256, referrer_name, referrer_practice, referrer_type,
    referrer_email, referrer_phone, max_uses, expires_at, issued_by)
  values (p_token_sha256, btrim(p_referrer_name), nullif(btrim(coalesce(p_referrer_practice, '')), ''),
    coalesce(p_referrer_type, 'gp'), nullif(lower(btrim(coalesce(p_referrer_email, ''))), ''),
    nullif(btrim(coalesce(p_referrer_phone, '')), ''), coalesce(p_max_uses, 1),
    now() + make_interval(days => p_valid_days), s.actor)
  returning referrer_invitations.id, referrer_invitations.expires_at into v_id, v_exp;
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referrer_invitation_issued',
    'referrer_invitation', v_id, null,
    jsonb_build_object('max_uses', coalesce(p_max_uses, 1), 'valid_days', p_valid_days));
  return query select v_id, v_exp;
end;
$$;
revoke all on function public.issue_referrer_invitation(text, text, text, public.referrer_type, text, text, int, int)
  from public, anon, service_role;
grant execute on function public.issue_referrer_invitation(text, text, text, public.referrer_type, text, text, int, int)
  to authenticated;

create or replace function public.revoke_referrer_invitation(p_invitation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s record;
begin
  select * into s from public.referral_require_staff();
  update public.referrer_invitations i set revoked_at = now(), revoked_by = s.actor
   where i.id = p_invitation_id and i.revoked_at is null;
  if not found then
    raise exception 'invitation not found or already revoked' using errcode = 'PT404';
  end if;
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referrer_invitation_revoked',
    'referrer_invitation', p_invitation_id, null, '{}'::jsonb);
end;
$$;
revoke all on function public.revoke_referrer_invitation(uuid) from public, anon, service_role;
grant execute on function public.revoke_referrer_invitation(uuid) to authenticated;

-- What the intake page may show for a token: who it was issued to and
-- whether it can still be used. Nothing about any patient.
create or replace function public.read_referrer_invitation(p_token_sha256 text)
returns table (referrer_name text, referrer_practice text, expires_at timestamptz, uses_left int, usable boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select i.referrer_name, i.referrer_practice, i.expires_at, i.max_uses - i.uses,
         i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses
    from public.referrer_invitations i
   where i.token_sha256 = p_token_sha256;
$$;
revoke all on function public.read_referrer_invitation(text) from public, anon, authenticated;
grant execute on function public.read_referrer_invitation(text) to service_role;

-- The referrer submits. Consumes one use under a row lock.
create or replace function public.submit_referral_via_invitation(p_token_sha256 text, p_fields jsonb)
returns table (id uuid, reference text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_inv public.referrer_invitations%rowtype;
  v_row public.referrals%rowtype;
begin
  select * into v_inv from public.referrer_invitations i where i.token_sha256 = p_token_sha256 for update;
  if not found or v_inv.revoked_at is not null or v_inv.expires_at <= now() or v_inv.uses >= v_inv.max_uses then
    raise exception 'invitation_unusable' using errcode = 'PT403';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'referral details are required' using errcode = '22023';
  end if;
  update public.referrer_invitations i set uses = i.uses + 1 where i.id = v_inv.id;

  -- The referrer's identity comes from the invitation, not from the form.
  v_row := public.referral_insert('referrer_intake',
    p_fields || jsonb_build_object(
      'referrer_name', v_inv.referrer_name, 'referrer_practice', v_inv.referrer_practice,
      'referrer_type', v_inv.referrer_type, 'referrer_email', v_inv.referrer_email,
      'referrer_phone', v_inv.referrer_phone),
    null, v_inv.id, null, null, now());
  insert into public.referral_events (referral_id, actor_kind, event, to_status, note)
  values (v_row.id, 'referrer', 'created', v_row.status, 'via invitation');
  perform public.enqueue_record_mutation_audit(null, null, 'referral_created', 'referral', v_row.id, null,
    jsonb_build_object('reference', v_row.reference, 'source', 'referrer_intake', 'invitation_id', v_inv.id));
  return query select v_row.id, v_row.reference;
end;
$$;
revoke all on function public.submit_referral_via_invitation(text, jsonb) from public, anon, authenticated;
grant execute on function public.submit_referral_via_invitation(text, jsonb) to service_role;

-- ── Documents (service role, for a verified session or invitation) ──────────
-- Reception (p_actor_user_id) may attach to any non-declined referral. A
-- referrer (p_invitation_token_sha256) may attach only to the referral their
-- invitation created, within two hours of submitting, up to ten files.
create or replace function public.create_referral_upload_intent(
  p_referral_id              uuid,
  p_actor_user_id            uuid,
  p_invitation_token_sha256  text,
  p_filename                 text,
  p_mime                     text,
  p_size                     bigint
)
returns table (intent_id uuid, storage_key text, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_ref   public.referrals%rowtype;
  v_inv   uuid;
  v_role  public.role_name;
  v_key   text;
  v_count int;
  v_intent public.referral_upload_intents%rowtype;
begin
  if (p_actor_user_id is null) = (p_invitation_token_sha256 is null) then
    raise exception 'exactly one of user or invitation is required' using errcode = '22023';
  end if;
  select * into v_ref from public.referrals r where r.id = p_referral_id;
  if not found or v_ref.status = 'declined' then
    raise exception 'referral not found' using errcode = 'PT404';
  end if;

  if p_actor_user_id is not null then
    v_role := public.app_role_of(p_actor_user_id);
    if v_role is null or v_role not in ('doctor', 'staff') then
      raise exception 'not authorised' using errcode = '42501';
    end if;
  else
    select i.id into v_inv from public.referrer_invitations i
     where i.token_sha256 = p_invitation_token_sha256 and i.revoked_at is null;
    if v_inv is null or v_ref.invitation_id is distinct from v_inv
       or v_ref.received_at < now() - interval '2 hours' then
      raise exception 'not authorised' using errcode = '42501';
    end if;
  end if;

  select count(*) into v_count from public.referral_upload_intents u where u.referral_id = v_ref.id;
  if v_count >= 20 or (v_inv is not null and v_count >= 10) then
    raise exception 'too many files for this referral' using errcode = 'PT429';
  end if;

  v_key := 'referrals/' || v_ref.id || '/' || gen_random_uuid();
  insert into public.referral_upload_intents (referral_id, actor_user_id, invitation_id, storage_key,
    original_filename, mime_type, declared_size)
  values (v_ref.id, p_actor_user_id, v_inv, v_key, btrim(p_filename), p_mime, p_size)
  returning * into v_intent;
  return query select v_intent.id, v_intent.storage_key, v_intent.expires_at;
end;
$$;
revoke all on function public.create_referral_upload_intent(uuid, uuid, text, text, text, bigint)
  from public, anon, authenticated;
grant execute on function public.create_referral_upload_intent(uuid, uuid, text, text, text, bigint)
  to service_role;

-- Register the object once the server has downloaded it and measured size,
-- sha256 and magic bytes. Referrer uploads start quarantined.
create or replace function public.finalize_referral_document(
  p_intent_id               uuid,
  p_actor_user_id           uuid,
  p_invitation_token_sha256 text,
  p_storage_key             text,
  p_file_size               bigint,
  p_sha256                  text,
  p_mime                    text
)
returns table (document_id uuid, status text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_intent public.referral_upload_intents%rowtype;
  v_inv    uuid;
  v_role   public.role_name;
  v_doc    public.referral_documents%rowtype;
begin
  select * into v_intent from public.referral_upload_intents u where u.id = p_intent_id for update;
  if not found then
    raise exception 'upload intent not found' using errcode = 'PT404';
  end if;
  if p_actor_user_id is not null then
    v_role := public.app_role_of(p_actor_user_id);
    if v_intent.actor_user_id is distinct from p_actor_user_id
       or v_role is null or v_role not in ('doctor', 'staff') then
      raise exception 'upload intent not found' using errcode = 'PT404';
    end if;
  else
    select i.id into v_inv from public.referrer_invitations i where i.token_sha256 = p_invitation_token_sha256;
    if v_inv is null or v_intent.invitation_id is distinct from v_inv then
      raise exception 'upload intent not found' using errcode = 'PT404';
    end if;
  end if;
  -- The server attests to the bytes of one object: the one this intent named.
  if p_storage_key is distinct from v_intent.storage_key then
    raise exception 'upload intent not found' using errcode = 'PT404';
  end if;
  if v_intent.document_id is not null then
    return query select d.id, d.status from public.referral_documents d where d.id = v_intent.document_id;
    return;
  end if;
  if v_intent.expires_at <= clock_timestamp() then
    raise exception 'upload intent expired' using errcode = 'PT410';
  end if;
  if p_file_size is distinct from v_intent.declared_size or p_mime is distinct from v_intent.mime_type
     or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid upload attestation' using errcode = '22023';
  end if;

  insert into public.referral_documents (referral_id, storage_key, original_filename, mime_type, file_size,
    sha256_hash, status, uploaded_via, uploaded_by, invitation_id)
  values (v_intent.referral_id, v_intent.storage_key, v_intent.original_filename, p_mime, p_file_size, p_sha256,
    case when v_inv is null then 'released' else 'quarantined' end,
    case when v_inv is null then 'reception' else 'referrer_intake' end,
    p_actor_user_id, v_inv)
  returning * into v_doc;
  update public.referral_upload_intents u set document_id = v_doc.id where u.id = v_intent.id;

  insert into public.referral_events (referral_id, actor_id, actor_kind, event, note)
  values (v_intent.referral_id, p_actor_user_id, case when v_inv is null then 'staff' else 'referrer' end,
    'document_added', v_doc.original_filename);
  perform public.enqueue_record_mutation_audit(p_actor_user_id, v_role, 'referral_document_upload',
    'referral_document', v_doc.id, null,
    jsonb_build_object('referral_id', v_intent.referral_id, 'sha256', p_sha256, 'size', p_file_size,
                       'mime', p_mime, 'status', v_doc.status));
  return query select v_doc.id, v_doc.status;
end;
$$;
revoke all on function public.finalize_referral_document(uuid, uuid, text, text, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.finalize_referral_document(uuid, uuid, text, text, bigint, text, text)
  to service_role;

-- Reception looked at a quarantined file: release it or reject it.
create or replace function public.review_referral_document(p_document_id uuid, p_decision text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s     record;
  v_doc public.referral_documents%rowtype;
begin
  select * into s from public.referral_require_staff();
  if p_decision not in ('release', 'reject') then
    raise exception 'decision must be release or reject' using errcode = '22023';
  end if;
  select * into v_doc from public.referral_documents d where d.id = p_document_id for update;
  if not found then
    raise exception 'document not found' using errcode = 'PT404';
  end if;
  if v_doc.status <> 'quarantined' then
    raise exception 'document is already %', v_doc.status using errcode = 'PT409';
  end if;
  update public.referral_documents d
     set status = case when p_decision = 'release' then 'released' else 'rejected' end,
         reviewed_at = now(), reviewed_by = s.actor
   where d.id = v_doc.id;
  insert into public.referral_events (referral_id, actor_id, actor_kind, event, note)
  values (v_doc.referral_id, s.actor, 'staff',
    case when p_decision = 'release' then 'document_released' else 'document_rejected' end, v_doc.original_filename);
  perform public.enqueue_record_mutation_audit(s.actor, s.role, 'referral_document_release',
    'referral_document', v_doc.id, null, jsonb_build_object('decision', p_decision));
end;
$$;
revoke all on function public.review_referral_document(uuid, text) from public, anon, service_role;
grant execute on function public.review_referral_document(uuid, text) to authenticated;

-- Before the server signs a short-lived URL: checks the session's role,
-- audits the access, and returns where the object is. Rejected files are not
-- served.
create or replace function public.open_referral_document(p_actor_user_id uuid, p_document_id uuid)
returns table (storage_key text, mime_type text, original_filename text, status text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_role public.role_name := public.app_role_of(p_actor_user_id);
  v_doc  public.referral_documents%rowtype;
begin
  if v_role is null or v_role not in ('doctor', 'staff') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  select * into v_doc from public.referral_documents d where d.id = p_document_id;
  if not found or v_doc.status = 'rejected' then
    raise exception 'document not found' using errcode = 'PT404';
  end if;
  perform public.enqueue_record_mutation_audit(p_actor_user_id, v_role, 'referral_document_view',
    'referral_document', v_doc.id, null, jsonb_build_object('referral_id', v_doc.referral_id));
  return query select v_doc.storage_key, v_doc.mime_type, v_doc.original_filename, v_doc.status;
end;
$$;
revoke all on function public.open_referral_document(uuid, uuid) from public, anon, authenticated;
grant execute on function public.open_referral_document(uuid, uuid) to service_role;

-- ── Backup coverage ─────────────────────────────────────────────────────────
alter table public.patient_document_backups drop constraint if exists patient_document_backups_object_kind_check;
alter table public.patient_document_backups add constraint patient_document_backups_object_kind_check
  check (object_kind in ('active', 'original', 'referral'));

create or replace function public.documents_pending_backup(p_limit integer default 50)
returns table (
  document_id uuid,
  storage_key text,
  sha256_hash text,
  mime_type   text,
  object_kind text,
  attempts    integer
)
language sql
stable
set search_path = ''
as $$
  with candidates as (
    select d.id, d.storage_key, d.sha256_hash, d.mime_type, 'active'::text as object_kind, d.uploaded_at
      from public.patient_documents d
     where d.storage_object_deleted_at is null
    union all
    select d.id, d.original_storage_key, d.original_sha256_hash, coalesce(d.original_mime_type, d.mime_type), 'original', d.uploaded_at
      from public.patient_documents d
     where d.original_storage_key is not null
       and d.original_sha256_hash is not null
    union all
    select r.id, r.storage_key, r.sha256_hash, r.mime_type, 'referral', r.uploaded_at
      from public.referral_documents r
  )
  select c.id, c.storage_key, c.sha256_hash, c.mime_type, c.object_kind, coalesce(b.attempts, 0)
    from candidates c
    left join public.patient_document_backups b on b.storage_key = c.storage_key
   where b.storage_key is null
      or (b.status not in ('backed_up', 'original_removed') and b.attempts < 5)
   order by c.uploaded_at, c.storage_key
   limit greatest(1, least(coalesce(p_limit, 50), 1000));
$$;

create or replace function public.documents_pending_backup_count()
returns bigint
language sql
stable
set search_path = ''
as $$
  select count(*)
    from (
      select d.storage_key from public.patient_documents d where d.storage_object_deleted_at is null
      union all
      select d.original_storage_key from public.patient_documents d
       where d.original_storage_key is not null and d.original_sha256_hash is not null
      union all
      select r.storage_key from public.referral_documents r
    ) c(storage_key)
    left join public.patient_document_backups b on b.storage_key = c.storage_key
   where b.storage_key is null
      or (b.status not in ('backed_up', 'original_removed') and b.attempts < 5);
$$;
revoke execute on function public.documents_pending_backup(integer) from public, anon, authenticated;
revoke execute on function public.documents_pending_backup_count() from public, anon, authenticated;
grant execute on function public.documents_pending_backup(integer) to service_role;
grant execute on function public.documents_pending_backup_count() to service_role;

-- ── ACCESS: backfill, then keep in step ─────────────────────────────────────
-- One canonical row per inbox row, with its history. Idempotent.
insert into public.referrals (
  source, legacy_access_inbox_id, legacy_reference, status, link_status,
  patient_given_name, patient_family_name, patient_date_of_birth, patient_identifier,
  referrer_type, referrer_name, reason, requested_service, referral_date,
  suggested_patient_id, patient_id, patient_referral_id, decline_reason,
  received_at, status_changed_at, status_changed_by
)
select 'access', i.id, i.reference,
       case i.status when 'pending' then 'received' when 'accepted' then 'accepted' else 'declined' end::public.referral_status,
       case when i.status = 'accepted' then 'linked' else 'unlinked' end::public.referral_link_status,
       i.patient_given_name, i.patient_family_name, i.patient_date_of_birth, i.patient_identifier,
       'other', i.referrer_name, i.reason, i.requested_service, i.referral_date,
       i.suggested_patient_id, i.linked_patient_id, i.linked_referral_id, i.decline_reason,
       i.delivered_at, coalesce(i.resolved_at, i.delivered_at), i.resolved_by
  from public.access_referral_inbox i
 where not exists (select 1 from public.referrals r where r.legacy_access_inbox_id = i.id)
 order by i.delivered_at, i.reference;

insert into public.referral_events (referral_id, at, actor_kind, event, to_status, note)
select r.id, i.delivered_at, 'access', 'imported', 'received', 'ACCESS ' || i.access_case_reference
  from public.referrals r join public.access_referral_inbox i on i.id = r.legacy_access_inbox_id
 where not exists (select 1 from public.referral_events e where e.referral_id = r.id and e.event = 'imported');

insert into public.referral_events (referral_id, at, actor_id, actor_kind, event, from_status, to_status, note)
select r.id, i.resolved_at, i.resolved_by, 'staff', 'status_change', 'received', r.status, i.decline_reason
  from public.referrals r join public.access_referral_inbox i on i.id = r.legacy_access_inbox_id
 where i.status <> 'pending'
   and not exists (select 1 from public.referral_events e where e.referral_id = r.id and e.event = 'status_change');

-- Until 20261208090400 withdraws them, the old accept/decline functions may
-- still be called by a not-yet-upgraded app. Mirror their effect.
create or replace function public.access_inbox_sync_referral()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref public.referrals%rowtype;
begin
  if new.status = old.status then
    return new;
  end if;
  select * into v_ref from public.referrals r where r.legacy_access_inbox_id = new.id for update;
  if not found or v_ref.status not in ('received', 'under_review', 'awaiting_information') then
    return new;
  end if;
  update public.referrals r
     set status = case when new.status = 'accepted' then 'accepted' else 'declined' end::public.referral_status,
         decline_reason = new.decline_reason,
         link_status = case when new.status = 'accepted' then 'linked' else r.link_status end::public.referral_link_status,
         patient_id = coalesce(new.linked_patient_id, r.patient_id),
         patient_referral_id = coalesce(new.linked_referral_id, r.patient_referral_id),
         status_changed_at = coalesce(new.resolved_at, now()), status_changed_by = new.resolved_by
   where r.id = v_ref.id;
  insert into public.referral_events (referral_id, actor_id, actor_kind, event, from_status, to_status, note)
  values (v_ref.id, new.resolved_by, 'staff', 'status_change', v_ref.status,
    case when new.status = 'accepted' then 'accepted' else 'declined' end::public.referral_status, new.decline_reason);
  return new;
end;
$$;
revoke all on function public.access_inbox_sync_referral() from public, anon, authenticated, service_role;
drop trigger if exists access_inbox_sync_referral on public.access_referral_inbox;
create trigger access_inbox_sync_referral
  after update of status on public.access_referral_inbox
  for each row execute function public.access_inbox_sync_referral();

-- New ACCESS deliveries also create the canonical referral. Same signature
-- and result as 0063.
create or replace function public.receive_access_referral(
  p_execution_id   uuid,
  p_correlation_id uuid,
  p_tenant_id      uuid,
  p_data_mode      public.access_data_mode,
  p_payload_sha256 text,
  p_referral       jsonb
)
returns table (
  id           uuid,
  reference    text,
  status       public.access_inbox_status,
  delivered_at timestamptz,
  deduplicated boolean,
  conflict     boolean
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_row        public.access_referral_inbox%rowtype;
  v_canonical  public.referrals%rowtype;
  v_identifier text := nullif(upper(btrim(p_referral #>> '{patient,identifier}')), '');
  v_matches    uuid[];
begin
  if p_execution_id is null or p_correlation_id is null or p_tenant_id is null
     or p_data_mode is null or p_payload_sha256 is null or p_referral is null then
    raise exception 'execution, correlation, tenant, data mode, payload hash and referral are required'
      using errcode = '22023';
  end if;

  -- One exact, active identity match or none: never a guess between files.
  if v_identifier is not null then
    select array_agg(p.id) into v_matches
      from public.patients p
     where upper(btrim(p.id_number)) = v_identifier
       and p.status = 'active';
  end if;

  insert into public.access_referral_inbox (
    access_execution_id, access_correlation_id, access_tenant_id,
    access_case_reference, access_referral_id, data_mode, payload_sha256,
    patient_given_name, patient_family_name, patient_date_of_birth, patient_identifier,
    referrer_name, reason, requested_service, referral_date, funding_type, funding_scheme,
    documents_held, received_at, suggested_patient_id
  ) values (
    p_execution_id, p_correlation_id, p_tenant_id,
    p_referral ->> 'case_reference', (p_referral ->> 'referral_id')::uuid, p_data_mode, p_payload_sha256,
    p_referral #>> '{patient,given_name}', p_referral #>> '{patient,family_name}',
    (p_referral #>> '{patient,date_of_birth}')::date, v_identifier,
    p_referral #>> '{referrer,name}', nullif(p_referral ->> 'reason', ''),
    nullif(p_referral ->> 'requested_service', ''), nullif(p_referral ->> 'referral_date', '')::date,
    nullif(p_referral #>> '{funding,type}', ''), nullif(p_referral #>> '{funding,scheme}', ''),
    coalesce(array(select jsonb_array_elements_text(coalesce(p_referral -> 'documents_held', '[]'::jsonb))), '{}'),
    (p_referral ->> 'received_at')::timestamptz,
    case when cardinality(v_matches) = 1 then v_matches[1] end
  )
  on conflict (access_execution_id) do nothing
  returning * into v_row;

  if found then
    v_canonical := public.referral_insert('access',
      jsonb_build_object(
        'patient_given_name', v_row.patient_given_name, 'patient_family_name', v_row.patient_family_name,
        'patient_date_of_birth', v_row.patient_date_of_birth, 'patient_identifier', v_row.patient_identifier,
        'referrer_type', 'other', 'referrer_name', v_row.referrer_name, 'reason', v_row.reason,
        'requested_service', v_row.requested_service, 'referral_date', v_row.referral_date),
      null, null, v_row.id, v_row.reference, v_row.delivered_at);
    insert into public.referral_events (referral_id, actor_kind, event, to_status, note)
    values (v_canonical.id, 'access', 'created', 'received', 'ACCESS ' || v_row.access_case_reference);
    return query select v_row.id, v_row.reference, v_row.status, v_row.delivered_at, false, false;
    return;
  end if;

  select * into v_row
    from public.access_referral_inbox i
   where i.access_execution_id = p_execution_id;
  return query select v_row.id, v_row.reference, v_row.status, v_row.delivered_at, true,
    v_row.payload_sha256 is distinct from p_payload_sha256;
end;
$$;

-- Read-back reports the canonical workflow, mapped onto ACCESS's three
-- states. Same signature and result as 0063; still no patient data.
create or replace function public.read_access_referral(
  p_execution_id uuid default null,
  p_reference    text default null
)
returns table (
  execution_id uuid,
  reference    text,
  status       public.access_inbox_status,
  delivered_at timestamptz,
  resolved_at  timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select i.access_execution_id, i.reference,
         case
           when r.id is null then i.status
           when r.status = 'declined' then 'declined'::public.access_inbox_status
           when r.status in ('accepted', 'appointment_booked', 'completed') then 'accepted'::public.access_inbox_status
           else 'pending'::public.access_inbox_status
         end,
         i.delivered_at,
         case
           when r.id is null then i.resolved_at
           when r.status in ('received', 'under_review', 'awaiting_information') then null
           else (select min(e.at) from public.referral_events e
                  where e.referral_id = r.id and e.to_status in ('accepted', 'declined')
                    and e.event in ('status_change', 'appointment_booked'))
         end
    from public.access_referral_inbox i
    left join public.referrals r on r.legacy_access_inbox_id = i.id
   where (p_execution_id is not null and i.access_execution_id = p_execution_id)
      or (p_reference is not null and i.reference = p_reference)
   limit 1;
$$;

revoke all on function public.receive_access_referral(uuid, uuid, uuid, public.access_data_mode, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.receive_access_referral(uuid, uuid, uuid, public.access_data_mode, text, jsonb)
  to service_role;
revoke all on function public.read_access_referral(uuid, text) from public, anon, authenticated;
grant execute on function public.read_access_referral(uuid, text) to service_role;

commit;
