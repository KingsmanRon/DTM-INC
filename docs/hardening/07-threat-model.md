# Threat model: communications, booking and native referrals

Scope: the SMS outbox and Zoom Connect, public booking and manage links, native
referrals (reception capture, referrer links and documents) and the internal
tick. The method is STRIDE per entry point, recording only threats with a
concrete mitigation or a stated residual risk.

## Assets

- Patient contact details, dates of birth and ID numbers (`patients`, `referrals`).
- Referral clinical text and letters (`referrals.reason`, `referral_documents`).
- SMS credit (real money) and the practice's sender reputation.
- Zoom Connect credentials, `CRON_SECRET`, `RATE_LIMIT_SECRET` and the webhook secret.
- The audit trail (`audit_logs` via `enqueue_record_mutation_audit`) and `referral_events`.

## Trust boundaries

1. Internet → public pages and APIs: `/book`, `/book/manage`, `/refer`, `/api/v1/public/**`. No session.
2. Staff browser → authed APIs (session cookie and role check, then RLS and SECURITY DEFINER guards).
3. App server → Postgres as `service_role` (admin client), and as the user (RLS).
4. App server ↔ Zoom Connect (outbound HTTPS, and an inbound webhook).
5. Scheduler (pg_cron/pg_net or Vercel Cron) → `/api/v1/internal/communications/tick`.
6. Browser → Supabase Storage via one-time signed upload URLs.

## Threats and mitigations

| Entry point | Threat (STRIDE) | Mitigation | Residual |
| --- | --- | --- | --- |
| Public booking | **D/E**: SMS pumping with fresh numbers to burn credit | DB-backed rate limit per hashed IP (8/10 min, fails closed). Per-number daily cap, public daily cap, daily and monthly credit limits checked when queued. Supported African mobile numbers only. | A distributed botnet within the caps can still spend up to the public daily cap (default 150 SMS). |
| Public booking | **T**: double booking by racing | Exclusion constraint in `book_appointment`; availability re-checked server-side. | None known. |
| Manage link | **I**: token leakage through logs and Referer headers | The token lives in the URL fragment (never sent to the server) and is posted in bodies. Responses carry `no-store`, `no-referrer` and `noindex`. Only the sha256 is stored. The link stops working 7 days after the appointment. | Links already sent in the legacy path format keep working until they expire. |
| Manage link | **S**: guessing tokens | 256-bit random tokens; read/write rate limits (60 and 20 per 10 min). | None. |
| Referrer link `/refer` | **S**: someone without an invitation submits referrals | Invitation token (256-bit; only the sha256 is stored). It expires after at most 30 days, has a use limit (consumed under a row lock) and can be withdrawn. The referrer's identity comes from the invitation, not the form (`IntakeFields` is strict). | A forwarded link works for its remaining uses: it is scoped to one practice and expires. |
| Referrer link | **D**: flooding the inbox or storage | Rate limits per hashed IP (submit 10/h, uploads 30/h, both fail closed). At most 10 files per referral from a referrer and 20 overall. Uploads are accepted only within 2 h of submission. | Orphaned unfinalized objects (N6) until a sweep exists. |
| Referral upload | **T/E**: malicious file (HTML/SVG/polyglot) served from storage | The finalize step: <br>- downloads and sniffs magic bytes (`file-type`); <br>- allows PDF and the four photo types only, up to 10 MB; <br>- deletes the object on any failure; <br>- requires the sniffed type and size to equal the intent's (DB check). <br>Referrer files are quarantined and open as an attachment until reception releases them. The bucket is private, and files are opened through a 5-minute signed URL after an audited DB check. | A crafted but valid PDF can still carry active content. It is opened in the browser's PDF viewer, never executed by DTM. |
| Referral upload | **T**: attesting a different object than the one uploaded | The DB binds `p_storage_key` to the intent (N9). The key must match `referrals/<uuid>/<uuid>`. | None. |
| Referral workflow | **E/R**: skipping review, linking the wrong patient, deleting history | Every change goes through SECURITY DEFINER functions with a role guard and a transition table. `referral_events` is append-only (trigger). An audit event is written in the same transaction. Linking always needs a human choice; candidates are suggestions only. Rows are never deleted (`on delete restrict`). | A staff member can still link the wrong file. The link is audited and visible in History. |
| Referral pages | **I**: admin role or unauthenticated access to referral PHI | RLS limits reads to doctor and staff, and pages call `requireRole`. Opening a referral writes `referral_view`. | None. |
| SMS content | **I**: clinical data sent to Zoom Connect | Templates carry only the practice name, first name, date, rooms, reference and links. Referral reasons and documents never enter an SMS (by construction: no template field exists for them). | A doctor can still type clinical text into a free-text campaign. The UI warns; policy and training cover the rest. |
| Campaigns | **E**: staff mass-messaging arbitrary numbers or overspending | Pasted numbers are doctor-only (max 50). A doctor approves the exact recipient snapshot and estimate, and approval checks the provider balance. Daily, monthly and per-campaign credit limits apply. `sms_enabled` acts as a kill switch. | None known. |
| Outbox | **T/R**: duplicate or lost sends on crash or timeout | Atomic claims with expiry and a dedupe key per message. An unknown outcome is reconciled by `dataField` and never resent blindly. A dead-letter state goes to human review. | An unknown message that the lookup cannot find goes to the doctor's review queue and is never resent automatically. A resend from review is limited to one attempt and asks for confirmation. |
| Zoom Connect API | **S**: base URL tampering or redirect to an attacker host | Only the two official bases are allowed (any other disables SMS); `redirect: "error"`. | None. |
| Zoom Connect API | **I**: credentials or numbers in logs and stored errors | `scrubError` removes digits and secrets. No request bodies or numbers are logged. | None found in tests (`no secrets in outcomes`). |
| Webhook | **S/T**: forged delivery reports | HMAC-SHA1 checksum plus nonce and timestamp window, event-key idempotency. A report can only move a dispatch forward. | The official checksum example does not reproduce (N2). Until a real callback is validated, an unverifiable report is ignored and polling decides. |
| Internal tick | **S/D**: anyone triggering the worker | `Authorization: Bearer CRON_SECRET`. Ticks are idempotent and bounded by a 45 s budget. | Rotate `CRON_SECRET` if it leaks. |
| Rate-limit table | **I**: storing client IPs | Only `HMAC(RATE_LIMIT_SECRET, ip)` truncated to 128 bits is stored. | None. |

## Out of scope / accepted

- Existing patient-document flow (unchanged; it shares the same storage pattern).
- Dependency advisories (N7): cleared on this branch (`npm audit` reports 0). New advisories need the same targeted-upgrade process.
