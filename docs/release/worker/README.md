# Five-minute communications worker (pg_cron + pg_net)

**Status: Verified locally; awaiting production installation (gate G5) and
the owner's approval.** Production does not have `pg_cron` or `pg_net`
installed (8 December inspection; refresh with inspection q02).

The Vercel cron in `vercel.json` (daily, 06:15 UTC) stays as a fallback only.
Same-day reminders and closure campaigns need the five-minute tick.

## What was qualified

`scripts/release/qualify-worker.sh` ran against the production build of the
app (`next start`) on the local Supabase stack. That stack uses the
supabase/postgres 17.12 image, `pg_cron` 1.6.4 and `pg_net` 0.20.4. Evidence:
`evidence/qualify-worker.log`.

| Requirement | Result |
| --- | --- |
| Availability | Both extensions ship with the Supabase Postgres image. `cron.database_name` = `postgres`. Production availability is shown by inspection q02 (`default_version` non-null). |
| Authenticated call | No secret: 401. Wrong secret: 401. Bearer secret read from Vault at run time: 200 `ok: true`. |
| Secret storage | Vault secret `dtm_cron_secret`. The job text references it by name and does not contain it. `anon` and `authenticated` cannot read `vault.decrypted_secrets`. |
| Schedule | The production job definition, run every minute for the test: 2 of 2 cron runs succeeded, with 2 tick responses of 200 `ok: true`. |
| Overlap | 5 ticks fired at the same instant: 5 of 5 returned 200 `ok: true`. Double sends are prevented in the database, not by the scheduler. Claims are atomic, every message has a dedupe key, and claims lease for 120 s. Qualified in pgTAP: `patient_communications`, `sms_campaign_stress`. |
| Time limits | pg_net timeout is 55 s. The route's `maxDuration` is 60 s. The tick budget is 45 s, and new provider batches start only while more than 20 s remain. A call that outlives its timeout is recorded with `timed_out = true` and an error message; nothing hangs. |
| Failed-worker recovery | A tick killed mid-run leaves at most one claimed batch. Its lease expires and the message is reconciled by provider reference, never resent blindly (`record_sms_reconcile`, pgTAP). The next tick runs normally. pg_cron does not depend on the previous run, because `net.http_post` is asynchronous. |
| Monitoring | `monitoring.sql` shows the last successful tick, ok, errored and failed calls in the last hour, failed cron runs, whether the job is active, due messages waiting, the oldest due message, and messages needing review. |
| Alerting | `watchdog.sql` e-mails the practice through the approved Resend account when no tick has succeeded for 20 minutes. Run every two hours, it sends at most 12 a day. It contains no patient data. Locally it sent nothing while healthy and exactly one alert after ticks stopped. |
| Suspend and resume | `cron.alter_job(..., active := false)` stopped runs for a full minute with no runs. `active := true` resumed them. The definition is kept. |
| Removal | `cron.unschedule` leaves no `dtm-%` jobs. |
| Completion within the window | Campaign batches are 100 messages, one provider call each. 1,700 recipients make 17 calls. One tick sends for at least 25 s, so the campaign finishes in one tick if a Zoom Connect bulk call takes 1.5 s or less, and in about 4 ticks (20 minutes) at 5 s. Database-side claiming of 1,700 messages was qualified in `sms_campaign_stress`. **Zoom Connect's real bulk latency: awaiting external qualification** (`../05-zoom-connect-qualification.md`, step 6). |

Not covered locally: TLS to the real Vercel host, Vercel's real cold-start
time, and Supabase's outbound network. These are checked at gate G5 with the
401 call below before any authenticated job is scheduled.

## Production commands (gate G5, after approval)

1. Install from the dashboard: Database → Extensions → `pg_cron`, then `pg_net`.
2. Add the secrets in the dashboard (Project Settings → Vault → Add new
   secret), not in the SQL editor, so their values never enter query text:
   - `dtm_cron_secret`: the Vercel production `CRON_SECRET`;
   - `dtm_alert_api_key`: a Resend API key restricted to sending.
3. Prove reachability and that the route is closed. Expect 401:
   ```sql
   select net.http_post(url := 'https://<production host>/api/v1/internal/communications/tick', body := '{}'::jsonb, timeout_milliseconds := 55000);
   select status_code, timed_out, error_msg from net._http_response order by id desc limit 1;
   ```
4. Schedule the tick:
   ```sql
   select cron.schedule('dtm-communications-tick', '*/5 * * * *', $job$
     select net.http_post(
       url := 'https://<production host>/api/v1/internal/communications/tick',
       headers := jsonb_build_object('Authorization', 'Bearer ' ||
         (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_cron_secret')),
       body := '{}'::jsonb,
       timeout_milliseconds := 55000);
   $job$);
   ```
5. After 10 minutes, run `monitoring.sql`. Expect `last_successful_tick`
   within 5 minutes and `failed_calls_last_hour` equal to 1 (the 401 from
   step 3).
6. Schedule the watchdog, with `<OWNER_ALERT_ADDRESS>` replaced:
   ```sql
   select cron.schedule('dtm-worker-watchdog', '17 */2 * * *', $job$ <contents of watchdog.sql> $job$);
   ```

With SMS switched off (gate G6 closed), a successful tick sends nothing. It only
expires queued items whose send window has closed.

## Suspend, resume, roll back

```sql
select cron.alter_job(jobid, active := false) from cron.job where jobname like 'dtm-%';  -- suspend
select cron.alter_job(jobid, active := true)  from cron.job where jobname like 'dtm-%';  -- resume
select cron.unschedule(jobname) from cron.job where jobname like 'dtm-%';               -- remove
```

Suspend the watchdog with the tick, or it will alert. To stop **sending**,
use the SMS switch in `/messages`, not the scheduler: queued messages then
wait, and the tick keeps settling delivery reports. Dropping the extensions
(`drop extension pg_net; drop extension pg_cron;`) is the full rollback. It
touches no application table.
