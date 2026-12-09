# ADR 0002: Native referral model; ACCESS becomes an optional adapter

Status: accepted (2026-12-08). Supersedes the ACCESS-only intake in `docs/integrations/access.md`.

## Context

The referral inbox reads `access_referral_inbox` (0063), whose columns are ACCESS-specific and
mandatory: `access_execution_id`, `access_tenant_id`, `access_case_reference` (`^REF-…$`),
`data_mode`, `payload_sha256`, `patient_date_of_birth not null`. Reception therefore cannot record a
referral that arrived by phone, email or in person, and DTM's referral workflow depends on ACCESS.
The table may already hold production rows that are evidence for ACCESS read-backs and audit.

## Options

1. **Evolve `access_referral_inbox` in place** (drop NOT NULLs, rename, add native columns).
   Rewrites a live table, breaks the deployed app between migration and deploy, and leaves
   ACCESS-shaped names on the canonical model.
2. **New canonical `referrals` model; ACCESS inbox becomes the adapter's delivery log.**
   Additive; the old table is untouched evidence; one inbox for every source.
3. Two inboxes side by side. Duplicates the workflow; rejected.

## Decision

Option 2.

- `referrals` is the single, source-neutral record: `source` (`reception_phone`,
  `reception_email`, `reception_in_person`, `referrer_intake`, `access`), a **workflow status**
  (`received → under_review → awaiting_information → accepted → appointment_booked → completed`,
  plus `declined`) and a separate **patient-link status** (`unlinked`, `awaiting_onboarding`,
  `linked`). They are separate because linking depends on the patient being onboarded in person
  (Section G consent), which happens on its own timeline and must not block accepting the referral
  or booking the first appointment.
- Transitions happen only in SECURITY DEFINER functions that check the role and an allowed
  transition table; `referral_events` records every transition (who, when, from, to, note), and each
  transition enqueues an audit event in the same transaction.
- `referral_documents` stores letters in the existing private `patient-documents` bucket under
  `referrals/<referral id>/…`, so the existing S3 backup job covers them before a patient file exists.
- External referrers submit through **invitations**: reception issues a single-referrer link (hashed
  token, expiry, use limit, revocable). No open public upload endpoint exists.
- **ACCESS**: a migration backfills one `referrals` row per existing inbox row (reference, status,
  linked patient and audit history preserved; `legacy_access_inbox_id` keeps the link).
  `receive_access_referral` now also creates the canonical row in the same transaction, and
  `read_access_referral` reports the canonical status, so the adapter keeps its contract.
  Reception's execute on `accept_access_referral` / `decline_access_referral` is revoked in a
  post-deploy migration; the functions and table remain for history.

## Consequences

- DTM runs with every `ACCESS_*` variable unset; the adapter answers 503 and nothing else changes.
- The adapter code stays, isolated under `src/lib/integrations/access/` and
  `/api/v1/integrations/access`, because removing it would break the ACCESS read-back contract for
  already-delivered referrals. It is no longer a prerequisite for any workflow.
- Rollback: drop the new objects (no existing table is altered except additive function updates).
