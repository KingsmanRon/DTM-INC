begin;
create extension if not exists pgtap with schema extensions;
select plan(23);
select ok(not has_table_privilege('anon','public.communication_worker_runs','select'),'anonymous cannot read runs');
select ok(not has_table_privilege('authenticated','public.communication_worker_runs','insert'),'staff cannot forge a heartbeat');
select ok(not has_function_privilege('authenticated','public.communication_worker_health()','execute'),'health RPC is private');
select ok(not has_function_privilege('anon','public.finish_communication_worker_run(uuid,boolean,integer,integer,integer,integer,text)','execute'),'anonymous cannot finish runs');
insert into public.communication_worker_runs(id,started_at) values
 ('00000000-0000-4000-8000-000000000001',now()-interval '5 minutes');
select public.finish_communication_worker_run('00000000-0000-4000-8000-000000000001',false,1,0,0,1,'insufficient_credits');
select is((select consecutive_failures from public.communication_worker_health()),1::bigint,'released claim records failed worker');
select ok((select credit_halt from public.communication_worker_health()),'credit halt persists');
insert into public.communication_worker_runs(id) values ('00000000-0000-4000-8000-000000000002');
select public.finish_communication_worker_run('00000000-0000-4000-8000-000000000002',true,0,0,0,0,null);
select is((select consecutive_failures from public.communication_worker_health()),0::bigint,'success resets failure streak');
select ok((select last_success is not null from public.communication_worker_health()),'last success persisted');
insert into public.sms_dispatches(id,purpose,dedupe_key,recipient_e164,country,body,segments,estimated_credits,status,next_check_at)
values ('00000000-0000-4000-8000-000000000003','appointment_cancellation','ci-reconcile-credit','+27820000002','ZA','Fixture',1,1,'unknown',now());
select is(public.settle_sms_lookup('00000000-0000-4000-8000-000000000003',0,false,null,null,null),'unknown','first miss schedules another lookup');
select is(public.settle_sms_lookup('00000000-0000-4000-8000-000000000003',0,false,null,null,null),'ignored','concurrent miss cannot consume a second lookup');
select is(public.settle_sms_lookup('00000000-0000-4000-8000-000000000003',0,true,'ci-price','DELIVERED',2),'submitted','positive lookup settles the original claim');
select is((select actual_credits from public.sms_dispatches where provider_message_id='ci-price'),2::numeric,'provider cost preserved');
-- Provider outcomes keep a non-sensitive reason and never loop.
update public.messaging_settings set sms_enabled=true, daily_credit_limit=100, monthly_credit_limit=100 where id=1;
insert into public.sms_dispatches(id,purpose,dedupe_key,recipient_e164,country,body,segments,estimated_credits,status) values
 ('00000000-0000-4000-8000-000000000004','appointment_cancellation','ci-outcome-review','+27820000003','ZA','Fixture',1,1,'queued'),
 ('00000000-0000-4000-8000-000000000005','appointment_cancellation','ci-outcome-credit','+27820000004','ZA','Fixture',1,1,'queued');
create temp table claimed_outcomes on commit drop as select * from public.claim_sms_dispatches(10,120) where id is not null;
select is((select count(*)::int from claimed_outcomes where id in ('00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000005')),2,'both fixtures claimed');
select is(public.record_sms_results((select claim_token from claimed_outcomes limit 1), jsonb_build_array(
  jsonb_build_object('id','00000000-0000-4000-8000-000000000004','outcome','needs_review','error','http_400:INVALID_REQUEST'),
  jsonb_build_object('id','00000000-0000-4000-8000-000000000005','outcome','released','error','insufficient_credits:http_402'))),2,'both outcomes recorded');
select is((select status from public.sms_dispatches where id='00000000-0000-4000-8000-000000000004'),'needs_review','unrecognised whole-request 4xx waits for a person');
select is((select last_error from public.sms_dispatches where id='00000000-0000-4000-8000-000000000004'),'http_400:INVALID_REQUEST','status and provider code persisted');
select ok((select next_check_at is null and final_at is null from public.sms_dispatches where id='00000000-0000-4000-8000-000000000004'),'review is neither reconciled nor final');
select is((select status||'/'||last_error from public.sms_dispatches where id='00000000-0000-4000-8000-000000000005'),'queued/insufficient_credits:http_402','credit refusal requeued with its reason');
select is((select count(*)::int from public.claim_sms_dispatches(10,120) where id='00000000-0000-4000-8000-000000000004'),0,'a reviewed message is never claimed again automatically');
insert into public.communication_worker_runs(id) values ('00000000-0000-4000-8000-000000000006');
select public.finish_communication_worker_run('00000000-0000-4000-8000-000000000006',false,2,0,1,1,'provider_rejected');
select is((select halt_reason from public.communication_worker_runs where id='00000000-0000-4000-8000-000000000006'),'provider_rejected','provider rejection is a recordable halt');
-- Production's service_role cannot read appointments; the worker must still
-- record its outcome and settle lookups as service_role.
revoke select on public.appointments from service_role;
insert into public.communication_worker_runs(id) values ('00000000-0000-4000-8000-000000000007');
set local role service_role;
select lives_ok($$select public.finish_communication_worker_run('00000000-0000-4000-8000-000000000007',true,0,0,0,0,null)$$,
  'service_role records a run without reading appointments directly');
select ok((select last_success is not null from public.communication_worker_health()),'health readable as service_role');
reset role;
insert into public.sms_dispatches(id,purpose,dedupe_key,recipient_e164,country,body,segments,estimated_credits,status,next_check_at)
values ('00000000-0000-4000-8000-000000000008','appointment_cancellation','ci-settle-service','+27820000005','ZA','Fixture',1,1,'unknown',now());
set local role service_role;
select lives_ok($$select public.settle_sms_lookup('00000000-0000-4000-8000-000000000008',0,false,null,null,null)$$,
  'service_role settles an uncertain send');
reset role;
select * from finish();
rollback;
