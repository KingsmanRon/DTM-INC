-- pgTAP suite for the SMS outbox, budget, campaigns, delivery reports,
-- preferences and dates of birth (20261208090100). Synthetic data only.
-- One transaction, rolled back.

begin;

create extension if not exists pgtap with schema extensions;

select plan(97);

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

update public.patients set date_of_birth = '2004-02-29', date_of_birth_source = 'verified'
 where id in ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'dddddddd-dddd-dddd-dddd-dddddddddddd');
insert into public.patient_communication_preferences (patient_id, sms_birthday) values
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', true),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', false);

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
-- A practice-local time some days ahead, so approvals never depend on the
-- hour the suite runs at (campaigns must start by 18:00).
create or replace function pg_temp.local_at(p_days int, p_hour int) returns timestamptz language sql stable as $$
  select (date_trunc('day', now() at time zone 'Africa/Johannesburg') + make_interval(days => p_days, hours => p_hour))
         at time zone 'Africa/Johannesburg';
$$;
grant execute on function pg_temp.impersonate(uuid), pg_temp.as_service(), pg_temp.local_at(int, int) to authenticated, service_role;

-- ── 1-10: nobody writes directly; workers are service-role only ─────────────
select ok(not has_table_privilege('anon', 'public.sms_dispatches', 'SELECT'), 'anon cannot read dispatches');
select ok(not has_table_privilege('authenticated', 'public.sms_dispatches', 'INSERT'), 'signed-in users cannot insert dispatches');
select ok(not has_table_privilege('authenticated', 'public.sms_dispatches', 'UPDATE'), 'signed-in users cannot update dispatches');
select ok(not has_table_privilege('authenticated', 'public.sms_delivery_events', 'SELECT'), 'signed-in users cannot read raw delivery events');
select ok(not has_table_privilege('authenticated', 'public.messaging_settings', 'UPDATE'), 'settings change only through the doctor RPC');
select ok(not has_function_privilege('authenticated', 'public.claim_sms_dispatches(integer,integer)', 'EXECUTE'), 'signed-in users cannot claim messages');
select ok(not has_function_privilege('authenticated', 'public.enqueue_sms_dispatch(text,text,text,text,text,integer,timestamptz,uuid,uuid)', 'EXECUTE'), 'signed-in users cannot enqueue messages');
select ok(not has_function_privilege('authenticated', 'public.create_sms_campaign(uuid,text,text,jsonb,uuid,text,jsonb,jsonb)', 'EXECUTE'), 'campaign snapshots are stored by the server only');
select ok(not has_function_privilege('service_role', 'public.approve_sms_campaign(uuid,text,integer,integer,numeric,timestamptz)', 'EXECUTE'), 'approval needs a signed-in doctor, not the service role');
select ok(not has_function_privilege('authenticated', 'public.apply_sms_status(text,text,numeric,text,text)', 'EXECUTE'), 'delivery reports are applied by the server only');

-- ── 11-16: enqueue is idempotent and public confirmations are capped ───────
select pg_temp.as_service();
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c1', '+27821110001', 'ZA', 'Booked', 1)),
  'queued', 'a confirmation is queued');
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c1', '+27821110001', 'ZA', 'Booked', 1)),
  'duplicate', 'the same dedupe key is queued once');
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:zw', '+263771234567', 'ZW', 'Booked', 1)),
  'unsupported_country', 'countries without a credit rate are refused');
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c2', '+27821110001', 'ZA', 'Booked', 1)), 'queued', 'second confirmation to a number');
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c3', '+27821110001', 'ZA', 'Booked', 1)), 'queued', 'third confirmation to a number');
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c4', '+27821110001', 'ZA', 'Booked', 1)),
  'capped_per_number', 'a fourth confirmation to the same number in 24h is capped');

reset role;
update public.messaging_settings set public_confirmations_per_day = 3 where id = 1;
select pg_temp.as_service();
select is((select outcome from public.enqueue_sms_dispatch('booking_confirmation', 'test:c5', '+27821110002', 'ZA', 'Booked', 1)),
  'capped_daily', 'the practice-wide daily cap on public confirmations holds');

-- ── 18-23: claiming obeys the kill switch and hands out each row once ──────
select is((select count(*)::int from public.claim_sms_dispatches(10, 60)), 0, 'nothing is claimed while SMS is switched off');
reset role;
update public.messaging_settings set sms_enabled = true where id = 1;
select pg_temp.as_service();
create temp table claim1 as select * from public.claim_sms_dispatches(10, 60);
select is((select count(*)::int from claim1), 3, 'three due messages are claimed');
select is((select count(*)::int from public.claim_sms_dispatches(10, 60) where id is not null), 0, 'a second worker gets none of them');
select is((select count(distinct claim_token)::int from claim1), 1, 'one claim token per batch');

create temp table claim1_ids as select id, row_number() over (order by id) as n, claim_token from claim1;
select is(public.record_sms_results(gen_random_uuid(),
  jsonb_build_array(jsonb_build_object('id', (select id from claim1_ids where n = 1), 'outcome', 'submitted', 'provider_message_id', 'zc-1'))),
  0, 'results under the wrong claim token change nothing');
select is(public.record_sms_results((select claim_token from claim1_ids limit 1), jsonb_build_array(
  jsonb_build_object('id', (select id from claim1_ids where n = 1), 'outcome', 'submitted', 'provider_message_id', 'zc-1'),
  jsonb_build_object('id', (select id from claim1_ids where n = 2), 'outcome', 'rejected', 'error', 'invalid number'),
  jsonb_build_object('id', (select id from claim1_ids where n = 3), 'outcome', 'unknown', 'error', 'timeout'))),
  3, 'the worker records all three outcomes');

-- ── 24-31: delivery reports are idempotent and monotonic ───────────────────
select is(public.apply_sms_status('zc-1', 'SENT', null, 'webhook', 'nonce-1'), 'applied', 'SENT applies');
select is(public.apply_sms_status('zc-1', 'SENT', null, 'webhook', 'nonce-1'), 'duplicate', 'a re-delivered report is a no-op');
select is(public.apply_sms_status('zc-1', 'DELIVERED', 1, 'webhook', 'nonce-2'), 'applied', 'DELIVERED applies');
select is(public.apply_sms_status('zc-1', 'SENT', null, 'webhook', 'nonce-3'), 'ignored', 'a late SENT never replaces DELIVERED');
select is((select status from public.sms_dispatches where provider_message_id = 'zc-1'), 'delivered', 'status stays delivered');
select is(public.apply_sms_status('zc-unknown', 'DELIVERED', null, 'webhook', 'nonce-4'), 'unmatched', 'a report for an unknown message is stored, unmatched');
select is((select status from public.sms_dispatches where id = (select id from claim1_ids where n = 2)), 'failed', 'a provider rejection is final');
select is((select status from public.sms_dispatches where id = (select id from claim1_ids where n = 3)), 'unknown', 'an ambiguous submission is unknown, not retried blindly');

-- A report that arrives before the worker recorded the send is replayed.
select is(public.apply_sms_status('zc-9', 'DELIVERED', null, 'webhook', 'nonce-5'), 'unmatched', 'early report stored');
select is((select outcome from public.enqueue_sms_dispatch('appointment_reminder', 'test:r1', '+27821110003', 'ZA', 'Reminder', 1)), 'queued', 'a reminder is queued');
create temp table claim2 as select * from public.claim_sms_dispatches(10, 60);
select public.record_sms_results((select claim_token from claim2 limit 1),
  jsonb_build_array(jsonb_build_object('id', (select id from claim2 limit 1), 'outcome', 'submitted', 'provider_message_id', 'zc-9')));
select is((select status from public.sms_dispatches where provider_message_id = 'zc-9'), 'delivered', 'the early report is applied when the send is recorded');

-- ── 35-40: ambiguous outcomes are reconciled, bounded, then reviewed ───────
reset role;
update public.sms_dispatches set next_check_at = now() - interval '1 minute' where id = (select id from claim1_ids where n = 3);
select pg_temp.as_service();
select is(public.record_sms_reconcile((select id from claim1_ids where n = 3), false, null, null), 'unknown', 'not found once: check again later');
select is(public.record_sms_reconcile((select id from claim1_ids where n = 3), false, null, null), 'needs_review', 'not found twice: a person decides, never an automatic resend');
select is((select status from public.sms_dispatches where id = (select id from claim1_ids where n = 3)), 'needs_review', 'attempts remaining do not requeue an ambiguous send');
select is((select count(*)::int from public.claim_sms_dispatches(10, 60)), 0, 'a message under review cannot be claimed');
select is(public.record_sms_reconcile((select id from claim1_ids where n = 3), false, null, null), 'ignored', 'a late lookup does not move a reviewed message');

-- The doctor decides: only the doctor, only from review, at most one more try.
reset role;
grant select on claim1_ids to authenticated;
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok(format('select public.resolve_sms_dispatch(%L, %L)', (select id from claim1_ids where n = 3), 'requeue'),
  '42501', null, 'staff cannot resend a message under review');
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select lives_ok(format('select public.resolve_sms_dispatch(%L, %L)', (select id from claim1_ids where n = 3), 'requeue'),
  'the doctor can resend after review');
reset role;
select is((select status || ':' || (max_attempts - attempts)::text from public.sms_dispatches where id = (select id from claim1_ids where n = 3)),
  'queued:1', 'a resend is queued with exactly one more attempt');
select pg_temp.as_service();
create temp table claim3 as select * from public.claim_sms_dispatches(10, 60);
select public.record_sms_results((select claim_token from claim3 limit 1),
  jsonb_build_array(jsonb_build_object('id', (select id from claim3 limit 1), 'outcome', 'unknown')));
select is(public.record_sms_reconcile((select id from claim3 limit 1), true, 'zc-10', 'DELIVERED'), 'submitted', 'found by dataField: it was sent');
select is((select status from public.sms_dispatches where id = (select id from claim3 limit 1)), 'delivered', 'and its found status is applied');

reset role;
update public.sms_dispatches set status = 'unknown', attempts = max_attempts, reconcile_checks = 1,
  provider_message_id = null, next_check_at = now() where id = (select id from claim1_ids where n = 2);
select pg_temp.as_service();
select is(public.record_sms_reconcile((select id from claim1_ids where n = 2), false, null, null), 'needs_review', 'out of attempts: a person decides too');

select is((select outcome from public.enqueue_sms_dispatch('appointment_reminder', 'test:r2', '+27821110004', 'ZA', 'Reminder', 1)), 'queued', 'another reminder');
create temp table claim4 as select * from public.claim_sms_dispatches(10, 60);
reset role;
update public.sms_dispatches set claim_expires_at = now() - interval '1 second' where claim_token = (select claim_token from claim4 limit 1);
select pg_temp.as_service();
select is(public.expire_sms_claims(), 1, 'a claim whose worker died becomes unknown');

-- ── 42-43: provider opt-outs and refunds ───────────────────────────────────
select is((select outcome from public.enqueue_sms_dispatch('appointment_reminder', 'test:r3', '+27821110005', 'ZA', 'Reminder', 1)), 'queued', 'a third reminder');
create temp table claim5 as select * from public.claim_sms_dispatches(10, 60);
select public.record_sms_results((select claim_token from claim5 limit 1),
  jsonb_build_array(jsonb_build_object('id', (select id from claim5 limit 1), 'outcome', 'submitted', 'provider_message_id', 'zc-11')));
select public.apply_sms_status('zc-11', 'FAILED_OPTOUT', 1, 'webhook', 'nonce-6');
select ok(exists (select 1 from public.sms_opt_outs where phone_e164 = '+27821110005'), 'a provider opt-out is recorded');

-- ── 44: the budget stops claiming ───────────────────────────────────────────
reset role;
update public.messaging_settings set daily_credit_limit = (select spent_today from public.sms_spend_status()) where id = 1;
select pg_temp.as_service();
select public.enqueue_sms_dispatch('appointment_reminder', 'test:r4', '+27821110006', 'ZA', 'Reminder', 1);
select results_eq($$ select id is null, budget_blocked from public.claim_sms_dispatches(10, 60) $$,
  $$ values (true, true) $$, 'over the daily budget nothing is claimed and the block is reported');
reset role;
update public.messaging_settings set daily_credit_limit = 300 where id = 1;

-- ── 45-56: campaigns bind approval to the snapshot ─────────────────────────
select pg_temp.as_service();
select throws_ok($$ select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'selected_numbers',
    '{}', null, 'Hi', '[{"e164":"+27821119999","country":"ZA","body":"Hi","segments":1}]', '{}') $$,
  '42501', null, 'staff cannot message pasted numbers');
select throws_ok($$ select * from public.create_sms_campaign('44444444-4444-4444-4444-444444444444', 'broadcast', 'active_patients',
    '{}', null, 'Hi', '[]', '{}') $$,
  '42501', null, 'a disabled user cannot create campaigns');
create temp table camp as
  select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'active_patients', '{}', null,
    'Practice news', '[{"e164":"+27821120001","country":"ZA","body":"Practice news","segments":1},
                       {"e164":"+27821120002","country":"ZA","body":"Practice news","segments":1}]', '{"invalid":1}');
grant select on camp to authenticated;
select is((select recipient_count from camp), 2, 'staff create a campaign for patients');
select is((select status from public.sms_campaigns where id = (select id from camp)), 'draft', 'campaigns start as drafts');

select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.approve_sms_campaign((select id from camp), (select snapshot_sha256 from camp), 2, 2, 2, pg_temp.local_at(1, 9)) $$,
  '42501', null, 'staff cannot approve');
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.approve_sms_campaign((select id from camp), repeat('0', 64), 2, 2, 2, pg_temp.local_at(1, 9)) $$,
  'PT409', null, 'a different snapshot is refused');
select throws_ok($$ select public.approve_sms_campaign((select id from camp), (select snapshot_sha256 from camp), 2, 2, 1, pg_temp.local_at(1, 9)) $$,
  'PT409', null, 'a different estimate is refused');
reset role;
update public.messaging_settings set daily_credit_limit = 1 where id = 1;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.approve_sms_campaign((select id from camp), (select snapshot_sha256 from camp), 2, 2, 2, pg_temp.local_at(1, 9)) $$,
  'PT422', 'campaign_over_daily_limit', 'a campaign larger than one day''s allowance is refused, not spread over days');
reset role;
update public.messaging_settings set daily_credit_limit = 300 where id = 1;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select is(public.approve_sms_campaign((select id from camp), (select snapshot_sha256 from camp), 2, 2, 2, pg_temp.local_at(1, 9)),
  'scheduled', 'the doctor approves exactly what was previewed');
select is((select count(*)::int from public.sms_dispatches where campaign_id = (select id from camp) and status = 'queued'), 2,
  'approval queues the snapshot');
select throws_ok($$ select public.approve_sms_campaign((select id from camp), (select snapshot_sha256 from camp), 2, 2, 2, pg_temp.local_at(1, 9)) $$,
  'PT409', null, 'a campaign is approved once');
select ok((select bool_and(send_before = pg_temp.local_at(2, 0)) from public.sms_dispatches where campaign_id = (select id from camp)),
  'approved messages may only be sent on their scheduled day');
reset role; -- the allowance is server-only
select is((select day_committed from public.sms_campaign_allowance(pg_temp.local_at(1, 10)))
          - (select day_committed from public.sms_campaign_allowance(pg_temp.local_at(2, 10))), 2::numeric,
  'an approved campaign is counted against its own day only');

-- A second campaign competes with the first for the same day and month.
reset role;
create temp table camp2 as
  select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'active_patients', '{}', null,
    'More news', '[{"e164":"+27821120003","country":"ZA","body":"More news","segments":1},
                   {"e164":"+27821120004","country":"ZA","body":"More news","segments":1}]', '{}');
grant select on camp2 to authenticated;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.approve_sms_campaign((select id from camp2), (select snapshot_sha256 from camp2), 2, 2, 2, pg_temp.local_at(1, 19)) $$,
  '22023', 'campaign_starts_too_late', 'a campaign must start by 18:00 so it finishes the same day');
reset role;
update public.messaging_settings
   set daily_credit_limit = (select day_committed + day_reserve + 1 from public.sms_campaign_allowance(pg_temp.local_at(1, 10)))
 where id = 1;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.approve_sms_campaign((select id from camp2), (select snapshot_sha256 from camp2), 2, 2, 2, pg_temp.local_at(1, 10)) $$,
  'PT422', 'campaign_over_daily_allowance', 'a campaign that does not fit in what is left of its day is refused');
reset role;
update public.messaging_settings set daily_credit_limit = 300,
       monthly_credit_limit = (select month_committed + month_reserve + 1 from public.sms_campaign_allowance(pg_temp.local_at(2, 10)))
 where id = 1;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.approve_sms_campaign((select id from camp2), (select snapshot_sha256 from camp2), 2, 2, 2, pg_temp.local_at(2, 10)) $$,
  'PT422', 'campaign_over_monthly_allowance', 'a campaign that does not fit in what is left of its month is refused');
reset role;
update public.messaging_settings set monthly_credit_limit = 3000 where id = 1;
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select is(public.approve_sms_campaign((select id from camp2), (select snapshot_sha256 from camp2), 2, 2, 2, pg_temp.local_at(2, 10)),
  'scheduled', 'a campaign that fits on another day is approved');

select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select is(public.cancel_sms_campaign((select id from camp)), 2, 'staff can cancel before sending');
select is((select count(*)::int from public.sms_dispatches where campaign_id = (select id from camp) and status = 'cancelled'), 2,
  'cancelled messages never go out');

-- Messages still queued when their day ends are settled, not carried over.
reset role;
update public.sms_dispatches set send_after = now() - interval '2 hours', send_before = now() - interval '1 second'
 where campaign_id = (select id from camp2);
select pg_temp.as_service();
select count(*) from public.claim_sms_dispatches(1, 60);
reset role;
select is((select string_agg(distinct status || ':' || last_error, ',') from public.sms_dispatches where campaign_id = (select id from camp2)),
  'stale:send_window_closed', 'a campaign never spills into the next day');
select is((select status from public.sms_campaigns where id = (select id from camp2)), 'completed', 'and the campaign is closed');

-- ── 57-59: settings are doctor-only and allowlisted ────────────────────────
select throws_ok($$ select public.update_messaging_settings('{"sms_enabled": false}') $$, '42501', null, 'staff cannot change messaging settings');
select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.update_messaging_settings('{"sms_api_token": "x"}') $$, '22023', null, 'unknown settings are refused');
select lives_ok($$ select public.update_messaging_settings('{"reminders_enabled": true}') $$, 'the doctor changes settings');

-- ── 60-63: dates of birth are derived carefully and never invented ─────────
reset role;
select is((select outcome from public.sa_id_birth_date('8001015009087', false, '2026-12-08')), 'derived', 'a valid SA ID gives a date');
select is((select outcome from public.sa_id_birth_date('8001015009088', false, '2026-12-08')), 'checksum_invalid', 'a bad check digit gives nothing');
select pg_temp.as_service();
select ok((select patients from public.backfill_patient_dates_of_birth(false) where outcome = 'derived') >= 1
          and (select date_of_birth from public.patients where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') is null,
  'the backfill dry run reports and writes nothing');
select pg_temp.impersonate('44444444-4444-4444-4444-444444444444');
select throws_ok($$ select public.set_patient_date_of_birth('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '1980-01-01') $$,
  '42501', null, 'a disabled user cannot set a date of birth');

-- ── Birthdays for minors: only through a verified guardian ────────────────
reset role;
insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, phone, address, is_minor, id_country) values
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'NKA-2026-920004', 'Nkanyezi Private Hospital', 'Miss', 'Young', 'Child', 'P1000004', 'passport', '+27820000005', '5 Test Street', true, 'ZW'),
  ('ffffffff-ffff-ffff-ffff-ffffffffffff', 'NKA-2026-920005', 'Nkanyezi Private Hospital', 'Mr', 'Stale', 'Flag', 'P1000005', 'passport', '+27820000006', '6 Test Street', false, 'ZW');
update public.patients set date_of_birth = date_trunc('year', now())::date - interval '11 years' + interval '5 months 14 days',
       date_of_birth_source = 'verified'
 where id in ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'ffffffff-ffff-ffff-ffff-ffffffffffff');
insert into public.patient_communication_preferences (patient_id, sms_birthday) values
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', true), ('ffffffff-ffff-ffff-ffff-ffffffffffff', true);
create temp table bday as
  select (date_trunc('year', now())::date + interval '5 months 14 days')::date as d;
grant select on bday to authenticated, service_role;
select ok(not has_table_privilege('authenticated', 'public.patient_sms_guardians', 'INSERT'), 'guardian contacts change only through the audited RPC');
select pg_temp.as_service();
select ok(not exists (select 1 from public.due_birthday_patients((select d from bday)) where patient_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  'a minor with no verified guardian gets no birthday SMS, even with a number on file');
select ok(not exists (select 1 from public.due_birthday_patients((select d from bday)) where patient_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'),
  'a child under 18 by date of birth is treated as a minor despite a stale flag');
select pg_temp.impersonate('44444444-4444-4444-4444-444444444444');
select throws_ok($$ select public.set_patient_sms_guardian('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'Parent One', '+27830000099', 'parent', 'identity_document_and_birth_certificate') $$,
  '42501', null, 'a disabled user cannot record a guardian');
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.set_patient_sms_guardian('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Someone', '+27830000098', 'parent', 'identity_document_and_birth_certificate') $$,
  '22023', null, 'guardian contacts are for minors only');
select lives_ok($$ select public.set_patient_sms_guardian('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'Parent One', '+27830000099', 'parent', 'identity_document_and_birth_certificate') $$,
  'staff record a verified parent');
select pg_temp.as_service();
select is((select phone from public.due_birthday_patients((select d from bday)) where patient_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  '+27830000099', 'the birthday SMS goes to the verified guardian, not the number on the child''s file');
reset role;
update public.messaging_settings set birthday_minor_policy = 'skip' where id = 1;
select pg_temp.as_service();
select ok(not exists (select 1 from public.due_birthday_patients((select d from bday)) where patient_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  'the skip policy sends nothing to minors');
reset role;
update public.messaging_settings set birthday_minor_policy = 'guardian' where id = 1;
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select public.revoke_patient_sms_guardian('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee');
select pg_temp.as_service();
select ok(not exists (select 1 from public.due_birthday_patients((select d from bday)) where patient_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'),
  'a revoked guardian receives nothing');

-- Staff-facing preference changes (the patient profile's Communications card)
reset role;
select pg_temp.impersonate('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select public.set_patient_communication_preferences('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true, true, true, true) $$,
  '42501', null, 'admin cannot change a patient''s communication preferences');
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.set_patient_communication_preferences('99999999-9999-9999-9999-999999999999', true, true, true, true) $$,
  'PT404', null, 'preferences for an unknown patient are refused');
select lives_ok($$ select public.set_patient_communication_preferences('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true, false, true, true) $$,
  'staff record a birthday opt-in');
reset role;
select is((select (sms_birthday, sms_announcements, updated_by)::text from public.patient_communication_preferences
            where patient_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  '(t,f,22222222-2222-2222-2222-222222222222)', 'the opt-in is stored with the staff member who recorded it');
select ok(exists (select 1 from public.audit_log_outbox
                   where payload_json ->> 'action' = 'communication_preferences_update'
                     and payload_json ->> 'patientId' = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  'the preference change is audited');
select ok(exists (select 1 from public.audit_log_outbox
                   where payload_json ->> 'action' in ('patient_sms_guardian_set', 'patient_sms_guardian_revoked')
                     and payload_json ->> 'patientId' = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
                   group by payload_json ->> 'patientId' having count(distinct payload_json ->> 'action') = 2),
  'recording and revoking a guardian are both audited');
select ok(not has_function_privilege('anon', 'public.set_patient_communication_preferences(uuid, boolean, boolean, boolean, boolean)', 'EXECUTE'),
  'anon cannot change preferences');

-- ── 64-66: birthdays respect opt-in and the leap-day policy ────────────────
reset role;
select pg_temp.as_service();
select ok(exists (select 1 from public.due_birthday_patients('2027-02-28') where patient_id = 'cccccccc-cccc-cccc-cccc-cccccccccccc'),
  '29 February birthdays fall on 28 February in other years (default policy)');
select ok(not exists (select 1 from public.due_birthday_patients('2027-02-28') where patient_id = 'dddddddd-dddd-dddd-dddd-dddddddddddd'),
  'patients who did not opt in get no birthday SMS');
select results_eq($$ select public.consume_rate_limit('test:bucket', 2, 60) from generate_series(1, 3) $$,
  $$ values (true), (true), (false) $$, 'the shared rate limiter counts across calls');

select * from finish();
rollback;
