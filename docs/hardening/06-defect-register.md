# Defect register

Status at the end of this change. D1–D10 were confirmed during the investigation
(`01-investigation-report.md` §4). N1–N9 were found while doing the work.
"Fixed" means fixed in code and covered by a named test. It does not mean
verified in production.

## Defects confirmed during the investigation

| # | Severity | Defect | Status | Fix | Evidence |
| --- | --- | --- | --- | --- | --- |
| D1 | High | Bulk SMS sent synchronously inside a 60 s route. A partial send left no record, and a retry re-sent to everyone. | Fixed | The durable outbox (`sms_dispatches`) uses atomic claims, a dedupe key per message and a record per batch. An interrupted send is reconciled by `dataField` and never resent blindly. `/api/v1/messages/sms` was removed. | `outbox.test.ts`, `patient_communications.test.sql` |
| D2 | High | The public booking confirmation SMS was sent inline, and the rate limit was an in-memory `Map` per instance. | Fixed | The confirmation SMS is queued. Rate limiting moved to the database (`consume_rate_limit`, HMAC-hashed IP) and fails closed on booking. A per-number daily cap and a public daily cap apply when the SMS is queued. | `booking_hardening.test.sql`, `patient_communications.test.sql` |
| D3 | High | Staff could SMS up to 5,000 pasted numbers with no approval or spend limit. | Fixed | Campaigns resolve recipients in the database, take a snapshot and estimate the cost. A doctor approves that snapshot, and the approval checks the provider balance. Pasting numbers (`selected_numbers`) is doctor-only and limited to 50, and daily, monthly and per-campaign credit limits apply. | `patient_communications.test.sql`, `recipients.test.ts` |
| D4 | High | No preferences, opt-outs or minor/guardian handling. | Fixed | `communication_preferences` and `sms_opt_outs` exist, and birthday SMS is opt-in. A minor is messaged through a guardian or skipped (per policy). Exclusions are counted, never silently dropped. | `patient_communications.test.sql` |
| D5 | Medium | "All active patients" stopped at 10,000 rows, paged unstably and ignored `archived_at`. | Fixed | `announcement_recipients` filters active, non-archived patients in the database and pages by unique `patient_id` (keyset), with no row cap. `create_sms_campaign` refuses a snapshot over `max_campaign_recipients` rather than truncating it. | `patient_communications.test.sql` |
| D6 | Medium | Any provider 2xx counted as "accepted"; message ids and delivery reports were discarded. | Fixed | Outcomes are recorded per message (`submitted`/`rejected`/`unknown`/`released`) with the provider id. Polling plus the webhook drive statuses. | `zoomconnect.test.ts` (partial acceptance, 200-with-errors, malformed) |
| D7 | Medium | Manage tokens never expired, travelled in the URL path and were not marked no-store. | Fixed | Tokens move to the URL fragment, are posted in request bodies and stop working seven days after the appointment. Responses carry `no-store`, `no-referrer` and `noindex`. The legacy path is kept for links already sent. | `booking_hardening.test.sql`, `next.config.mjs` |
| D8 | Medium | The staff cancellation SMS was inline and never retried. | Fixed | It is queued in the outbox (`appointment_cancellation`, deduped per appointment). | `outbox.test.ts` |
| D9 | Low | Only ACCESS referrals could be recorded. | Fixed | Native `referrals` covers reception capture, referrer links, quarantined documents, a lifecycle and confirmed linking. ACCESS is now optional. | `native_referrals.test.sql`, `src/lib/referrals/*.test.ts` |
| D10 | Low | Phone handling was South Africa only. | Fixed | libphonenumber with ZA, BW, LS, SZ, NA, ZW and MZ: mobile numbers only, stored in E.164. | `phone.test.ts` |

## Found during the work

| # | Severity | Finding | Status | Handling |
| --- | --- | --- | --- | --- |
| N1 | Medium | Zoom Connect publishes two base URLs (`/app/api/rest/v1` and `/api/rest/v1`). The old adapter used the one without `/app/`. | Mitigated | The default is the documented `/app/` base. `ZOOMCONNECT_API_BASE` accepts only the two official bases and disables SMS for any other value; redirects are refused. **To confirm before go-live:** a read-only `GET /account/balance` against the chosen base (runbook §4). |
| N2 | Medium | The official delivery-report checksum example (`9d0e933a…`) does not reproduce from the documented algorithm; we compute `a8feae2b…`. | Open (external) | The webhook only speeds things up: polling stays the source of truth, and an unverifiable callback is refused without changing any state. It must be validated with a real callback in staging. Test: `zoomconnect-webhook.test.ts`. |
| N3 | Medium | HTTP 200 from `send-bulk` does not mean every message was accepted. | Fixed | Outcomes are recorded per message. A wrong-length or malformed body makes every message `unknown`, which is reconciled and never resent. |
| N4 | Low | How Zoom Connect reports insufficient credit is undocumented. | Mitigated | 402, a 4xx body mentioning credit or balance, and a per-message credit error all halt the run and release the claims. Approval also checks the balance against the estimate. |
| N5 | Medium | A Supabase signed upload URL caps neither the size nor the content type, and storage serves the uploader's declared `Content-Type`. | Mitigated | Finalize downloads the object, sniffs its magic bytes and enforces 10 MB. It deletes anything that fails, and the database binds the attested key to the intent. Quarantined files open as a download (`Content-Disposition: attachment`), not inline. |
| N6 | Low | An upload intent that is never finalized leaves an orphan object under `referrals/`. | Open | It is never registered, served or backed up. A storage sweep of unregistered objects older than one day is listed as a follow-up. |
| N7 | High (pre-existing) | `npm audit --omit=dev` reports 8 advisories (next critical, sharp, zod, postcss, ws, nanoid, source-map-js, fflate). The base branch has the same 8; this change adds none. | Open | Out of scope: framework upgrades need their own regression pass. Recommended before go-live (see readiness report). |
| N8 | Low | The old `/api/v1/access-referrals/[id]/{accept,decline}` routes remain until the post-deploy revoke, then answer 403. | By design | The UI no longer calls them. They are kept for the rollback window; the post-deploy SQL withdraws the database grants. |
| N9 | Low | Signed upload URLs could not previously be tied to one object at finalize: the client could name any key. | Fixed | `finalize_referral_document` now takes `p_storage_key` and refuses a key that differs from the intent's. pgTAP: "the server can only attest to the object the intent named". |
| N10 | Medium | Default limits disagreed: a 2,500-credit campaign could be approved, but the worker spends at most 300 credits a day, so a closure notice could take a week to arrive. | Fixed | `approve_sms_campaign` refuses a campaign larger than `daily_credit_limit`, and the preview warns. pgTAP: "a campaign larger than one day's allowance is refused". |
