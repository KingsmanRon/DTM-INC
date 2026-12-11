begin;
create extension if not exists pgtap with schema extensions;
select plan(12);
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
select * from finish();
rollback;
