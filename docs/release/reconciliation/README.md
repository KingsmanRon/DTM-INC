# Production schema reconciliation (9 December 2026)

**Decision: G1 and G2 remain NO-GO.**

Package 2 has been run on production (PostgreSQL 17.6). Every value this
branch previously assumed has been replaced with what production actually
has. The rehearsal passes on that exact shape. The direct-write history is
explained, and the app currently in production has been proven to work under
the restricted grants.

What is still open before G1:

- **package 3** (§4): a read-only preflight, plus a direct-write count taken
  twice, at least two clinic days apart;
- backup qualification;
- owner approvals (§7).

Branch: `claude/production-schema-reconciliation`, from integration commit
`6a635a5`. Nothing has touched production: no permission was revoked, no
history was repaired, nothing was applied or deployed.

## 1. Each production difference, as package 2 confirmed it

| Difference | Origin | Kind | Action |
| --- | --- | --- | --- |
| History has 4 rows; the expected baseline has 64 | Production was built by pasting SQL into the editor, which records no history. The 4 rows came from the MCP `apply_migration` tool, under new timestamps. | Process drift. **R14: 4/4 SAME** as repo files `0056`, `20261016071255`, `0062` and `0063`. | Ledger no-op files under production's 4 versions keep those rows. `repair --status applied` records the 63 other repo versions as metadata only. Nothing is reverted. |
| `authenticated` has INSERT, SELECT and UPDATE on `patients` and `patient_documents`; 4 clinical write policies for doctors and staff (R06, R07) | The scaffold (`e62b178`, April). The rollout plan in `f471dfc` (16 Oct) was: step 1, add the controlled operations (applied 18 Oct, 05:47 UTC); step 2, deploy the app (18 Oct, 06:08 UTC); step 3, apply `20261016071633_restrict_direct_record_writes`. **Step 3 was never done.** | **Missing security migration (P0).** | Apply `20261016071633` unchanged at G1. §2 shows the app no longer needs these grants. |
| `roles_select_authenticated` | Out-of-band | R06: an exact duplicate of `roles_read_authenticated` | `090000` drops it, and only if it still has exactly that shape. |
| 25 function fingerprints | Code pasted through the editor | R01: **all 25 `formatting_only`**. R02 returned nothing outside the repository. | `090200` re-applies the baseline bodies. The pre-check is now stricter than R01 (§3). |
| `write_audit_entry` EXECUTE | Production revoked `authenticated` | R01: production is **stricter** (`audit_writer`, `service_role`). The baseline also granted `authenticated`. | Production's grant becomes the repository's: `authenticated` is revoked in every build and not restored. |
| `search_path=public, pg_temp` on `lease_patient_document_for_compression`, `patient_document_compression_status_counts`, `rollback_patient_document_compression` and `swap_patient_document_to_compressed` | Set in production | Stricter than the baseline | Kept, and adopted in every build. `set_updated_at` has no setting in production or in the baseline, and stays that way. |
| 9 `patient_documents` columns, 4 constraints, nullable `compression_status` with no default, a different pending-work index (R03) | Out-of-band. No branch or PR has them, and no database function reads them (R04). The values were written outside the repository: 289 browser-optimised (`browser-jpeg-q85-v1`), 107 compressed (`v1`), 417 source checks, 1 attributed source deletion. | **Production capability, preserved.** | `090000` captures the exact definitions in the repository: all 9 columns nullable with no default, `source_deleted_by` is `text`, the 4 constraints exactly as R03 reports them, and the index also excludes archived documents. In production it changes nothing, and every value is kept (§5, fingerprints). |
| `file_number_reservations` (R08) | Created out-of-band; `0042` later reconstructed it in the repo from usage | Production is the original: `integer` seq, NOT NULL reason, RLS forced, 9 rows, all consumed, none with seq ≤ 0 | `090000` makes a fresh build match production and adds the missing `seq > 0` check (NOT VALID, then validated; no current row violates it). Column order stays different. |
| `patients_identity_minor_guardrails` | — | R09: already validated in production; identical to the repository definition; all 1,741 rows pass | Validated in fresh builds. No change in production. |
| `patient-documents` bucket limit | Dashboard | R10: 25 MiB. The largest object is 15.6 MB, and none exceeds the limit. MIME list identical. | Production's 25 MiB becomes the repository value. The app still enforces 10 MB after optimisation. The owner may direct otherwise. |
| `practice_settings.doctor_qualifications` default | Dashboard | Configuration | Accepted. Not changed. |
| Triggers, enums, views, sequences | — | Match | — |
| pg_cron and pg_net available but not installed | — | As planned | Installed only at G5 |
| Audit outbox (R13): 4,942 dead letters (`circuit_open`, `non_transient`, `transient_exhausted`), 2,030 processed, none recent | Historical drain failures, June to August | The package's matching heuristic found no audit-log entries for the dead-letter groups, so the historical audit trail may be incomplete. | **Untouched** by every migration; the rehearsal proves the outbox is byte-identical before and after. Audit completeness is a separate investigation (B-25): nothing is replayed or deleted. |

New uploads keep `compression_status` NULL, as in production today. The
compression worker only picks up rows explicitly marked `pending`.
`scripts/compress_patient_documents.ts` now reports NULL statuses instead of
crashing on them.

## 2. Direct writes in production (R12) and why the revoke is safe

`pg_stat_statements` recorded 4,172 direct writes by `authenticated` since
4 June 2026:

- 2,112 document inserts;
- 2,029 document renames (`original_filename` updates);
- 29 document archives;
- 2 patient updates.

The statistics cannot date individual calls, so the evidence below comes
from the code and the deployments.

| Operation | Historical direct write | Replaced by (`f471dfc`, 16 Oct) |
| --- | --- | --- |
| Document upload | The finalize route inserted into `patient_documents` with the user's client | The service-only RPC `finalize_document_upload`, bound to a server-side upload intent |
| Rename | The PATCH route updated `original_filename` | `mutate_patient_document` (`rename`) through the service client |
| Document archive | The DELETE route updated `archived_at` | `mutate_patient_document` (`archive`) |
| Patient archive and unarchive | The routes updated `patients.archived_at` directly | `set_patient_archive_state`. Demographics already used `update_patient_bundle` (June), and hospital reassignment already used `reassign_patient_hospital` (June); `f471dfc` only moved its audit write into the RPC. |

Production deployments, from the GitHub deployment record, all 65 of them:

- every deployment up to **7 Oct** (`f227423`) carried the direct writes;
- every deployment from **18 Oct** (`7466018`) onward contains `f471dfc`,
  including the current one, **`a0cf9ce`** (30 Nov). That covers 8
  deployments, and no older commit was redeployed.

In `a0cf9ce`, no code path writes `patients` or `patient_documents` through
a user's client. The operator scripts use the service key.

Rehearsed under the restricted grants (`20261016071633` applied), on a full
local stack with real Storage, a browser and synthetic data:

| App | Result |
| --- | --- |
| **`a0cf9ce`, the app in production now**, on the fully migrated database. This is the state between G1 and G2. | **20/20 pass**: registration; document upload, rename and archive; demographics edit; patient archive and unarchive; each audited, drained into the hash chain, and the chain verifies. Direct Data API insert, rename, archive and patient update are each refused (`403`, `42501`) with no data change. Evidence: `../acceptance/evidence/production-app/`. |
| The release candidate (this branch) | **58/58 pass**, including the same 6 protected-write checks (`../acceptance/`) |

The remaining proof has to come from production itself. **P01** in package
3 counts the direct writes again: the `authenticated` calls must not grow
over at least two clinic days. If they grow, something outside this
repository is still writing directly. Find it before G1.

## 3. The reconciliation migrations

Each runs in one transaction: check everything, then change, or stop and
change nothing.

| File | On production it will |
| --- | --- |
| 4 ledger files (`20260629072505_…`, `20261018054719_…`, `20261018054722_…`, `20261018054726_…`) | Nothing (`select 1`). They keep the 4 recorded rows meaningful. |
| `20261016071633_restrict_direct_record_writes` (existing) | Revoke direct INSERT, UPDATE and DELETE (including column grants). Drop the 4 clinical write policies. |
| `20261206090000_reconcile_production_drift` | Make exactly 3 changes, as the rehearsal shows: add `file_number_reservations_seq_positive`, validate it, and drop `roles_select_authenticated`. Every other item already matches. |
| `20261206090200_reconcile_drifted_functions` (generated) | Re-create the 25 functions with the baseline bodies. Owners, security modes, settings and EXECUTE grants stay as production has them. |

`090200` will not replace code it cannot prove equivalent. Its pre-check
needs both of these for each function:

- the code matches the baseline ignoring only comments and whitespace
  between tokens, with letter case counting;
- every string literal is identical.

This is stricter than R01's lowercase comparison, which would have missed,
for example, `"T"` becoming `"t"` inside `audit_iso8601_utc`'s `to_char`
format. That change alters every audit timestamp. The rehearsal makes
exactly that change and shows `090200` stops.

What this still cannot detect: whitespace inside nested dollar-quoted
strings, or code inside comments. Neither changes behaviour.

`scripts/reconciliation/generate-function-reconciliation.mjs` produces
`090200` and package 3's P02 from a baseline build. The rehearsal fails if
either committed file is stale.

## 4. Package 3: read-only, for ChatGPT's Supabase connection

File: [`inspection-3.sql`](inspection-3.sql)
(`https://github.com/KingsmanRon/DTM-INC/blob/claude/friendly-tesla-mam2y7/docs/release/reconciliation/inspection-3.sql`).
It contains three single `SELECT` statements and returns metadata and counts
only: no patient data, no secrets.

Give ChatGPT this instruction, together with the file:

> Using the Supabase connection to the DTM production project (read-only
> mode if offered), run the blocks that start with `-- P00`, `-- P02` and
> `-- P01`, one `execute_sql` call each, exactly as written. Do not run the
> `begin`, `set local` or `commit` lines. Do not change or add any SQL. Return
> each result's `rows` value unedited, as `p00_preflight.json`,
> `p02_function_code.json` and `p01_direct_writes_<today's date>.json`. After
> at least two clinic days, run `-- P01` again and return it as
> `p01_direct_writes_<that date>.json`.

What each result needs to show:

- **P00:** all 24 rows `"ok": true`. Any `false` row means `090000` would
  stop, and its `actual` shows why.
- **P02:** all 25 rows `"ok": true`. Any `false` row is a function that
  differs from the repository in letter case or a string literal. Review it
  before G1.
- **P01:** for role `authenticated`, every statement's `calls` is the same in
  both runs.

## 5. Rehearsal and qualification (synthetic data only)

`scripts/reconciliation/rehearse-reconciliation.sh` builds production's exact
shape from package 2 (`rehearsal/production-shape.sql`): the status mix
scaled from R05, 9 consumed reservations, 4,942 dead letters, 2,030
processed events, and the production function attributes. It then runs the
whole sequence. Evidence: `rehearsal/evidence/`. Last run: exit 0.

| Check | Result |
| --- | --- |
| Package 2 on the fixture | Reproduces production: R01 25 `formatting_only` (4 config, 1 execute), R02 empty, R14 4/4 SAME |
| Package 3 on the fixture | P00 24/24 ok. P02 25/25 match. |
| Stop tests | Each of these stops its migration, and nothing changes: unknown function code; a literal change the lowercase comparison misses; a different constraint |
| What changes on the production shape (`migration-notices.txt`) | `090000`: exactly the 3 changes above. `090200`: 25 bodies re-created. |
| Dry run | Exactly the 9 versions in §6 |
| Data preserved | Fingerprints identical before and after: patients, documents including all 9 production-only columns, the audit log, the outbox, reservations, consent, clinical notes, patient referrals |
| Security after | `authenticated` has SELECT only; 0 clinical write policies; `roles_read_authenticated` only; `write_audit_entry` granted to `audit_writer` and `service_role` only; 4 compression functions keep `search_path`; 25/25 functions at repository code; bucket at 25 MiB; `seq > 0` and the guardrail validated |
| Off switches | `sms_enabled` and `birthday_enabled` both false; doctors without MFA: 0 |
| pgTAP | 339 pass on the reconciled data-bearing database; 390 pass on a clean build (10 files) |
| Restore from the pre-change dump | Identical |
| Clean build compared with reconciled production | Only the accepted differences: reservation column order and the `practice_settings` default |

Branch-wide gates:

- typecheck, script typecheck, 346 unit tests, lint (0 errors), build,
  zod differential and the canonical function check all pass;
- `npm audit`: 0 vulnerabilities, including dev dependencies;
- browser acceptance: 58/58 for the release candidate and 20/20 for the
  production app (§2).

MFA is unchanged: doctors must use it, and staff MFA stays optional (both are
tested in acceptance).

## 6. Revised G1 sequence

Replaces `../06-deployment-runbook.md` G1 steps 3–6.

Pre-conditions:

- package 3 results meet §4;
- the backup position is recorded and the pre-migration dumps are taken
  (G1 steps 1–2);
- blockers B-02 to B-04 are closed;
- the owner has approved G1 in writing.

On the morning of G1, re-run package 1, P00 and P02: no new drift.

1. Repair the history (metadata only; the 4 recorded rows are kept):
   ```bash
   PENDING="20261016071633 20261206090000 20261206090200 20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300"; RECORDED="20260629072505 20261018054719 20261018054722 20261018054726"; VERSIONS=$(ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1 | sort -u | grep -vxF -f <(printf '%s\n' $PENDING $RECORDED) | tr '\n' ' '); echo "$VERSIONS" | wc -w
   ```
   The count must be 63.
   ```bash
   npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
   ```
2. Dry run:
   ```bash
   npx -y supabase@3.5.0 db push --remote --include-all --skip-vault --dry-run
   ```
   It must list exactly these 9, in this order. If it lists anything else,
   stop and revert the repair (`--status reverted $VERSIONS`).
   1. `20261016071633_restrict_direct_record_writes`
   2. `20261206090000_reconcile_production_drift`
   3. `20261206090200_reconcile_drifted_functions`
   4. `20261207090000_booking_audit_actions`
   5. `20261207090100_practice_booking`
   6. `20261208090000_comms_referrals_audit_actions`
   7. `20261208090100_patient_communications`
   8. `20261208090200_booking_hardening`
   9. `20261208090300_native_referrals`
3. Apply:
   ```bash
   npx -y supabase@3.5.0 db push --remote --include-all --skip-vault
   ```
   Each file is atomic, and the push stops at the first failure.
   - If `090000` or `090200` stops, the database stays consistent, and
     `a0cf9ce` keeps working: it was rehearsed under the restricted grants.
     Record the message and stop.
4. Verify (read-only):
   - the probe and package 1;
   - compare with `expected/after-reconciliation.tsv`; expect only the two
     accepted differences;
   - package 3 P00 shows the roles row and the seq check as now reconciled;
   - the runbook 08 §2 "after" queries;
   - one real document rename and one demographic edit by staff in the
     production app.
5. G2 is unchanged: the app, then
   `supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql`.

## 7. Gate decision

| Gate | Status | Closes when |
| --- | --- | --- |
| G0 | **Done.** Packages 1, 2 and 3 have run; the drift is classified. | — |
| Reconciliation | **Done.** Built and rehearsed on production's exact shape. Package 3 (9 Dec): P00 24/24, P02 25/25 (`evidence/package3-production.md`). Merged into the integration branch (PR #135). | — |
| Revoke observation | **Open.** First P01 on 9 Dec 08:23 SAST: 4,172 | A second P01, at least two full clinic days later, unchanged (B-21) |
| G1 | **NO-GO** | Second P01; backup position and dumps (B-02 to B-05); owner approval (B-07). Execute with `../09-g1-execution-checklist.md`. |
| G2 | **NO-GO** | G1 complete, plus the G2 conditions in `../08-blocker-register.md` |

Passing tests do not mean production is ready. They show the procedure works
on the shape packages 1 and 2 describe. Package 3 checked the remaining
assumptions on production itself.

Backups: the ledger records 2,951 active backed-up objects and 107 removed
originals, and the latest successful run was 9 December 2026 at 03:41 SAST.
S3 object integrity and database recovery coverage are still unqualified
(B-05, B-16, B-17).
