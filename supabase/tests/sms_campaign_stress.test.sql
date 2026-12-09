-- Synthetic 1,700-recipient campaign through the outbox: interrupted workers,
-- duplicate prevention, partial provider acceptance, budget exhaustion,
-- worker recovery and the end of the send day. Synthetic numbers only; no
-- provider is called (the worker's provider results are fed in directly).
-- One transaction, rolled back.

begin;

create extension if not exists pgtap with schema extensions;

select plan(24);

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'doctor@test.local'),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'staff@test.local');
insert into public.app_users (id, email, full_name, role_id, status) values
  ('11111111-1111-1111-1111-111111111111', 'doctor@test.local', 'Test Doctor', (select id from public.roles where name = 'doctor'), 'active'),
  ('22222222-2222-2222-2222-222222222222', 'staff@test.local',  'Test Staff',  (select id from public.roles where name = 'staff'),  'active');
update public.messaging_settings
   set sms_enabled = true, daily_credit_limit = 2000, monthly_credit_limit = 10000, max_campaign_credits = 2500
 where id = 1;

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
create or replace function pg_temp.local_at(p_days int, p_hour int) returns timestamptz language sql stable as $$
  select (date_trunc('day', now() at time zone 'Africa/Johannesburg') + make_interval(days => p_days, hours => p_hour))
         at time zone 'Africa/Johannesburg';
$$;
grant execute on function pg_temp.impersonate(uuid), pg_temp.as_service(), pg_temp.local_at(int, int)
  to authenticated, service_role;

-- ── Snapshot: 1,700 recipients, duplicates refused ──────────────────────────
create temp table big as
  select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'active_patients', '{}', null,
    'The rooms are closed on Friday.',
    (select jsonb_agg(jsonb_build_object('e164', '+2783' || lpad(g::text, 7, '0'), 'country', 'ZA',
                                         'body', 'The rooms are closed on Friday.', 'segments', 1))
       from generate_series(1, 1700) g),
    '{}');
grant select on big to authenticated, service_role;
select is((select recipient_count from big), 1700, '1,700 recipients are snapshotted');
select throws_ok($$ select * from public.create_sms_campaign('22222222-2222-2222-2222-222222222222', 'broadcast', 'active_patients', '{}', null,
    'Twice', '[{"e164":"+27830009999","country":"ZA","body":"Twice","segments":1},
               {"e164":"+27830009999","country":"ZA","body":"Twice","segments":1}]', '{}') $$,
  '23505', null, 'a number can appear only once in a campaign');

select pg_temp.impersonate('11111111-1111-1111-1111-111111111111');
select is(public.approve_sms_campaign((select id from big), (select snapshot_sha256 from big), 1700, 1700, 1700, pg_temp.local_at(1, 8)),
  'scheduled', 'the doctor approves the 1,700-message campaign for a day it fits in');
select throws_ok($$ select public.approve_sms_campaign((select id from big), (select snapshot_sha256 from big), 1700, 1700, 1700, pg_temp.local_at(1, 8)) $$,
  'PT409', null, 'it cannot be approved (and queued) twice');

-- The send day arrives; meanwhile the doctor lowers the daily limit to 1,200.
reset role;
update public.sms_dispatches set send_after = now() - interval '1 minute', send_before = now() + interval '6 hours'
 where campaign_id = (select id from big);
update public.messaging_settings set daily_credit_limit = 1200 where id = 1;

-- ── Worker A: partial provider acceptance ───────────────────────────────────
select pg_temp.as_service();
create temp table c1 as select * from public.claim_sms_dispatches(500, 60);
select is((select count(*)::int from c1 where id is not null), 500, 'worker A claims a batch of 500');
select is((select status from public.sms_campaigns where id = (select id from big)), 'sending', 'the campaign is sending');
select is(public.record_sms_results((select claim_token from c1 limit 1),
  (select jsonb_agg(case when rn <= 450 then jsonb_build_object('id', id, 'outcome', 'submitted', 'provider_message_id', 'zc-a-' || rn)
                         when rn <= 480 then jsonb_build_object('id', id, 'outcome', 'rejected', 'error', 'invalid destination')
                         else jsonb_build_object('id', id, 'outcome', 'unknown', 'error', 'timeout') end)
     from (select id, row_number() over (order by id) rn from c1) n)), 500, 'every result in the batch is recorded');
select is((select string_agg(status || ':' || n, ',' order by status)
             from (select status, count(*) n from public.sms_dispatches where id in (select id from c1) group by status) x),
  'failed:30,submitted:450,unknown:20', 'accepted, rejected and ambiguous messages are kept apart');

-- ── Worker B: dies mid-batch ────────────────────────────────────────────────
create temp table c2 as select * from public.claim_sms_dispatches(500, 60);
select is((select count(*)::int from c2 where id is not null), 500, 'worker B claims the next 500');
select ok(not exists (select 1 from c1 join c2 using (id)), 'no message is claimed by two workers');
select is(public.record_sms_results((select claim_token from c2 limit 1),
  (select jsonb_agg(jsonb_build_object('id', id, 'outcome', 'submitted', 'provider_message_id', 'zc-b-' || rn))
     from (select id, row_number() over (order by id) rn from c2) n where rn <= 200)), 200, 'B records 200 before it dies');
reset role;
update public.sms_dispatches set claim_expires_at = now() - interval '1 second'
 where claim_token = (select claim_token from c2 limit 1);
select pg_temp.as_service();
select is(public.expire_sms_claims(), 300, 'its 300 unrecorded claims expire as unknown, not back to the queue');
select is(public.record_sms_results((select claim_token from c2 limit 1),
  (select jsonb_agg(jsonb_build_object('id', id, 'outcome', 'submitted', 'provider_message_id', 'zc-late-' || id))
     from c2)), 0, 'a late answer from the dead worker changes nothing');

-- ── Worker C: the budget runs out ───────────────────────────────────────────
-- Committed so far: 470 (A: 450 + 20 unknown) + 500 (B) = 970 of 1,200.
create temp table c3 as select * from public.claim_sms_dispatches(500, 60);
select is((select count(*)::int from c3 where id is not null), 230, 'only what fits in the remaining 230 credits is claimed');
select ok((select bool_or(budget_blocked) from c3), 'and the worker is told the budget is exhausted');
select is(public.record_sms_results((select claim_token from c3 limit 1),
  (select jsonb_agg(jsonb_build_object('id', id, 'outcome', 'submitted', 'provider_message_id', 'zc-c-' || rn))
     from (select id, row_number() over (order by id) rn from c3) n)), 230, 'C records its batch');
create temp table c4 as select * from public.claim_sms_dispatches(500, 60);
select ok((select count(*) = 1 and bool_and(id is null and budget_blocked) from c4), 'the next tick claims nothing over budget');
select ok((select (s.spent_today) <= 1200 from public.sms_spend_status() s), 'spending never passes the daily limit');

-- ── Recovery: reconcile the 320 ambiguous messages ──────────────────────────
create temp table amb as
  select id, row_number() over (order by id) rn from public.sms_dispatches
   where campaign_id = (select id from big) and status = 'unknown';
select is((select count(*)::int from amb), 320, '320 messages have an unknown outcome');
select count(public.record_sms_reconcile(id, true, 'zc-r-' || rn, 'DELIVERED')) from amb where rn % 2 = 0;
select count(public.record_sms_reconcile(id, false, null, null)) from amb where rn % 2 = 1;
select count(public.record_sms_reconcile(id, false, null, null)) from amb where rn % 2 = 1;
select is((select string_agg(status || ':' || n, ',' order by status)
             from (select status, count(*) n from public.sms_dispatches where id in (select id from amb) group by status) x),
  'delivered:160,needs_review:160', 'found ones are recorded; the rest wait for a person, none is resent');
select is((select count(*)::int from public.sms_dispatches where campaign_id = (select id from big) and attempts > 1), 0,
  'no message was attempted twice');

-- ── The send day ends ───────────────────────────────────────────────────────
reset role;
update public.sms_dispatches set send_before = now() - interval '1 second'
 where campaign_id = (select id from big) and status = 'queued';
select pg_temp.as_service();
select count(*) from public.claim_sms_dispatches(500, 60);
select is((select count(*)::int from public.sms_dispatches
            where campaign_id = (select id from big) and status = 'stale' and last_error = 'send_window_closed'), 470,
  'the 470 that did not fit are closed, not carried into tomorrow');
select is((select status from public.sms_campaigns where id = (select id from big)), 'completed', 'the campaign is complete');
select is((select string_agg(status || ':' || n, ',' order by status)
             from (select status, count(*) n from public.sms_dispatches where campaign_id = (select id from big) group by status) x),
  'delivered:160,failed:30,needs_review:160,stale:470,submitted:880',
  'all 1,700 are accounted for exactly once');

select * from finish();
rollback;
