-- Watchdog: e-mails the practice when no tick has succeeded for 20 minutes.
-- Scheduled every two hours (at most 12 e-mails a day, inside Resend Free's
-- 100 a day). Carries no patient data. The key is read from Vault at run time.
-- Replace <OWNER_ALERT_ADDRESS> before scheduling.
select net.http_post(
  url := 'https://api.resend.com/emails',
  headers := jsonb_build_object(
    'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_alert_api_key'),
    'Content-Type', 'application/json'),
  body := jsonb_build_object(
    'from', 'DTM alerts <alerts@dtmhealth.co.za>',
    'to', jsonb_build_array('<OWNER_ALERT_ADDRESS>'),
    'subject', 'DTM: the communications worker has not run for 20 minutes',
    'text', 'No successful communications tick since '
            || coalesce((select max(created) from net._http_response
                          where status_code = 200 and content like '{"ok":true%')::text, 'the last 6 hours')
            || ' (UTC). Reminders and campaigns wait until it runs again. '
            || 'Check the Vercel deployment and cron.job_run_details (docs/release/worker/README.md).'),
  timeout_milliseconds := 10000)
where not exists (
  select 1 from net._http_response
   where created > now() - interval '20 minutes'
     and status_code = 200 and content like '{"ok":true%');
