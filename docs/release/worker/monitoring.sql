-- Read-only. Run with service-role privileges after applying the worker migration.
select * from public.communication_worker_health();
select started_at, finished_at, ok, duration_ms, claimed, submitted, failed, released,
       awaiting_reconciliation, oldest_overdue_at, halt_reason
from public.communication_worker_runs order by started_at desc limit 20;
