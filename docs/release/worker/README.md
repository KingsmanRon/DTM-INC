# DTM communications operations

## Production baseline, 11 December 2026

The DTM Vercel team uses Hobby. Production commit 5847679 has four active legacy jobs. Communications requests 06:15 UTC daily (08:15 SAST). Hobby schedules have hour-level precision. The route excludes browser-session middleware and the custom domain accepts requests. Both missing and invalid authorisation returned 401. Vercel exposes one hour of runtime history on this team. Supabase gateway logs show the first full worker sequence in the inspected 07:00–09:23 SAST window at 09:10, followed by calls at 09:14, 09:19 and 09:20. Those logs cannot identify the caller. The Vercel dashboard had no invocation metric for the legacy job. A manual Vercel run at 09:19 SAST left the original one-recipient campaign queued with `insufficient_credits`, no provider ID and no recorded actual charge. Released claims decrement the attempts counter.

Supabase contained zero active cron jobs at inspection. Both application roles could read the pg_net request queue. The only other routine found referencing net.http was the managed grant helper. A rolled-back rehearsal on the managed production engine created the disabled job and confirmed both application roles lacked access to the private HTTP schema. No job persisted. Inventory found no cron consumers, webhook triggers, external SQL dependencies or deployed Edge Functions using pg_net. Review external clients before removing it separately with RESTRICT. Keep real authentication headers out of that queue.

## Five-minute scheduler

1. Provision the same production CRON_SECRET in Supabase Vault's secret-entry form under `dtm_cron_secret`. If its original value is unavailable, coordinate a rotation with every Vercel job that shares it. Never paste values into queries, logs or tickets.
2. Apply the telemetry migration and deploy compatible code in the qualification environment. Test the private synchronous HTTP extension and its schema grants. In production apply the approved migration before the compatible application. Existing scheduled sends should be isolated to the authorised test recipients during acceptance.
3. Run `install-scheduler.sql` with database administrative access. It creates a disabled job and a private synchronous HTTP client. The target is fixed and TLS verification is enabled. The only scheduled SQL is `select dtm_scheduler.tick()`. No request is written to pg_net. Check `pg_extension.extnamespace` and deny schema access to anon/authenticated. Verify Vault entries by name only.
4. Verify the approved test's send window, provider balance, automation settings and pending audience. Enable the job using the following statement. Keep the Vercel daily fallback on Hobby and retain both audit jobs and the document backup job.

```sql
select cron.alter_job(jobid, active := true)
from cron.job where jobname = 'dtm-communications-tick' and command = 'select dtm_scheduler.tick()';
```

Check cron.job_run_details alongside monitoring.sql. Match three distinct automatic start times to successful app runs, spaced five minutes apart. A manual tick does not count. Verify provider acceptance, final delivery, actual cost and exactly one dispatch for the original campaign. Schedule a new, consented practice-owned test number through DTM and measure scheduled-to-submitted latency. If the original window closes, preserve its terminal state and investigate with the doctor. Never resubmit an uncertain outcome. Exercise bulk only with synthetic fixtures and the fake provider.

## Independent alerts

Configure the practice monitoring system to scrape the read-only metrics route every minute. Provision a dedicated high-entropy COMMUNICATIONS_MONITOR_SECRET in Vercel and mount its value as a secret file in the monitoring service. The response exposes aggregate numbers only. Install alerts.yml as a Prometheus rule file and load the following scrape configuration:

```yaml
scrape_configs:
  - job_name: dtm-communications
    scrape_interval: 1m
    scrape_timeout: 25s
    scheme: https
    metrics_path: /api/v1/internal/communications/metrics
    authorization:
      credentials_file: /run/secrets/dtm_communications_monitor
    static_configs:
      - targets: [dtmhealth.co.za]
```

Add a child route under the existing Alertmanager route, using the agreed operational receiver. Group per alert condition and repeat at most once every four hours during an uninterrupted incident:

```yaml
- matchers: ['service="dtm-communications"']
  receiver: dtm-operations
  group_by: [alertname, service]
  group_wait: 10s
  group_interval: 5m
  repeat_interval: 4h
```

Test the receiver with synthetic conditions, including a stopped worker and unreachable metrics route. Confirm one initial notification, cooldown and recovery. Never attach request headers, recipients or provider response bodies.

## Rollback

Disable only the communications schedule with `cron.alter_job(jobid, active := false)` for the named job. If dispatch must also stop, the doctor can use the SMS switch. Retain telemetry and the existing outbox. Restore the previous Vercel deployment when required. Reconcile provider-accepted and uncertain claims before resuming. Keep alerting active during rollback.
