-- pgTAP suite for booking hardening (20261208090200): reception booking,
-- rescheduling, stale reminders, manage-link expiry and due reminders.
-- Synthetic data only. One transaction, rolled back.

begin;

create extension if not exists pgtap with schema extensions;

select plan(30);

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'doctor@test.local'),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'staff@test.local'),
  ('00000000-0000-0000-0000-000000000000', '33333333-3333-3333-3333-333333333333', 'authenticated', 'authenticated', 'admin@test.local'),
  ('00000000-0000-0000-0000-000000000000', '44444444-4444-4444-4444-444444444444', 'authenticated', 'authenticated', 'gone@test.local');
insert into public.app_users (id, email, full_name, role_id, status) values
  ('11111111-1111-1111-1111-111111111111', 'doctor@test.local', 'Test Doctor', (select id from public.roles where name = 'doctor'), 'active'),
  ('22222222-2222-2222-2222-222222222222', 'staff@test.local',  'Test Staff',  (select id from public.roles where name = 'staff'),  'active'),
  ('33333333-3333-3333-3333-333333333333', 'admin@test.local',  'Test Admin',  (select id from public.roles where name = 'admin'),  'active'),
  ('44444444-4444-4444-4444-444444444444', 'gone@test.local',   'Left Staff',  (select id from public.roles where name = 'staff'),  'deactivated');
insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, phone, address)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'NKA-2026-930001', 'Nkanyezi Private Hospital', 'Mr', 'Synthetic', 'Patient',
        '8001015009087', 'sa_id', '+27820000101', '1 Test Street');

-- Next week's Monday to Wednesday in practice time, on the follow-up grid.
select set_config('test.t1', ((date_trunc('week', now() at time zone 'Africa/Johannesburg') + interval '7 days 09:00')
                              at time zone 'Africa/Johannesburg')::text, true);
select set_config('test.t2', ((date_trunc('week', now() at time zone 'Africa/Johannesburg') + interval '7 days 10:00')
                              at time zone 'Africa/Johannesburg')::text, true);
select set_config('test.t3', ((date_trunc('week', now() at time zone 'Africa/Johannesburg') + interval '8 days 11:00')
                              at time zone 'Africa/Johannesburg')::text, true);
select set_config('test.t4', ((date_trunc('week', now() at time zone 'Africa/Johannesburg') + interval '9 days 11:00')
                              at time zone 'Africa/Johannesburg')::text, true);

create or replace function pg_temp.impersonate(p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;
create or replace function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('role', 'service_role', true);
end;
$$;

-- ── 1-5: who may call what ──────────────────────────────────────────────────
select ok(not has_function_privilege('anon', 'public.staff_book_appointment(text,text,timestamptz,uuid,text,text,text,text)', 'EXECUTE'), 'anon cannot book as reception');
select ok(not has_function_privilege('service_role', 'public.reschedule_appointment(uuid,timestamptz,text)', 'EXECUTE'), 'practice rescheduling needs a signed-in user');
select ok(not has_function_privilege('authenticated', 'public.reschedule_appointment_by_token(text,timestamptz)', 'EXECUTE'), 'token rescheduling is server-only');
select ok(not has_function_privilege('authenticated', 'public.assert_bookable_slot(uuid,uuid,timestamptz,interval)', 'EXECUTE'), 'the slot check is internal');
select ok(not has_function_privilege('authenticated', 'public.due_appointment_reminders(interval)', 'EXECUTE'), 'reminder selection is server-only');

-- ── 6-12: reception booking ─────────────────────────────────────────────────
select pg_temp.impersonate('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select * from public.staff_book_appointment('sebokeng', 'follow-up', current_setting('test.t1')::timestamptz,
    null, 'Test Person', '+27821230001', null, repeat('a', 64)) $$, '42501', null, 'admin cannot book appointments');
select pg_temp.impersonate('44444444-4444-4444-4444-444444444444');
select throws_ok($$ select * from public.staff_book_appointment('sebokeng', 'follow-up', current_setting('test.t1')::timestamptz,
    null, 'Test Person', '+27821230001', null, repeat('a', 64)) $$, '42501', null, 'a deactivated user cannot book');

select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
create temp table b1 as select * from public.staff_book_appointment('sebokeng', 'follow-up',
  current_setting('test.t1')::timestamptz, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Synthetic Patient', '+27820000101', null, repeat('b', 64));
grant select on b1 to service_role;
select is((select booked_via || ':' || patient_id::text from public.appointments where id = (select id from b1)),
  'reception:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'reception books for a known file');
select throws_ok($$ select * from public.staff_book_appointment('sebokeng', 'follow-up', current_setting('test.t1')::timestamptz,
    null, 'Other Person', '+27821230002', null, repeat('c', 64)) $$, 'PT409', null, 'the same time cannot be booked twice');
select throws_ok($$ select * from public.staff_book_appointment('sebokeng', 'follow-up',
    current_setting('test.t1')::timestamptz + interval '5 minutes', null, 'Other Person', '+27821230002', null, repeat('c', 64)) $$,
  'PT409', null, 'times off the slot grid are refused');
select public.add_practice_closure((current_setting('test.t4')::timestamptz at time zone 'Africa/Johannesburg')::date,
  (current_setting('test.t4')::timestamptz at time zone 'Africa/Johannesburg')::date, null, 'Theatre day');
select throws_ok($$ select * from public.staff_book_appointment('sebokeng', 'follow-up', current_setting('test.t4')::timestamptz,
    null, 'Other Person', '+27821230002', null, repeat('c', 64)) $$, 'PT409', null, 'closed days are refused');
reset role;
select ok(exists (select 1 from public.audit_log_outbox o where o.payload_json ->> 'action' = 'appointment_booked'
                  and o.payload_json ->> 'entityId' = (select id::text from b1)), 'reception bookings are audited');

-- ── 13-14: any E.164 number can book; patients still limited per number ────
select pg_temp.as_service();
create temp table b2 as select * from public.book_appointment('sebokeng', 'follow-up', current_setting('test.t2')::timestamptz,
  'Visiting Patient', '+263771234567', null, false, repeat('d', 64));
grant select on b2 to authenticated;
select ok((select count(*) from b2) = 1, 'a non-South-African number can book');
reset role;
select is((select patient_phone from public.appointments where id = (select id from b2)), '+263771234567', 'and is stored in E.164');
select pg_temp.as_service();

-- ── 15-20: rescheduling ─────────────────────────────────────────────────────
select is((select outcome from public.enqueue_sms_dispatch('appointment_reminder', 'test:rem:b1', '+27820000101', 'ZA', 'Reminder', 1,
  now() + interval '1 day', (select id from b1), null)), 'queued', 'a reminder is queued for the booking');
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select * from public.reschedule_appointment((select id from b1), current_setting('test.t2')::timestamptz, null) $$,
  'PT409', null, 'cannot move onto a booked time');
select is((select old_starts_at from public.reschedule_appointment((select id from b1), current_setting('test.t3')::timestamptz, 'Doctor in theatre')),
  current_setting('test.t1')::timestamptz, 'reception moves the appointment');
select is((select reschedule_count from public.appointments where id = (select id from b1)), 1, 'the move is counted');
reset role;
select is((select status from public.sms_dispatches where dedupe_key = 'test:rem:b1'), 'stale', 'the old reminder goes stale in the same transaction');
select ok(exists (select 1 from public.audit_log_outbox o where o.payload_json ->> 'action' = 'appointment_rescheduled'
                  and o.payload_json ->> 'entityId' = (select id::text from b1)), 'the move is audited');

-- ── 21-23: patients reschedule from their link, at most twice ──────────────
select pg_temp.as_service();
select is((select starts_at from public.reschedule_appointment_by_token(repeat('d', 64), current_setting('test.t1')::timestamptz)),
  current_setting('test.t1')::timestamptz, 'the patient moves their own appointment');
select lives_ok($$ select * from public.reschedule_appointment_by_token(repeat('d', 64), current_setting('test.t2')::timestamptz) $$,
  'a second move is allowed');
select throws_ok($$ select * from public.reschedule_appointment_by_token(repeat('d', 64), current_setting('test.t1')::timestamptz) $$,
  'PT429', null, 'a third move from the link is refused');

-- ── 24-25: manage links expire; cancellation stales confirmations ──────────
reset role;
insert into public.appointments (location_id, appointment_type_id, starts_at, ends_at, patient_name, patient_phone,
  is_existing_patient, manage_token_sha256, contact_consent_at, created_at)
select l.id, t.id, now() - interval '10 days', now() - interval '10 days' + interval '15 minutes', 'Old Visit', '+27821230009',
       false, repeat('e', 64), now() - interval '20 days', now() - interval '20 days'
  from public.booking_locations l, public.appointment_types t where l.slug = 'sebokeng' and t.slug = 'follow-up';
select pg_temp.as_service();
select is((select count(*)::int from public.read_appointment_by_token(repeat('e', 64))), 0, 'a link for a visit over a week ago reads nothing');
select public.enqueue_sms_dispatch('booking_confirmation', 'test:conf:b2', '+27821230010', 'ZA', 'Booked', 1,
  now() + interval '1 hour', (select id from b2), null);
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select public.cancel_appointment((select id from b2), 'Patient phoned');
reset role; -- internal deduplication keys are server-only
select is((select status from public.sms_dispatches where dedupe_key = 'test:conf:b2'), 'stale', 'cancelling stales queued messages');

-- ── 26-30: which reminders are due ─────────────────────────────────────────
reset role;
update public.messaging_settings set reminders_enabled = true, reminder_offsets_minutes = '{1440}' where id = 1;
insert into public.appointments (id, location_id, appointment_type_id, starts_at, ends_at, patient_name, patient_phone,
  is_existing_patient, manage_token_sha256, contact_consent_at, created_at, patient_id)
select 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', l.id, t.id, now() + interval '1442 minutes', now() + interval '1457 minutes',
       'Due Patient', '+27821230011', true, repeat('f', 64), now() - interval '3 days', now() - interval '3 days',
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  from public.booking_locations l, public.appointment_types t where l.slug = 'sebokeng' and t.slug = 'follow-up';
select pg_temp.as_service();
select is((select count(*)::int from public.due_appointment_reminders() where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  1, 'a reminder 24 hours ahead is due');
select public.enqueue_sms_dispatch('appointment_reminder',
  (select dedupe_key from public.due_appointment_reminders() where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  '+27821230011', 'ZA', 'Reminder', 1, now(), 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', null);
select is((select count(*)::int from public.due_appointment_reminders() where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  0, 'once queued it is not offered again');
reset role;
delete from public.sms_dispatches where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
insert into public.patient_communication_preferences (patient_id, sms_appointments) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', false);
select pg_temp.as_service();
select is((select count(*)::int from public.due_appointment_reminders() where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  0, 'patients who turned off appointment SMS get no reminder');
reset role;
update public.patient_communication_preferences set sms_appointments = true where patient_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
insert into public.sms_opt_outs (phone_e164, source) values ('+27821230011', 'reply_stop');
select pg_temp.as_service();
select is((select count(*)::int from public.due_appointment_reminders() where appointment_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  0, 'opted-out numbers get no reminder');
reset role;
update public.messaging_settings set reminders_enabled = false where id = 1;
select pg_temp.as_service();
select is((select count(*)::int from public.due_appointment_reminders()), 0, 'nothing is due while reminders are off');

select * from finish();
rollback;
