begin;
select plan(8);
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
select * from finish();
rollback;
