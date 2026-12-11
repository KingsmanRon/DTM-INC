begin;

create extension if not exists pgtap with schema extensions;

select plan(15);

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'staff@test.local');
insert into public.app_users (id, email, full_name, role_id, status) values
  ('22222222-2222-2222-2222-222222222222', 'staff@test.local', 'Test Staff', (select id from public.roles where name = 'staff'), 'active');

-- Synthetic patients around the October 2026 window, in SAST (UTC+2).
insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, phone, address, is_minor, id_country, created_at) values
  ('a1000000-0000-4000-8000-000000000001', 'NKA-2026-930001', 'Nkanyezi Private Hospital', 'Mr', 'Before', 'Window', 'P2000001', 'passport', '+27820000011', '1 Test Street', false, 'ZW', '2026-09-30 23:59:59+02'),
  ('a1000000-0000-4000-8000-000000000002', 'NKA-2026-930002', 'Nkanyezi Private Hospital', 'Mrs', 'First', 'Day', 'P2000002', 'passport', '+27820000012', '2 Test Street', false, 'ZW', '2026-10-01 00:00:00+02'),
  ('a1000000-0000-4000-8000-000000000003', 'NKA-2026-930003', 'Nkanyezi Private Hospital', 'Mrs', 'Last', 'Moment', 'P2000003', 'passport', '+27820000013', '3 Test Street', false, 'ZW', '2026-10-31 23:59:59+02'),
  ('a1000000-0000-4000-8000-000000000004', 'NKA-2026-930004', 'Nkanyezi Private Hospital', 'Mr', 'After', 'Window', 'P2000004', 'passport', '+27820000014', '4 Test Street', false, 'ZW', '2026-11-01 00:00:00+02'),
  ('a1000000-0000-4000-8000-000000000005', 'NKA-2026-930005', 'Nkanyezi Private Hospital', 'Mrs', 'Archived', 'October', 'P2000005', 'passport', '+27820000015', '5 Test Street', false, 'ZW', '2026-10-15 10:00:00+02'),
  ('a1000000-0000-4000-8000-000000000006', 'NKA-2026-930006', 'Nkanyezi Private Hospital', 'Mrs', 'Quiet', 'October', 'P2000006', 'passport', '+27820000016', '6 Test Street', false, 'ZW', '2026-10-16 10:00:00+02');
update public.patients set archived_at = now() where id = 'a1000000-0000-4000-8000-000000000005';
insert into public.patient_communication_preferences (patient_id, sms_announcements)
values ('a1000000-0000-4000-8000-000000000006', false);

create function pg_temp.october(p_after uuid default null, p_limit int default 1000) returns setof uuid language sql as $$
  select patient_id from public.registration_window_recipients('2026-10-01 00:00+02', '2026-11-01 00:00+02', p_after, p_limit)
   where patient_id::text like 'a1000000-%';
$$;

select ok(not has_function_privilege('anon', 'public.registration_window_recipients(timestamptz,timestamptz,uuid,int)', 'EXECUTE'), 'anonymous cannot list patients');
select ok(not has_function_privilege('authenticated', 'public.registration_window_recipients(timestamptz,timestamptz,uuid,int)', 'EXECUTE'), 'staff sessions cannot bypass the campaign route');
select ok(has_function_privilege('service_role', 'public.registration_window_recipients(timestamptz,timestamptz,uuid,int)', 'EXECUTE'), 'server can resolve the audience');

select ok(not exists(select 1 from pg_temp.october() x where x = 'a1000000-0000-4000-8000-000000000001'), 'last second of September excluded');
select ok(exists(select 1 from pg_temp.october() x where x = 'a1000000-0000-4000-8000-000000000002'), '00:00 SAST on 1 October included');
select ok(exists(select 1 from pg_temp.october() x where x = 'a1000000-0000-4000-8000-000000000003'), 'last second of October included');
select ok(not exists(select 1 from pg_temp.october() x where x = 'a1000000-0000-4000-8000-000000000004'), '00:00 SAST on 1 November excluded');
select ok(not exists(select 1 from pg_temp.october() x where x = 'a1000000-0000-4000-8000-000000000005'), 'archived patient excluded');
select is((select sms_announcements from public.registration_window_recipients('2026-10-01 00:00+02', '2026-11-01 00:00+02', null, 1000)
            where patient_id = 'a1000000-0000-4000-8000-000000000006'), false, 'announcement preference returned so the route excludes it');
select is((select count(*) from pg_temp.october(null, 1)), 1::bigint, 'pages respect the limit');
select is((select count(*) from pg_temp.october('a1000000-0000-4000-8000-000000000002', 1000)), 2::bigint, 'paging resumes after the last id');
select is((select count(*) from public.registration_window_recipients('2026-11-01 00:00+02', '2026-10-01 00:00+02', null, 1000)), 0::bigint, 'reversed window returns nobody');

select lives_ok($$ select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'registered_between',
  '{"registered_from":"2026-10-01","registered_to":"2026-10-31"}', null, 'Dr Mtshali''s rooms: Hi {first_name}',
  '[{"e164":"+27820000012","country":"ZA","body":"Dr Mtshali''s rooms: Hi First","segments":1,"patient_id":"a1000000-0000-4000-8000-000000000002"}]', '{}') $$
  , 'a registration-window campaign is stored as a draft for approval');

select ok(has_column_privilege('authenticated', 'public.sms_campaigns', 'audience_params', 'SELECT'), 'campaign lists can show the targeted window');
select has_column('public', 'doctor_sms_campaigns', 'audience_params', 'doctor approval view shows the targeted window');

select * from finish();
rollback;
