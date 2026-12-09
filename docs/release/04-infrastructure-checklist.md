# Infrastructure checklist

The approved stack is the existing Supabase Pro, AWS S3 (backups), Vercel,
Zoom Connect, Resend Free and `dtmhealth.co.za`. No new paid service is
assumed. Never paste a secret into Git, chat or a ticket. Enter secrets only
in the Vercel, Supabase or AWS consoles.

Status keys: **V** verified · **AC** awaiting configuration · **AE** awaiting
external qualification · **AO** awaiting owner approval · **B** blocking
production.

## Vercel

| Item | Finding | Status |
| --- | --- | --- |
| Plan | Unknown: not visible from this session. | **B** until confirmed |
| Commercial use | Vercel's Hobby plan is for personal, non-commercial use only. A medical practice's patient system is commercial use, so Hobby does not qualify. Pro is per-seat and paid. | **AO**: Pro needs approval if the project is on Hobby |
| Cron | Hobby runs cron jobs at most once a day, with timing precision of about an hour. `vercel.json` has four daily jobs, which fits Hobby. The five-minute tick runs in pg_cron instead, so it does not depend on the Vercel plan. | V |
| Function duration | All internal routes set `maxDuration = 60`; the tick uses a 45 s budget and pg_net a 55 s timeout. This fits every plan. | V |
| Region | `fra1`. Confirm it is the region nearest the Supabase project, which is not visible here. | AC |
| Production domain | `dtmhealth.co.za` (and `www`) assigned to the production deployment, with TLS issued by Vercel. Check: `curl -sI https://<host>/health` returns 200 over a valid certificate. | AC |
| Preview isolation | Preview deployments must use **staging** Supabase variables, never production ones. In Vercel, scope every production secret to "Production" only. | AC |

## Environment variables (Vercel, Production scope)

| Variable | Value source | Status |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Production project. The app refuses a service key equal to the anon key, and a JWT whose role is not `service_role`. | AC |
| `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SITE_URL` | `https://dtmhealth.co.za` (manage and referrer links are built from it) | AC |
| `CRON_SECRET` | New random value (`openssl rand -hex 32`), also stored as Vault `dtm_cron_secret` | AC |
| `RATE_LIMIT_SECRET` | Separate random value | AC |
| `CLINICAL_NOTES_KEY_PROVIDER=vault`, `CLINICAL_NOTES_KEK_ID`, `ALLOW_DEV_KEK_FALLBACK=false` | The existing Vault KEK | AC: confirm the current production values are unchanged |
| `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION=af-south-1`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | Add-only IAM user (`docs/backup-and-recovery.md`) | **B** if they are not set today (no document backup) |
| `BOOKING_ENABLED` | Unset until gate G4 | AC |
| `RESEND_API_KEY`, `BOOKING_EMAIL_FROM`, `BOOKING_EMAIL_REPLY_TO` | Resend, sending-only key; from `bookings@dtmhealth.co.za` | AC |
| `ZOOMCONNECT_EMAIL`, `ZOOMCONNECT_TOKEN`, `ZOOMCONNECT_API_BASE` | Unset until gate G6 | AC |
| `ZOOMCONNECT_WEBHOOK_SECRET`, `ZOOMCONNECT_WEBHOOK_TOKEN` | Unset. Webhooks stay disabled and polling settles every message. | V (by design) |
| `ACCESS_INTEGRATION_*` | **Unset.** DTM was verified with all of them unset. | V |

## Supabase (production project)

| Item | Check | Status |
| --- | --- | --- |
| Postgres major version | Inspection q00. The release is verified on 17 and on 15. | AE (run the inspection) |
| Schema equals baseline | Inspection package and probe (doc 11, Phases 1–2) | **B** until run |
| Backups | Newest completed backup, PITR status (`03-backup-and-recovery.md`) | **B** until confirmed |
| Auth URL configuration | Site URL `https://dtmhealth.co.za`. Redirect URLs `https://dtmhealth.co.za/**`, plus the staging preview pattern on the staging project only. | AC |
| Auth MFA | TOTP enroll and verify enabled (doctor and admin require AAL2) | AC: confirm |
| Auth e-mail | Custom SMTP through Resend (`smtp.resend.com`, port 465, user `resend`, password = API key), sender `no-reply@dtmhealth.co.za`. Supabase's built-in mailer is rate-limited and not for production. | AC |
| Storage | `patient-documents` bucket private. Inspection q14 must show `public = false`. | AE |
| Extensions | `pg_cron`, `pg_net` at gate G5 only | AO |
| Vault | `dtm_cron_secret`, `dtm_alert_api_key` added in the dashboard at G5 | AC |
| CSP | `connect-src` allows `https://*.supabase.co`. If the project uses a Supabase **custom domain**, browser uploads, MFA and sign-in will be blocked by CSP until `next.config.mjs` adds it. | AE: confirm no custom domain |
| Staging | A separate Supabase project holding synthetic data only | AC |

## DNS and e-mail (`dtmhealth.co.za`)

| Record | Purpose | Status |
| --- | --- | --- |
| `A`/`CNAME` for the apex and `www` | Vercel (values from Vercel → Domains) | AC |
| Resend domain verification: DKIM `TXT` (`resend._domainkey`), MX and SPF `TXT` on the `send` subdomain | Lets Resend send as the domain | AC |
| SPF on the apex | A single `v=spf1 … ~all` record. If the practice's mailbox provider already has one, **merge** the Resend include into it. Never add a second SPF record. | AC |
| DMARC `_dmarc` | Start with `v=DMARC1; p=none; rua=mailto:<practice mailbox>`, then move to `quarantine` after two clean weeks | AC |
| Check | Resend dashboard shows the domain "Verified". A test e-mail's headers show `dkim=pass`, `spf=pass`, `dmarc=pass`. | AE |

Resend Free allows 100 e-mails a day and 3,000 a month. Expected use is
booking confirmations, auth e-mails for about 5 staff, and at most 12
watchdog alerts a day. If online booking volume would exceed 100 a day,
upgrading Resend needs approval.

## Zoom Connect

See `05-zoom-connect-qualification.md`. Status: **AE**.

## Production / staging isolation

- Different Supabase projects, keys and Vault secrets.
- Preview deployments carry staging variables only.
- The staging database holds synthetic data only. Do not copy production data
  into it.
- Zoom Connect: staging uses no credentials, or the same account limited to
  one practice-owned test number. No campaign may target patients from
  staging.
