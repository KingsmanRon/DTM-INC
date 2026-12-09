#!/usr/bin/env bash
# Qualifies the five-minute communications worker path on the local stack:
# pg_cron schedules, pg_net calls the deployed tick route over HTTP with the
# bearer secret read from Vault, and the database records every outcome.
#
# Needs: the local Supabase stack, the app running (`next start -H 0.0.0.0`)
# with CRON_SECRET from .env.local. Uses no production system and sends no SMS
# (SMS is off and no Zoom Connect credentials exist locally).
#
# Evidence: docs/release/worker/evidence/qualify-worker.log
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
EV="$ROOT/docs/release/worker/evidence"; mkdir -p "$EV"
DB=${REHEARSAL_DB_CONTAINER:-supabase_db_dtm-inc}
# The app as seen from inside the database container (docker network gateway).
GW=$(docker network inspect "$(docker inspect "$DB" -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')" -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
APP="http://$GW:3000"
TICK="$APP/api/v1/internal/communications/tick"
SECRET=$(grep '^CRON_SECRET=' .env.local | cut -d= -f2-)

psqlq() { docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -At -F $'\t' "$@"; }
step() { echo; echo "== $(date -u +%H:%M:%S) $*"; }
wait_until_next_minute() { sleep $(( 62 - $(date +%-S) )); }
# Waits for a pg_net request to finish and prints status, timed_out, error and the start of the body.
response() {
  for _ in $(seq 1 30); do
    out=$(psqlq -c "select coalesce(status_code::text, '-'), coalesce(timed_out::text, '-'), coalesce(error_msg, '-'), left(coalesce(content, ''), 60) from net._http_response where id = $1")
    [ -n "$out" ] && { echo "$out"; return; }
    sleep 1
  done
  echo "no response recorded"
}

# A slow endpoint for the timeout case and a capture endpoint standing in for
# the alert e-mail API. Both run on this machine only.
node -e '
const http = require("http");
http.createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/slow") return setTimeout(() => res.end("late"), 10000);
    require("fs").appendFileSync(process.argv[1], JSON.stringify({ url: req.url, auth: req.headers.authorization ? "Bearer <redacted>" : null, body: JSON.parse(body || "{}") }) + "\n");
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: "captured" }));
  });
}).listen(3999, "0.0.0.0");' "$EV/alert-capture.jsonl" &
STUB=$!
trap 'kill $STUB 2>/dev/null || true; psqlq -q -c "select cron.unschedule(jobname) from cron.job where jobname like '"'"'dtm-%'"'"'" >/dev/null 2>&1 || true' EXIT
rm -f "$EV/alert-capture.jsonl"

exec > >(tee "$EV/qualify-worker.log") 2>&1
echo "DTM worker qualification $(date -u +%FT%TZ) on $(git rev-parse --short HEAD); app at $APP"

step "1. Extensions available and installed (production: install only at gate G5, with approval)"
psqlq -c "select name, default_version from pg_available_extensions where name in ('pg_cron', 'pg_net') order by 1"
psqlq -q -c "create extension if not exists pg_cron" -c "create extension if not exists pg_net"
psqlq -c "select extname, extversion from pg_extension where extname in ('pg_cron', 'pg_net', 'supabase_vault') order by 1"
psqlq -c "show cron.database_name" -c "select 'pg_net ttl', current_setting('pg_net.ttl', true)"

step "2. Secret stored in Vault, never in the job text"
psqlq -q -c "delete from vault.secrets where name in ('dtm_cron_secret', 'dtm_alert_api_key')"
psqlq -q -c "select vault.create_secret('$SECRET', 'dtm_cron_secret', 'Bearer secret for the communications tick')" >/dev/null
psqlq -q -c "select vault.create_secret('local-alert-key', 'dtm_alert_api_key', 'Alert e-mail API key')" >/dev/null
psqlq -c "select name, length(decrypted_secret) > 20 as stored from vault.decrypted_secrets where name = 'dtm_cron_secret'"
psqlq -c "select 'roles other than postgres/service_role that can read decrypted secrets', count(*) from pg_roles r where r.rolname in ('anon', 'authenticated') and has_table_privilege(r.rolname, 'vault.decrypted_secrets', 'SELECT')"

step "3. Authenticated HTTPS call shape: refused without the secret, accepted with it"
id=$(psqlq -c "select net.http_post(url := '$TICK', body := '{}'::jsonb, timeout_milliseconds := 55000)")
echo "   without secret: $(response "$id")"
id=$(psqlq -c "select net.http_post(url := '$TICK', headers := jsonb_build_object('Authorization', 'Bearer wrong'), body := '{}'::jsonb, timeout_milliseconds := 55000)")
echo "   wrong secret:   $(response "$id")"
id=$(psqlq -c "select net.http_post(url := '$TICK', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_cron_secret')), body := '{}'::jsonb, timeout_milliseconds := 55000)")
echo "   Vault secret:   $(response "$id")"

step "4. The production job definition, scheduled every minute here (every five in production)"
JOB_SQL="select net.http_post(
    url := '$TICK',
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000);"
psqlq -c "select cron.schedule('dtm-communications-tick', '* * * * *', \$job\$$JOB_SQL\$job\$)"
psqlq -c "select jobname, schedule, active, position('Bearer ' in command) > 0 as reads_secret_at_run_time, position('$SECRET' in command) = 0 as secret_not_in_job_text from cron.job where jobname = 'dtm-communications-tick'"
before=$(psqlq -c "select coalesce(max(id), 0) from net._http_response")
wait_until_next_minute; wait_until_next_minute; sleep 5
psqlq -c "select 'cron runs', status, count(*) from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'dtm-communications-tick') group by status"
psqlq -c "select 'tick responses since scheduling', status_code, (content like '{\"ok\":true%') as ok, count(*) from net._http_response where id > $before group by 2, 3"

step "5. Overlap: five ticks at the same instant (claims are atomic; each run completes)"
before=$(psqlq -c "select coalesce(max(id), 0) from net._http_response")
psqlq -q -c "select net.http_post(url := '$TICK', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_cron_secret')), body := '{}'::jsonb, timeout_milliseconds := 55000) from generate_series(1, 5)" >/dev/null
sleep 8
psqlq -c "select 'concurrent tick responses', status_code, (content like '{\"ok\":true%') as ok, count(*) from net._http_response where id > $before group by 2, 3"

step "6. Time limit: a call that outlives its timeout is recorded as a failure, not left hanging"
id=$(psqlq -c "select net.http_get(url := 'http://$GW:3999/slow', timeout_milliseconds := 3000)")
sleep 5; echo "   slow endpoint, 3 s timeout: $(response "$id")"

step "7. Suspend and resume without losing the job definition"
psqlq -q -c "select cron.alter_job((select jobid from cron.job where jobname = 'dtm-communications-tick'), active := false)"
n0=$(psqlq -c "select count(*) from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'dtm-communications-tick')")
wait_until_next_minute; sleep 5
n1=$(psqlq -c "select count(*) from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'dtm-communications-tick')")
echo "   suspended for a full minute: runs before $n0, after $n1"
psqlq -q -c "select cron.alter_job((select jobid from cron.job where jobname = 'dtm-communications-tick'), active := true)"
wait_until_next_minute; sleep 5
n2=$(psqlq -c "select count(*) from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'dtm-communications-tick')")
echo "   resumed: runs now $n2"

step "8. Monitoring query (the health check in the runbook)"
psqlq -f - < docs/release/worker/monitoring.sql

step "9. Watchdog alert: fires when no successful tick in 20 minutes (capture endpoint in place of the e-mail API)"
WATCHDOG=$(sed -e "s|https://api.resend.com/emails|http://$GW:3999/emails|" docs/release/worker/watchdog.sql)
# Healthy: a successful tick exists, so the watchdog sends nothing.
psqlq -q -c "$WATCHDOG" >/dev/null
sleep 3; echo "   healthy, alerts captured: $( [ -f "$EV/alert-capture.jsonl" ] && wc -l < "$EV/alert-capture.jsonl" || echo 0)"
# Unhealthy: stop the tick and age out the responses (local database only).
psqlq -q -c "select cron.alter_job((select jobid from cron.job where jobname = 'dtm-communications-tick'), active := false)" \
         -c "update net._http_response set created = created - interval '1 hour'"
psqlq -q -c "$WATCHDOG" >/dev/null
sleep 3; echo "   no tick for 20 minutes, alerts captured: $(wc -l < "$EV/alert-capture.jsonl")"
head -1 "$EV/alert-capture.jsonl"

step "10. Remove the jobs (the production rollback for gate G5)"
psqlq -c "select cron.unschedule(jobname) from cron.job where jobname like 'dtm-%'"
psqlq -c "select 'dtm jobs left', count(*) from cron.job where jobname like 'dtm-%'"
echo; echo "Worker qualification complete."
