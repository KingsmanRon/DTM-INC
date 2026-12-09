# Migration rehearsal evidence

**Status: Verified on production-shaped synthetic data.** No real patient data
was used. A rehearsal on real data needs owner approval
(`../03-backup-and-recovery.md` §4).

Run it with the local stack up:

```bash
bash scripts/release/rehearse-migration.sh
```

The script uses Supabase CLI 3.5.0 and the supabase/postgres 17.12 image. It
exits non-zero at the first failed check and writes `evidence/rehearsal.log`.

## What it does, mirroring doc 11

| Step | Production phase | Result (last run) |
| --- | --- | --- |
| 1–2 | Baseline: every migration except the six pending ones, plus `seed-production-shape.sql` (1,741 active and 49 archived patients, 140 ACCESS inbox rows in every status, 596 legacy referrals, 597 documents, 358 encrypted notes, 71-row audit chain) | Built |
| 3 | History cut down to the **4** recorded versions | `0062 0063 20261016071255 20261016071633` |
| 4 | Read-only inspection package vs the repository baseline | Differs only in q01 (60 unrecorded versions) |
| 5 | Migration probe | 40 present, 24 no_objects, 6 pending absent; **0** partial |
| 6 | Pre-change backup (`pg_dump -Fc`) | 0.3 s |
| 8 | History repair, metadata only (`migration repair --status applied`) | 60 versions marked |
| 9 | `db push --dry-run --skip-vault` | Exactly the six, in order |
| 10 | `db push --skip-vault` | 2.0 s |
| 11 | Post-deploy SQL | `accept/decline_access_referral` executable by no API role |
| 12 | Integrity | Record counts unchanged; patient rows and audit chain byte-identical; every inbox row has one canonical referral (pending→received 80, accepted→accepted 40, declined→declined 20); `sms_enabled` and `birthday_enabled` false; probe 46 present and 24 no_objects, all recorded; no anon-executable application function; no anon-readable table without RLS or with an anon policy |
| 13 | DOB backfill **dry run** | derived 1,357; ambiguous century 304; not SA ID 129; nothing written |
| 14 | pgTAP on the migrated, data-bearing database | 291 tests in 7 suites, PASS |
| 15 | Restore the step-6 backup into a separate database | Schema identical (18 queries), counts identical, audit chain identical |
| 16 | Undo a history repair (`--status reverted`, then re-apply) | Works; metadata only |
| 17 | Rehearsed database vs a clean build of the release | **0 schema differences**; full pgTAP 342 tests, PASS |
| 18 | Writes `prod-inspection/expected/*.tsv` | Done |

Two pgTAP suites run only on the clean build in step 17.
`access_referral_inbox` and `document_backups` assert exact row counts over
their own fixtures, and the first one exercises the reception actions that
the post-deploy SQL withdraws.

## Postgres 15

Production's major version is not yet known; inspection q00 reports it. All
70 migrations also apply on supabase/postgres 15.8.1.085, and all 342 pgTAP
tests pass there (`evidence/pgtap-postgres15.txt`). A static scan of the six
pending migrations found no Postgres 16 or 17 syntax.

## Not proven here

- That production's schema equals the baseline. The production inspection
  (`../prod-inspection/`) proves that, and it has not been run yet.
- Real data volume and timing. The production tables are small (about 1,800
  patients), and the six migrations took 2 s here. Allow minutes and a quiet
  period.
- Supabase-hosted behaviour: the pooler, statement timeout, and dashboard
  restore.
