#!/usr/bin/env bash
# Isolated CI database and HTTP fixture. The production URL is replaced
# before the scheduler is installed. No provider or live secret is used.
set -euo pipefail
cd "$(dirname "$0")/../.."
db=supabase_db_dtm-inc
sql() { docker exec -i "$db" psql -U postgres -XqAt -v ON_ERROR_STOP=1 "$@"; }
network=$(docker inspect "$db" -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')
gateway=$(docker network inspect "$network" -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
[[ "$gateway" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
fixture=$(mktemp -d)
node -e '
  const http = require("node:http");
  http.createServer((req,res) => {
    const ok = req.url === "/tick" && req.headers.authorization === "Bearer test-fixture-only";
    res.writeHead(ok ? 200 : 401, {"Content-Type":"application/json"});
    res.end(JSON.stringify({ok}));
  }).listen(3999,"0.0.0.0");
' &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
# Wait for the fixture to listen before making the first database call.
curl --silent --show-error --retry 5 --retry-connrefused --output /dev/null http://127.0.0.1:3999/tick
sql -c 'create extension if not exists pg_cron'
sed "s|https://dtmhealth.co.za/api/v1/internal/communications/tick|http://$gateway:3999/tick|" \
  docs/release/worker/install-scheduler.sql > "$fixture/install.sql"
! grep -Fq 'https://dtmhealth.co.za' "$fixture/install.sql" || exit 1
sql < "$fixture/install.sql"
[[ $(sql -c "select count(*) from cron.job where jobname='dtm-communications-tick' and not active") == 1 ]]
[[ $(sql -c "select has_schema_privilege('anon','dtm_scheduler','USAGE') or has_schema_privilege('authenticated','dtm_scheduler','USAGE')") == f ]]
if sql -c 'select dtm_scheduler.tick()' >/dev/null 2>&1; then exit 1; fi
sql -c "select vault.create_secret('test-fixture-only','dtm_cron_secret')" >/dev/null
sql -c 'select dtm_scheduler.tick()'
sql -c "select cron.schedule('dtm-fixture-run','2 seconds','select dtm_scheduler.tick()')" >/dev/null
for _ in {1..45}; do
  runs=$(sql -c "select count(*) from cron.job_run_details r join cron.job j using(jobid) where j.jobname='dtm-fixture-run' and r.status='succeeded'")
  if ((runs >= 3)); then break; fi
  sleep 1
done
((runs >= 3))
sql -c "select cron.unschedule('dtm-fixture-run')" >/dev/null
echo 'Private HTTP transport passed three automatic synthetic runs.'

# Two independent database connections contend for one synthetic dispatch.
sql <<'SQL'
update public.messaging_settings set sms_enabled=true, daily_credit_limit=100, monthly_credit_limit=100 where id=1;
insert into public.sms_dispatches(purpose,dedupe_key,recipient_e164,country,body,segments,estimated_credits,status)
values('appointment_cancellation','ci-concurrent-claim','+27820000001','ZA','Fixture',1,1,'queued');
SQL
claim="select count(id) from public.claim_sms_dispatches(1,120)"
sql -c "begin; $claim; select pg_sleep(1); commit" > "$fixture/a" &
first=$!
sql -c "$claim" > "$fixture/b" &
second=$!
wait "$first"; wait "$second"
[[ $(cat "$fixture/a" "$fixture/b" | sort | tr -d '\n') == 01 ]]
[[ $(sql -c "select attempts from public.sms_dispatches where dedupe_key='ci-concurrent-claim' and status='claimed'") == 1 ]]
echo 'Concurrent workers claimed the fixture exactly once.'

# The production runbook queries must parse and pass on the installed fixture.
sql < docs/release/worker/preflight.sql > "$fixture/preflight.out"
sql < docs/release/worker/verify-production.sql > "$fixture/verify.out"
awk -F'|' 'NF==2 {print "  " $0}' "$fixture/verify.out"
if awk -F'|' 'NF==2 && $1!="job active" && $2!="t" {bad=1} END {exit !bad}' "$fixture/verify.out"; then exit 1; fi
grep -qx 'job active|f' "$fixture/verify.out"
sql < docs/release/worker/scheduler-runs.sql >/dev/null
awk -F'|' '{print "  " $0}' "$fixture/preflight.out" | grep -v 'open dispatch'
[[ $(awk -F'|' 'NF==2' "$fixture/verify.out" | wc -l) -ge 15 ]]
echo 'Production verification queries passed on the fixture.'

# The paste-ready production file must match the migration and installer.
cp docs/release/worker/apply-production.sql "$fixture/apply.committed"
bash scripts/release/build-apply-production.sh
cmp -s "$fixture/apply.committed" docs/release/worker/apply-production.sql
echo 'apply-production.sql matches the reviewed migration and installer.'
sql -c "insert into supabase_migrations.schema_migrations(version, name) values ('20261211093000', 'communication_worker_health') on conflict (version) do nothing"
[[ $(sql -c "select count(*) from supabase_migrations.schema_migrations where version='20261211093000'") == 1 ]]
echo 'Migration-history row shape accepted.'
