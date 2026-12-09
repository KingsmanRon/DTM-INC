# Rollback runbook: release of 11 December 2026

Roll back the latest gate first. Every rollback below keeps patient,
referral, document and audit history. Nothing in this runbook deletes it.

| Gate | Rollback | Effect | Time |
| --- | --- | --- | --- |
| G8 Birthdays | `/messages` → Settings → birthdays off, or `update public.messaging_settings set birthday_enabled = false;` | No new birthday messages are queued. Ones already queued still send unless SMS is also switched off (G6 rollback). | Immediate |
| G7 Reminders | Reminders off (same screen, `reminders_enabled = false`) | No new reminders | Immediate |
| G6 Bulk SMS | **Stop sending now:** SMS off (`sms_enabled = false`). Queued messages wait; nothing is claimed. To also cancel an approved campaign: `/messages` → Cancel. If credentials must go: unset `ZOOMCONNECT_*` and redeploy. | No SMS leaves DTM. Messages already submitted to Zoom Connect cannot be recalled. | Immediate |
| G5 Worker | Suspend: `select cron.alter_job(jobid, active := false) from cron.job where jobname like 'dtm-%';` Remove: `select cron.unschedule(jobname) from cron.job where jobname like 'dtm-%';` Full: `drop extension pg_net; drop extension pg_cron;` | Ticks stop. The daily Vercel cron remains the fallback. | Immediate |
| G4 Public booking | Unset `BOOKING_ENABLED` and redeploy | `/book` and the manage links close. Existing appointments stay; reception handles changes by phone. | About 2 min |
| G3 Referrer links | Withdraw each link in `/referrals/invitations`, which is audited. In an emergency, all at once: `update public.referrer_invitations set revoked_at = now() where revoked_at is null and expires_at > now();`. This is not audited per link, so record it in the deployment record. | Links return 404. Submitted referrals and documents stay. | Immediate |
| G2 App | Vercel → Deployments → promote the previous production deployment. Then restore the ACCESS reception actions: `grant execute on function public.accept_access_referral(uuid, uuid, public.referrer_type) to authenticated;` and `grant execute on function public.decline_access_referral(uuid, text) to authenticated;` | The old app runs on the migrated database. Its tables are untouched. Referrals handled natively in the meantime stay in `referrals` and are not written back to the ACCESS inbox. | About 2 min |
| G1 History repair only (before push) | `npx -y supabase@3.5.0 migration repair --remote --status reverted $VERSIONS` | Metadata only (rehearsed) | Immediate |
| G1 Migrations | **Fix forward** with a new reviewed migration. The six migrations are additive and delete nothing. Dropping their tables would destroy referral history and audit links, so it is not a rollback option. | n/a | Hours |
| Last resort | Supabase dashboard → Database → Backups → restore the backup recorded before G1, only on the owner's instruction. | **Replaces the whole project** and loses every write since that backup (up to 24 h without PITR). Downtime while it runs. Afterwards: re-check Vault secrets, re-run the inspection, then re-sync documents uploaded since the backup from S3 (`03-backup-and-recovery.md`). | Hours |

## After any rollback

1. Run `docs/release/worker/monitoring.sql` (if G5 was open) and the
   inspection package. Record the state.
2. `GET /api/v1/internal/verify-audit-chain` with the cron secret must return
   `ok: true`.
3. Note in the deployment record what was rolled back, when, by whom and why.
