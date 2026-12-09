# Staging-equivalent acceptance

**Status: 52 of 52 checks pass on the local staging equivalent.** These
items still need real staging or production, so they are not covered:

- the Vercel runtime and TLS;
- the hosted Supabase project;
- the real S3 bucket;
- Zoom Connect;
- Resend.

## Environment

- The production build of the app (`next build` and `next start`).
- Local Supabase with Postgres 17.12, Auth (GoTrue 2.199, TOTP on as in
  production), PostgREST and **real Storage** (storage-api 1.103). Uploads
  and downloads go through signed Storage URLs, with no mocks.
- A real Chromium browser (Playwright).
- The database is built in production order by
  `scripts/release/prepare-acceptance.sh`: baseline migrations, then
  production-shaped synthetic data, then the six migrations, then the
  post-deploy SQL. So the ACCESS backfill runs over existing data, as it will
  in production.
- Clinical notes use `CLINICAL_NOTES_KEY_PROVIDER=vault` with a local KEK, and
  the dev fallback is off.
- **Every `ACCESS_INTEGRATION_*` variable is unset.**
- SMS is off and no Zoom Connect credentials exist, so nothing can be sent.
  All people and numbers are synthetic.
- One local-only deviation: the app's CSP allows `https://*.supabase.co`,
  which is correct for production, so the test browser bypasses CSP to reach
  `http://127.0.0.1:54321`. On staging, run with `BYPASS_CSP=false`.

```bash
bash scripts/release/prepare-acceptance.sh
```

```bash
node scripts/release/acceptance.mjs
```

Results: `evidence/acceptance.json`. Screenshots: `evidence/*.png`.

## Results

| Area | Checks |
| --- | --- |
| Auth and MFA | Staff password sign-in. Doctor and admin TOTP challenge to AAL2. A wrong code stays on the challenge page, and an AAL1 session gets 403 from the API. |
| Pages | 11 pages for doctor, staff and admin render with HTTP 200 and no client errors. |
| Roles | Admin gets 404 on patient search (role denials are 404 by design). Staff get 404 on admin actions and messaging settings. Anonymous callers get 401. Staff get 404 on clinical notes. |
| Search | Prefix search over the 1,741 active files pages correctly. |
| Registration | A new adult patient is registered, with the consent hash re-derived server-side, and the file opens in the browser. |
| Clinical notes | Written by the doctor. No plaintext in `clinical_notes`. Read back decrypted. |
| Documents | Upload through a signed Storage URL, then finalize, then download: SHA-256 identical. There is no public URL, and anon access is refused. A non-PDF named `.pdf` is refused with 415. |
| Billing, audit | Billing opens. Admin reads the audit log. `verify-audit-chain` returns ok before and after all writes. |
| Backup | The document backup job refuses (503 `backup_not_configured`) instead of reporting success without S3. Pending objects include referral documents. |
| Campaigns | Preview resolves 1,742 recipients in the database. The recipient limit (set to 1,000) refuses with `too_many_recipients`. A 1,742-recipient campaign is created as drafts. Approval is refused (`sms_not_configured`) while no provider is configured. The tick claims and submits nothing. |
| Closures | A closure is recorded and its audience resolves. |
| Booking | Public availability, then book, look up, reschedule and cancel with the manage token. The public page renders. `smsQueued=false` with SMS off. |
| Reminders | The tick runs `ok` and submits nothing. |
| Birthdays and guardians | Birthday consent is saved and read back. A verified guardian is registered on a minor and revoked, with history kept. An adult's file refuses a guardian (`not_a_minor`). |
| Native referrals | Phoned-in referral, document attached through Storage (SHA-256 identical), under review, accepted, linked to the new patient, booked with SMS unticked (`appointment_booked`/`linked`). |
| Referrer link | Issue a link. The referrer submits and uploads. The upload is quarantined and opens only as a download. Staff release it. The link is withdrawn, and the token then gets 404. A guessed token gets 404. |
| ACCESS | The backfilled ACCESS history is visible in `/referrals`. The legacy decline action is withdrawn. The ACCESS endpoint is inert (503) with its variables unset. |
| Integrity | Record counts only grew, and the audit chain verifies. |

The 1,700-recipient path is also covered at database level by the
`sms_campaign_stress` pgTAP suite, which passes on Postgres 17 and 15.

## Still to run on real staging (awaiting configuration)

Run on a Supabase staging project and a Vercel preview, never on production
data:

1. This script with `APP_URL=<preview URL> BYPASS_CSP=false`. It needs the
   staging service key in `.env.local` and the staging database for the
   `sql()` checks.
2. Document backup to a staging S3 bucket, then the restore drill.
3. Zoom Connect, using the practice's test credits and one practice-owned
   number only (`../05-zoom-connect-qualification.md`).
4. Booking confirmation e-mail through Resend from the verified
   `dtmhealth.co.za` domain.
5. The pg_cron and pg_net tick against the preview URL over HTTPS
   (`../worker/README.md`).
