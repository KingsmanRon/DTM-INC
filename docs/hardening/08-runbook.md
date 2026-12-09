# Deployment and rollback runbook

Every step that changes production (migrations, deploy, real SMS) needs explicit
approval from the practice owner. Nothing in this branch has been applied to
production.

For the 11 December 2026 release, `docs/release/06-deployment-runbook.md` is
the controlling sequence (gates, exact commands, CLI 3.5.0 syntax) and
`docs/release/07-rollback-runbook.md` the rollback. This document remains the
reference for the individual steps.

## 1. Order

| Step | What | Reversible? |
| --- | --- | --- |
| 0 | Read-only baseline (§2) and migration probe (`11-schema-reconciliation.md` Phase 1) | n/a |
| 1 | Record the newest Supabase backup (PITR only if the add-on is on) and take logical dumps (Phase 0) | n/a |
| 1a | Prove the baseline with the inspection package, repair the migration history (Phases 2 and 4; rehearsed on synthetic data) | `migration repair --remote --status reverted` |
| 1b | Install and qualify `pg_cron` and `pg_net` (Phase 5) | Drop the extensions |
| 2 | Apply the six pending migrations (§3, Phase 6) | Additive. See §8 |
| 3 | Set environment variables (§6) and deploy the app | Redeploy the previous build |
| 4 | Smoke test with SMS off (§7) | n/a |
| 5 | Run `supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql` | Yes (§8) |
| 6 | Confirm the Zoom Connect base URL (read-only, §4) | n/a |
| 7 | Schedule the 5-minute tick (§5) | `cron.unschedule` |
| 8 | DOB backfill: dry run, review, then apply (§3.1) | DOBs only filled where empty, and listed |
| 9 | Switch SMS on (doctor, `/messages` → Settings) and send one test to a practice phone | Switch it off |

## 2. Read-only baseline (counts only, no patient data)

Run these as the `postgres` role in the SQL editor before and after the migrations.

```sql
select version from supabase_migrations.schema_migrations order by version desc limit 15;
select status, count(*) from public.access_referral_inbox group by status;
select id_type, count(*) from public.patients where status = 'active' group by id_type;
select count(*) from public.appointments where starts_at > now();
select extname from pg_extension where extname in ('pg_cron', 'pg_net', 'supabase_vault');
```

After the migrations, also check:

```sql
-- every ACCESS inbox row has a canonical referral (expect 0)
select count(*) from public.access_referral_inbox i
 where not exists (select 1 from public.referrals r where r.legacy_access_inbox_id = i.id);
select sms_enabled, daily_credit_limit, monthly_credit_limit from public.messaging_settings;  -- expect false
select count(*) filter (where date_of_birth is null) as no_dob, count(*) as total
  from public.patients where status = 'active';  -- patients.date_of_birth is new: all null until §3.1
```

## 3. Migrations

**Do not run `supabase db push` until the migration history has been repaired.**
Production records only 4 versions, so `db push` would try to replay about 66
historical migrations. Follow `11-schema-reconciliation.md` Phases 0 to 5
first. After the repair, `npx -y supabase@3.5.0 db push --remote --skip-vault --dry-run` must list exactly these
pending migrations, in filename order:

- `20261207090000_booking_audit_actions.sql` and `20261207090100_practice_booking.sql`: the booking tables (production has no `appointments`).
- `20261208090000_comms_referrals_audit_actions.sql`: enum values. It commits on its own before use.
- `20261208090100_patient_communications.sql`
- `20261208090200_booking_hardening.sql`
- `20261208090300_native_referrals.sql`: backfills one `referrals` row per ACCESS inbox row and deletes nothing.

`supabase/post-deploy/*` is **not** applied by `db push`. Run it by hand at step 5.

### 3.1 Date-of-birth backfill (touches patient rows: needs approval)

```sql
select * from public.backfill_patient_dates_of_birth(false);  -- dry run: counts per outcome
-- review the counts with the practice, then:
select * from public.backfill_patient_dates_of_birth(true);
```

The function fills an empty DOB only from a valid SA ID number (`id_type = 'sa_id'`), skips a patient whose recorded account-responsible DOB disagrees, never overwrites a DOB, and writes one audit event.

## 4. Confirm the Zoom Connect base URL (read-only, sends nothing)

From a trusted machine with the production credentials:

```bash
curl -sS -H "email: $ZOOMCONNECT_EMAIL" -H "token: $ZOOMCONNECT_TOKEN" -H "Accept: application/json" https://www.zoomconnect.com/app/api/rest/v1/account/balance
```

A JSON body containing `creditBalance` confirms the default base. If it fails
with 404 and the variant without `/app/` succeeds, set `ZOOMCONNECT_API_BASE`
to that base. Record the result in `05-qualification.md`.

Delivery reports: in Zoom Connect, set the callback URL to
`https://<site>/api/v1/webhooks/zoomconnect` and the checksum secret to
`ZOOMCONNECT_WEBHOOK_SECRET`. After the first real send, check that the
callback was accepted (finding N2). If it was not, leave it: polling still
settles every message.

## 5. Schedule the communications tick (every 5 minutes)

Reminders, birthdays and reconciliation need a frequent tick. The Vercel cron
(`vercel.json`, daily at 06:15 UTC) is only a fallback.

Qualified locally and documented with the exact production commands,
monitoring query and watchdog alert in `docs/release/worker/README.md`. Add
the secret through the dashboard's Vault page rather than `vault.create_secret`
in the SQL editor, so its value never appears in query text.

```sql
select vault.create_secret('<CRON_SECRET value>', 'dtm_cron_secret');
select cron.schedule('dtm-communications-tick', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://<site>/api/v1/internal/communications/tick',
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'dtm_cron_secret')),
    timeout_milliseconds := 55000);
$$);
```

Ticks are idempotent: claims are atomic and every message has a dedupe key, so
overlapping or repeated calls never send twice.

## 6. Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `ZOOMCONNECT_EMAIL`, `ZOOMCONNECT_TOKEN` | For SMS | API credentials (Sensitive). Unset means nothing is queued. |
| `ZOOMCONNECT_API_BASE` | No | One of the two official bases; any other value disables SMS. |
| `ZOOMCONNECT_WEBHOOK_SECRET` | No | Delivery-report checksum secret. |
| `ZOOMCONNECT_WEBHOOK_TOKEN` | No | Bearer value if a custom header is configured in Zoom Connect. |
| `CRON_SECRET` | Yes | Authenticates the internal tick (Vercel and pg_cron). |
| `RATE_LIMIT_SECRET` | Recommended | HMAC key for rate-limit buckets (falls back to `CRON_SECRET`). |
| `BOOKING_ENABLED` | No | `true` opens `/book`. |
| `NEXT_PUBLIC_SITE_URL` | Yes for links | Base of manage and referrer links. |
| `ACCESS_INTEGRATION_*` | No | The ACCESS adapter. Leave unset: DTM no longer depends on it. |

## 7. Smoke test (SMS still off)

1. `/referrals`: ACCESS history is visible with its old `IN-…` reference ("was IN-…").
2. Record a referral by phone, attach a test PDF, accept it, book it with "SMS" unticked, and mark it awaiting onboarding.
3. Issue a referrer link and open it in a private window. Submit, attach a PDF, then check it shows as "Not yet checked"; release it.
4. Withdraw the link and reload `/refer#…`. Expect "not available".
5. `/messages`: preview a closure campaign. Expect recipients, exclusions and a credit estimate; nothing is queued while SMS is off.
6. Call `GET /api/v1/internal/communications/tick` with the bearer secret. Expect `ok: true`.

Use synthetic names and the practice's own phone numbers only.

## 8. Rollback

- **Stop all sending at once:** a doctor switches SMS off in `/messages` settings
  (`update public.messaging_settings set sms_enabled = false;`), or unset the
  Zoom Connect credentials and redeploy. Then run
  `select cron.unschedule('dtm-communications-tick');`.
- **App:** promote the previous Vercel deployment. The new tables are unused by
  the old app, and the old ACCESS inbox still works once step 5 is reverted:

  ```sql
  grant execute on function public.accept_access_referral(uuid, uuid, public.referrer_type) to authenticated;
  grant execute on function public.decline_access_referral(uuid, text) to authenticated;
  ```

  Referrals accepted natively while the new version ran stay in `referrals`.
  They are not written back to `access_referral_inbox`.
- **Database:** the migrations are additive. Prefer a forward fix. Dropping the
  new tables would destroy referral history and audit links, and is not part of
  this runbook. Restore from the step 1 backup only on the practice's instruction.
