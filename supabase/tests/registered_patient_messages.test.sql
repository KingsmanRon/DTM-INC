begin;

create extension if not exists pgtap with schema extensions;

select no_plan();

-- ── Fixtures (as superuser) ─────────────────────────────────────────────────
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

insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, phone, address, is_minor, id_country) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'NKA-2026-920001', 'Nkanyezi Private Hospital', 'Mr', 'Synthetic', 'Adult', '8001015009087', 'sa_id', '+27820000001', '1 Test Street', false, null),
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'NKA-2026-920002', 'Nkanyezi Private Hospital', 'Mrs', 'Leap', 'Day', 'P1000002', 'passport', '+27820000002', '2 Test Street', false, 'ZW'),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'NKA-2026-920003', 'Nkanyezi Private Hospital', 'Mrs', 'Quiet', 'Person', 'P1000003', 'passport', '+27820000003', '3 Test Street', false, 'ZW');


create function pg_temp.notice(p_request uuid) returns text language sql as $$
 select delivery_status from public.queue_medical_aid_notice('22222222-2222-2222-2222-222222222222',
   'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','+27820000001','ZA',p_request,100);
$$;
select ok(not has_function_privilege('authenticated','public.queue_medical_aid_notice(uuid,uuid,text,text,uuid,numeric)','EXECUTE'),'authenticated cannot bypass the route');
select ok(not has_column_privilege('authenticated','public.messaging_settings','credit_rates','SELECT'),'financial rates protected');
select ok(not has_column_privilege('authenticated','public.sms_dispatches','estimated_credits','SELECT'),'dispatch costs protected');
select ok(not has_function_privilege('authenticated','public.sms_spend_status()','EXECUTE'),'spend protected');
update public.messaging_settings set sms_enabled=true where id=1;
select throws_ok($$select pg_temp.notice(gen_random_uuid())$$,'PT409',null,'default denies routine sends');
set local role authenticated;
select set_config('request.jwt.claims','{"sub":"22222222-2222-2222-2222-222222222222","aal":"aal2"}',true);
select is((select count(*) from public.doctor_sms_settings),0::bigint,'staff receive no finance rows');
select throws_ok($$select * from public.doctor_sms_spend()$$,'42501',null,'staff cannot read finance RPC');
select throws_ok($$select public.set_medical_aid_authority(5)$$,'42501',null,'staff cannot approve a template');
select set_config('request.jwt.claims','{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal1"}',true);
select throws_ok($$select public.set_medical_aid_authority(5)$$,'42501',null,'doctor must complete MFA');
select set_config('request.jwt.claims','{"sub":"11111111-1111-1111-1111-111111111111","aal":"aal2"}',true);
select is((select count(*) from public.doctor_sms_settings),1::bigint,'verified doctor can read financial settings');
select lives_ok($$select public.set_medical_aid_authority(5)$$,'verified doctor can approve');
reset role;
select is(pg_temp.notice('aaaaaaaa-0000-0000-0000-000000000001'),'queued','staff queues a fixed notice');
select is(pg_temp.notice('aaaaaaaa-0000-0000-0000-000000000001'),'queued','same request is idempotent');
select throws_ok($$select pg_temp.notice(gen_random_uuid())$$,'PT409',null,'duplicate patient on same day blocked');
select is((select count(*) from public.sms_dispatches where purpose='medical_aid_submission'),1::bigint,'one notice only');
update public.patients set is_minor=true where id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select is((select exclusion from public.registered_sms_contacts(array['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']::uuid[])),'no_guardian','child without verified contact excluded');
select is((select count(*) from public.claim_sms_dispatches(10,60)),0::bigint,'changed guardian eligibility blocks claim');
select is((select status from public.sms_dispatches where purpose='medical_aid_submission'),'suppressed','suppression recorded');

select ok(exists(select 1 from public.audit_log_outbox
 where payload_json->>'action'='medical_aid_notice_queued' and payload_json->>'actorUserId'='22222222-2222-2222-2222-222222222222'
 and payload_json->'metadata'->>'submission_confirmed'='true'), 'durable audit links attestation to sender');
update public.messaging_settings set daily_credit_limit=0 where id=1;
select throws_ok($$select public.queue_medical_aid_notice('22222222-2222-2222-2222-222222222222','cccccccc-cccc-cccc-cccc-cccccccccccc',
 '+27820000002','ZA',gen_random_uuid(),100)$$,'PT429',null,'a standing approval does not override the daily credit limit');
update public.messaging_settings set daily_credit_limit=300,medical_aid_daily_cap=1 where id=1;
select throws_ok($$select public.queue_medical_aid_notice('22222222-2222-2222-2222-222222222222','cccccccc-cccc-cccc-cccc-cccccccccccc',
 '+27820000002','ZA',gen_random_uuid(),100)$$,'PT429',null,'practice daily notice cap is enforced across patients');
select * from finish();
rollback;
