-- pgTAP suite for native referrals (20261208090300): capture, lifecycle,
-- history, matching, booking, invitations, documents, backup coverage and the
-- ACCESS adapter. Synthetic data only. One transaction, rolled back.

begin;

create extension if not exists pgtap with schema extensions;

select plan(53);

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated', 'doctor@test.local'),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated', 'staff@test.local'),
  ('00000000-0000-0000-0000-000000000000', '33333333-3333-3333-3333-333333333333', 'authenticated', 'authenticated', 'admin@test.local');
insert into public.app_users (id, email, full_name, role_id, status) values
  ('11111111-1111-1111-1111-111111111111', 'doctor@test.local', 'Test Doctor', (select id from public.roles where name = 'doctor'), 'active'),
  ('22222222-2222-2222-2222-222222222222', 'staff@test.local',  'Test Staff',  (select id from public.roles where name = 'staff'),  'active'),
  ('33333333-3333-3333-3333-333333333333', 'admin@test.local',  'Test Admin',  (select id from public.roles where name = 'admin'),  'active');
insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, phone, address)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'NKA-2026-940001', 'Nkanyezi Private Hospital', 'Mr', 'Synthetic', 'Patient',
        '8001015009087', 'sa_id', '+27820000201', '1 Test Street');

select set_config('test.t1', ((date_trunc('week', now() at time zone 'Africa/Johannesburg') + interval '7 days 09:00')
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
create or replace function pg_temp.fields(p_identifier text) returns jsonb language sql as $$
  select jsonb_build_object('patient_given_name', 'Synthetic', 'patient_family_name', 'Patient',
    'patient_identifier', p_identifier, 'patient_phone', '+27820000201',
    'referrer_name', 'Dr Fixture', 'referrer_type', 'gp', 'reason', 'Synthetic reason', 'urgency', 'routine');
$$;
grant execute on function pg_temp.fields(text) to authenticated, service_role;

-- ── 1-9: no direct writes; server-only functions stay server-only ──────────
select ok(not has_table_privilege('anon', 'public.referrals', 'SELECT'), 'anon cannot read referrals');
select ok(not has_table_privilege('authenticated', 'public.referrals', 'INSERT'), 'signed-in users cannot insert referrals');
select ok(not has_table_privilege('authenticated', 'public.referrals', 'UPDATE'), 'signed-in users cannot update referrals');
select ok(not has_table_privilege('authenticated', 'public.referral_events', 'INSERT'), 'history is written only by the functions');
select ok(not has_column_privilege('authenticated', 'public.referrer_invitations', 'token_sha256', 'SELECT'), 'invitation token hashes are not readable');
select ok(not has_function_privilege('anon', 'public.submit_referral_via_invitation(text,jsonb)', 'EXECUTE'), 'anon cannot submit directly');
select ok(not has_function_privilege('authenticated', 'public.finalize_referral_document(uuid,uuid,text,text,bigint,text,text)', 'EXECUTE'), 'documents are registered by the server only');
select ok(not has_function_privilege('authenticated', 'public.open_referral_document(uuid,uuid)', 'EXECUTE'), 'document URLs are signed by the server only');
select ok(not has_function_privilege('anon', 'public.create_referral(public.referral_source,jsonb)', 'EXECUTE'), 'anon cannot capture referrals');

-- ── 10-14: reception capture ────────────────────────────────────────────────
select pg_temp.impersonate('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select * from public.create_referral('reception_phone', pg_temp.fields(null)) $$, '42501', null, 'admin cannot capture referrals');
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select * from public.create_referral('referrer_intake', pg_temp.fields(null)) $$, '22023', null,
  'reception cannot pretend a referral came through an invitation');
create temp table r1 as select * from public.create_referral('reception_phone', pg_temp.fields('8001015009087'));
grant select on r1 to service_role;
select matches((select reference from r1), '^RF-[0-9]{6}$', 'a referral gets a unique RF- reference');
select is((select suggested_patient_id from public.referrals where id = (select id from r1)),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'an exact identity match is suggested, not linked');
select is((select link_status::text || ':' || status::text from public.referrals where id = (select id from r1)),
  'unlinked:received', 'a new referral is received and unlinked');

-- ── 15-22: lifecycle is enforced by the database ───────────────────────────
select throws_ok($$ select * from public.transition_referral((select id from r1), 'completed', null) $$, 'PT409', null,
  'received cannot jump to completed');
select throws_ok($$ select * from public.transition_referral((select id from r1), 'appointment_booked', null) $$, 'PT409', null,
  'appointment_booked is reached only by booking');
select throws_ok($$ select * from public.transition_referral((select id from r1), 'declined', null) $$, '22023', null,
  'declining needs a reason');
select lives_ok($$ select * from public.transition_referral((select id from r1), 'under_review', null) $$, 'received → under_review');
select throws_ok($$ select * from public.transition_referral((select id from r1), 'awaiting_information', '') $$, '22023', null,
  'asking for information says what is needed');
select lives_ok($$ select * from public.transition_referral((select id from r1), 'awaiting_information', 'Please send the scan report') $$,
  'under_review → awaiting_information');
select lives_ok($$ select * from public.transition_referral((select id from r1), 'accepted', null) $$, 'awaiting_information → accepted');
select is((select array_agg(to_status::text order by id) from public.referral_events where referral_id = (select id from r1)),
  array['received', 'under_review', 'awaiting_information', 'accepted'], 'every transition is in the history, in order');

-- ── 23-24: history is append-only, and audited ─────────────────────────────
reset role;
select throws_ok($$ update public.referral_events set note = 'changed' where referral_id = (select id from r1) $$, '42501', null,
  'history cannot be edited, even by the owner');
select is((select count(*)::int from public.audit_log_outbox o where o.payload_json ->> 'entityId' = (select id::text from r1)
            and o.payload_json ->> 'action' in ('referral_created', 'referral_status_change')), 4, 'each change is audited');

-- ── 25-30: matching, linking and booking ───────────────────────────────────
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select is((select reasons from public.referral_patient_candidates((select id from r1)) limit 1),
  array['identifier', 'phone'], 'candidates come with the reasons they match');
select lives_ok($$ select * from public.link_referral_patient((select id from r1), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  'reception confirms the file');
select ok((select patient_referral_id is not null and link_status = 'linked' from public.referrals where id = (select id from r1)),
  'linking records the referral on the patient');
select throws_ok($$ select * from public.link_referral_patient((select id from r1), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  'PT409', null, 'a referral is linked once');
create temp table bk as select * from public.book_referral_appointment((select id from r1), 'sebokeng', 'new-consultation',
  current_setting('test.t1')::timestamptz, null, null, repeat('a', 64));
select is((select status::text from public.referrals where id = (select id from r1)), 'appointment_booked',
  'booking from the referral moves it to appointment_booked');
select is((select referral_id from public.appointments where id = (select id from bk)), (select id from r1),
  'the appointment points back to the referral');

-- ── 31-32: a cancelled first appointment sends the referral back ───────────
select public.cancel_appointment((select id from bk), 'Patient asked');
select is((select status::text from public.referrals where id = (select id from r1)), 'accepted',
  'cancelling the appointment returns the referral to accepted');
select ok(exists (select 1 from public.referral_events where referral_id = (select id from r1) and event = 'appointment_cancelled'),
  'and the history says why');

-- ── 33-40: invitations scope what an outside referrer can do ───────────────
select throws_ok($$ select * from public.issue_referrer_invitation(repeat('1', 64), 'Dr Outside', 'Outside Practice', 'gp',
    null, null, 1, 45) $$, '22023', null, 'invitations last at most 30 days');
select lives_ok($$ select * from public.issue_referrer_invitation(repeat('1', 64), 'Dr Outside', 'Outside Practice', 'gp',
    null, null, 1, 7) $$, 'reception issues a single-use invitation');
select lives_ok($$ select * from public.issue_referrer_invitation(repeat('2', 64), 'Dr Revoked', null, 'specialist',
    null, null, 5, 7) $$, 'and a second one');
select public.revoke_referrer_invitation((select id from public.referrer_invitations where referrer_name = 'Dr Revoked'));

select pg_temp.as_service();
select is((select usable from public.read_referrer_invitation(repeat('1', 64))), true, 'a fresh invitation is usable');
create temp table r2 as select * from public.submit_referral_via_invitation(repeat('1', 64),
  pg_temp.fields(null) || '{"referrer_name": "Somebody Else"}');
grant select on r2 to authenticated;
reset role;
select is((select referrer_name || '|' || source::text from public.referrals where id = (select id from r2)),
  'Dr Outside|referrer_intake', 'the referrer identity comes from the invitation, not the form');
select pg_temp.as_service();
select throws_ok($$ select * from public.submit_referral_via_invitation(repeat('1', 64), pg_temp.fields(null)) $$, 'PT403', null,
  'a used-up invitation is refused');
select throws_ok($$ select * from public.submit_referral_via_invitation(repeat('2', 64), pg_temp.fields(null)) $$, 'PT403', null,
  'a revoked invitation is refused');
select throws_ok($$ select * from public.submit_referral_via_invitation(repeat('9', 64), pg_temp.fields(null)) $$, 'PT403', null,
  'an unknown token is refused the same way');

-- ── 41-47: documents ────────────────────────────────────────────────────────
select throws_ok($$ select * from public.create_referral_upload_intent((select id from r1), null, repeat('1', 64),
    'letter.pdf', 'application/pdf', 1000) $$, '42501', null, 'an invitation cannot attach to another referral');
create temp table up1 as select * from public.create_referral_upload_intent((select id from r2), null, repeat('1', 64),
  'letter.pdf', 'application/pdf', 1000);
grant select on up1 to postgres;
select matches((select storage_key from up1), '^referrals/' || (select id::text from r2) || '/', 'objects live under the referral prefix');
select throws_ok($$ select * from public.finalize_referral_document((select intent_id from up1), null, repeat('1', 64),
    'referrals/' || (select id::text from r2) || '/other', 1000, repeat('c', 64), 'application/pdf') $$, 'PT404', null,
  'the server can only attest to the object the intent named');
select throws_ok($$ select * from public.finalize_referral_document((select intent_id from up1), null, repeat('1', 64),
    (select storage_key from up1), 999, repeat('c', 64), 'application/pdf') $$, '22023', null, 'a measured size that differs is refused');
select is((select status from public.finalize_referral_document((select intent_id from up1), null, repeat('1', 64),
  (select storage_key from up1), 1000, repeat('c', 64), 'application/pdf')), 'quarantined', 'referrer uploads start quarantined');
select is((select status from public.finalize_referral_document((select intent_id from up1), null, repeat('1', 64),
  (select storage_key from up1), 1000, repeat('c', 64), 'application/pdf')), 'quarantined', 'finalising twice is idempotent');
select ok(exists (select 1 from public.documents_pending_backup(1000) where object_kind = 'referral'),
  'referral documents are in the off-site backup queue before any patient file exists');

reset role;
create temp table doc1 as select document_id from public.referral_upload_intents where id = (select intent_id from up1);
grant select on doc1 to authenticated, service_role;
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select public.review_referral_document((select document_id from doc1), 'reject');
select pg_temp.as_service();
select throws_ok($$ select * from public.open_referral_document('22222222-2222-2222-2222-222222222222', (select document_id from doc1)) $$,
  'PT404', null, 'a rejected document is never served');
select throws_ok($$ select * from public.open_referral_document('33333333-3333-3333-3333-333333333333', (select id from public.referral_documents limit 1)) $$,
  '42501', null, 'admin cannot open referral documents');

-- ── 49-52: the ACCESS adapter keeps its contract ───────────────────────────
select ok((select not deduplicated from public.receive_access_referral(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'synthetic',
  repeat('d', 64), jsonb_build_object(
    'case_reference', 'REF-1A2B3C4D', 'referral_id', gen_random_uuid(), 'received_at', '2026-12-01T08:00:00Z',
    'patient', jsonb_build_object('given_name', 'Access', 'family_name', 'Person', 'date_of_birth', '1980-01-01'),
    'referrer', jsonb_build_object('name', 'Dr Access')))), 'ACCESS still delivers');
reset role;
select is((select r.source::text || ':' || r.status::text from public.referrals r
            join public.access_referral_inbox i on i.id = r.legacy_access_inbox_id where i.patient_family_name = 'Person'),
  'access:received', 'an ACCESS delivery lands in the native inbox');
select pg_temp.impersonate('22222222-2222-2222-2222-222222222222');
select public.transition_referral((select r.id from public.referrals r where r.source = 'access' and r.patient_family_name = 'Person'),
  'declined', 'Not this practice''s speciality');
reset role;
select set_config('test.legacy_ref', (select legacy_reference from public.referrals where source = 'access' and patient_family_name = 'Person'), true);
select pg_temp.as_service();
select is((select status::text from public.read_access_referral(null,
            current_setting('test.legacy_ref'))),
  'declined', 'ACCESS read-back reports the native decision');
select ok((select resolved_at is not null from public.read_access_referral(null,
            current_setting('test.legacy_ref'))),
  'with the time it was decided');

select * from finish();
rollback;
