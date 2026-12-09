# Backup and recovery assessment (release 11 December 2026)

**Verdict: Blocking production until the backup position is confirmed and a
pre-migration backup exists.** The database has no off-site copy. Recovery
depends on Supabase's own backups, whose status for DTM has not been seen.

## 1. What each layer actually protects

| Asset | Protected by | Restore point (RPO) | Status |
| --- | --- | --- | --- |
| Database rows: patients, notes (ciphertext), referrals, audit chain, ledger | Supabase daily backups (Pro: 7 days kept) | Up to 24 h with daily backups; about 2 min only if the paid PITR add-on is on | **Awaiting confirmation.** Newest completed backup and PITR status unknown. |
| Roles, grants, function bodies, RLS, triggers, Vault secrets | The same Supabase backups. A restore brings back the whole database, including `vault`, within the same project. | Same as above | Supabase does not restore custom role **passwords**. DTM uses no custom login roles; check q13. |
| Storage **metadata** (`storage.objects`, `storage.buckets`) | Supabase database backups | Same as above | Included in database backups. |
| Storage **object bytes**: patient documents, compression originals, referral documents | Not in Supabase database backups. Off-site: nightly Vercel job → AWS S3 (`af-south-1`, add-only key, versioned bucket). | Up to 24 h (01:00 UTC run) | **Awaiting confirmation** that production is configured. Without its S3 variables the job returns 503 `backup_not_configured`, verified locally. Inspection q15 shows the backup ledger: count by kind and status, and the newest entry. |
| Referral documents (new) | Same S3 job. `documents_pending_backup` includes `referral` objects from migration `20261208090300` onward (pgTAP `native_referrals`). | Up to 24 h | Verified locally. |
| Clinical-note KEK | Vault, in DB backups of the same project. Offline escrow by the owner (`docs/backup-and-recovery.md`). | n/a | **Awaiting owner confirmation** that the escrow copy exists. Without it, notes restored to another project cannot be decrypted. |
| Application code and configuration | Git and Vercel deployments; environment variables in Vercel | n/a | Vercel keeps previous deployments, so rollback is instant. |

Not assumed: that Supabase Pro includes PITR (it is a paid add-on, about
US$100 a month for 7 days, and replaces daily backups when enabled), and that
a "restore to a new project" is free (the new project is billed).

## 2. Recovery procedures and data-loss window

| Scenario | Procedure | Data lost | Downtime |
| --- | --- | --- | --- |
| A migration misbehaves (most likely) | Fix forward with a new migration. All six are additive and delete nothing. | None | None or minutes |
| History repair marked the wrong versions | `migration repair --remote --status reverted <versions>` (metadata only; rehearsed) | None | None |
| Data damaged and must be rolled back | Dashboard → Database → Backups → restore the backup taken before the migration. This **replaces the whole project**. | Every write since that backup: up to 24 h with daily backups. **Record the backup time before Phase 4.** | Project offline during the restore |
| Project lost | Restore from the logical dumps (§3) into a new project in the same region, re-add Vault secrets, restore objects from S3 with the read-only key, re-run `verify-document-backup.mjs`. | Since the dump (DB) or the last nightly copy (objects) | Hours |
| A document object is deleted or corrupted | Restore that object from S3 (read-only restore user). The SHA-256 is checked against `patient_documents`. | None if it was backed up | None |

## 3. Required before the production migration (gate G1)

1. **Confirm the Supabase backup position.** Dashboard Database → Backups, or
   the Management API call in `prod-inspection/README.md`. Record PITR on or
   off, and the time of the newest completed backup. If no completed backup
   exists from the last 24 h, **stop**.
2. **Take a logical backup immediately before Phase 4** (doc 11, Phase 0,
   CLI 3.5.0 commands). An authorised engineer writes it to an encrypted
   location the practice controls. It holds real patient data: never Git, a
   development sandbox, or an AI tool. Where it is kept is an **owner
   decision** (B-04).
3. **Confirm the document backup is running.** In inspection q15, the newest
   ledger entry must be within 26 hours and `documents_pending_backup_count()`
   near zero. If production has no S3 variables, the backup layer for documents
   does not exist yet (B-05).

## 4. Rehearsal using existing infrastructure

Done, without real data and without new paid infrastructure:

- `scripts/release/rehearse-migration.sh` takes a custom-format `pg_dump`
  before migrating a production-shaped database, restores it into a separate
  database, and proves the restored copy matches: identical schema (18
  inspection queries), identical record counts and an identical audit chain.
  Evidence: `rehearsal/evidence/`.
- The document restore drill already exists (`docs/backup-and-recovery.md`,
  "Restore drill"). It needs the production S3 bucket and the read-only
  restore user, so it is **awaiting configuration**.

Not done, needs owner approval:

- **A restore of a real Supabase backup.** The only ways are restoring over
  production (never as a drill) or restoring to a new, billed project.
  Recommended once after go-live, deleted the same day, if the owner approves
  the cost.
- **Ongoing off-site database copies.** Choose one, with approval: the PITR
  add-on (paid), or a scheduled logical dump to the practice's S3 bucket from
  a practice-controlled machine. Vercel functions cannot run `pg_dump`.
