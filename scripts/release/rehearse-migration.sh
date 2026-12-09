#!/usr/bin/env bash
# Local, production-shaped rehearsal of the DTM production migration.
#
# Builds the baseline schema (every migration up to 20261016071633), loads
# synthetic data at production volume, cuts the migration history down to the
# four versions production records, then runs the production procedure:
# inspection, probe, backup, history repair, dry run, the six migrations,
# post-deploy SQL, checks, the DOB backfill dry run, pgTAP, and a restore of
# the pre-migration backup. Evidence goes to docs/release/rehearsal/evidence/.
#
#   scripts/release/rehearse-migration.sh
#
# Needs the local Supabase database (supabase start / db start). It resets
# that LOCAL database. It never connects to any remote project.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
EV="$ROOT/docs/release/rehearsal/evidence"
mkdir -p "$EV"
DB=${REHEARSAL_DB_CONTAINER:-supabase_db_dtm-inc}
SB=(npx -y supabase@3.5.0)
export SUPABASE_INTERNAL_IMAGE_REGISTRY=${SUPABASE_INTERNAL_IMAGE_REGISTRY:-docker.io}
# The four versions production records (8 December inspection). Refresh from
# inspection q01 before the real run; the procedure does not depend on which.
PROD_RECORDED=${PROD_RECORDED:-"0062 0063 20261016071255 20261016071633"}
PENDING=(20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300)

psqlq() { docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -At -F $'\t' "$@"; }
step() { echo; echo "== $(date -u +%H:%M:%S) $*"; }
timed() { local s=$(date +%s.%N); "$@"; echo "   took $(printf '%.1f' "$(echo "$(date +%s.%N) - $s" | bc)")s"; }

HOLD=$(mktemp -d)
restore_pending() { for v in "${PENDING[@]}"; do [ -e "$HOLD/$v"_*.sql ] && mv "$HOLD/$v"_*.sql supabase/migrations/ || true; done; }
trap restore_pending EXIT

exec > >(tee "$EV/rehearsal.log") 2>&1
echo "DTM migration rehearsal $(date -u +%FT%TZ) on $(git rev-parse --short HEAD)"

step "1. Baseline schema: every migration except the six pending ones"
for v in "${PENDING[@]}"; do mv supabase/migrations/"$v"_*.sql "$HOLD/"; done
timed "${SB[@]}" db reset --local >/dev/null
psqlq -c "select count(*) || ' baseline versions recorded' from supabase_migrations.schema_migrations"

step "2. Production-shaped synthetic data"
timed psqlq -q -o /dev/null < docs/release/rehearsal/seed-production-shape.sql
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-baseline-full-history.tsv"

step "3. Cut the history down to the four versions production records"
in_list=$(printf "'%s'," $PROD_RECORDED); in_list=${in_list%,}
psqlq -c "delete from supabase_migrations.schema_migrations where version not in ($in_list)"
psqlq -c "select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations"

step "4. Read-only inspection (what the production package returns), then compare with the repository baseline"
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-before.tsv"
node scripts/release/compare-inspection.mjs "$EV/inspection-baseline-full-history.tsv" "$EV/inspection-before.tsv" > "$EV/compare-before.txt" || true
grep -E "^(DIFF|same|info)|schema differences" "$EV/compare-before.txt"

step "5. Migration probe"
node scripts/migration-probe.mjs > "$HOLD/probe.sql"
restore_pending   # the probe must see the six pending files too
node scripts/migration-probe.mjs > "$HOLD/probe.sql"
psqlq < "$HOLD/probe.sql" > "$EV/probe-before.tsv"
awk -F'\t' '{print $3}' "$EV/probe-before.tsv" | sort | uniq -c
echo "   pending versions:"; grep -E "^2026120[78]" "$EV/probe-before.tsv" | awk -F'\t' '{print "   " $1, $2, $3}'
bad=$(awk -F'\t' '$1 !~ /^2026120[78]/ && ($3 == "partial" || $3 == "absent")' "$EV/probe-before.tsv" | wc -l)
badp=$(awk -F'\t' '$1 ~ /^2026120[78]/ && $3 != "absent"' "$EV/probe-before.tsv" | wc -l)
echo "   baseline versions partial/absent: $bad; pending versions not absent: $badp"
[ "$bad" -eq 0 ] && [ "$badp" -eq 0 ] || { echo "STOP: probe does not match the expected baseline"; exit 1; }

step "6. Backup before any change (custom-format dump of the whole database)"
timed docker exec "$DB" pg_dump -U postgres -Fc -f /tmp/rehearsal-before.dump postgres
docker exec "$DB" sh -c 'ls -l /tmp/rehearsal-before.dump | awk "{print \"   dump bytes: \" \$5}"; pg_restore -l /tmp/rehearsal-before.dump | grep -c "TABLE DATA" | sed "s/^/   tables with data in the dump: /"'

step "7. Counts before"
counts_sql="select 'patients', count(*) from public.patients union all select 'patients active', count(*) from public.patients where status = 'active'
 union all select 'access_referral_inbox', count(*) from public.access_referral_inbox union all select 'patient_referrals', count(*) from public.patient_referrals
 union all select 'patient_documents', count(*) from public.patient_documents union all select 'clinical_notes', count(*) from public.clinical_notes
 union all select 'audit_logs', count(*) from public.audit_logs union all select 'consent_records', count(*) from public.consent_records"
psqlq -c "$counts_sql" | tee "$EV/counts-before.tsv"
psqlq -c "select md5(string_agg(id::text || file_number || coalesce(id_number, '') || updated_at::text, ',' order by id)) from public.patients" > "$EV/patients-md5-before.txt"
psqlq -c "select md5(string_agg(id::text || entry_hash, ',' order by id)) from public.audit_logs" > "$EV/audit-md5-before.txt"

step "8. Repair the history: mark the qualified baseline versions applied (metadata only)"
baseline_versions=$(awk -F'\t' '$1 !~ /^2026120[78]/ && $2 == "f" {print $1}' "$EV/probe-before.tsv" | tr '\n' ' ')
echo "   marking $(echo $baseline_versions | wc -w) versions"
timed "${SB[@]}" migration repair --status applied $baseline_versions >/dev/null
"${SB[@]}" migration list 2>/dev/null | tee "$EV/migration-list-after-repair.txt" | tail -8

step "9. Dry run: must list exactly the six pending migrations"
"${SB[@]}" db push --dry-run --skip-vault 2>&1 | tee "$EV/push-dry-run.txt"
listed=$(grep -oE "2026120[78][0-9]{6}" "$EV/push-dry-run.txt" | sort -u | tr '\n' ' ')
[ "$listed" = "$(printf '%s ' "${PENDING[@]}")" ] || { echo "STOP: dry run lists: $listed"; exit 1; }

step "10. Apply the six migrations"
timed "${SB[@]}" db push --skip-vault 2>&1 | tail -3

step "11. Post-deploy SQL (withdraw the ACCESS reception actions)"
psqlq -q < supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql && echo "   applied"
psqlq -c "select 'accept/decline executable by any API role after withdrawal', count(*) from (values ('anon'), ('authenticated'), ('service_role')) r(role)
  cross join (values ('public.accept_access_referral(uuid, uuid, public.referrer_type)'), ('public.decline_access_referral(uuid, text)')) f(fn)
  where has_function_privilege(r.role, f.fn::regprocedure, 'EXECUTE')" | tee "$EV/withdrawal-check.tsv"
grep -q $'\t0$' "$EV/withdrawal-check.tsv" || { echo "   withdrawal did not take effect"; exit 1; }

step "12. Checks after the migration"
psqlq -c "$counts_sql" | tee "$EV/counts-after.tsv"
diff <(cat "$EV/counts-before.tsv") "$EV/counts-after.tsv" && echo "   existing record counts unchanged"
psqlq -c "select md5(string_agg(id::text || file_number || coalesce(id_number, '') || updated_at::text, ',' order by id)) from public.patients" > "$EV/patients-md5-after.txt"
psqlq -c "select md5(string_agg(id::text || entry_hash, ',' order by id)) from public.audit_logs" > "$EV/audit-md5-after.txt"
cmp -s "$EV/patients-md5-before.txt" "$EV/patients-md5-after.txt" && echo "   patient rows byte-identical (id, file number, ID number, updated_at)"
cmp -s "$EV/audit-md5-before.txt" "$EV/audit-md5-after.txt" && echo "   audit chain rows unchanged" || echo "   audit rows changed (expected only if the migrations append audit events)"
psqlq -c "select 'inbox rows without a canonical referral', count(*) from public.access_referral_inbox i where not exists (select 1 from public.referrals r where r.legacy_access_inbox_id = i.id)
  union all select 'referrals backfilled from ACCESS', count(*) from public.referrals where legacy_access_inbox_id is not null
  union all select 'backfilled status ' || i.status || ' -> ' || r.status, count(*) from public.access_referral_inbox i join public.referrals r on r.legacy_access_inbox_id = i.id group by i.status, r.status
  union all select 'sms_enabled', (select count(*) from public.messaging_settings where sms_enabled)
  union all select 'birthday_enabled', (select count(*) from public.messaging_settings where birthday_enabled)" | tee "$EV/checks-after.tsv"
node scripts/migration-probe.mjs > "$HOLD/probe.sql"
psqlq < "$HOLD/probe.sql" > "$EV/probe-after.tsv"
echo "   probe after:"; awk -F'\t' '{print $2, $3}' "$EV/probe-after.tsv" | sort | uniq -c
psqlq -c "select 'anon EXECUTE on public application functions', count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE') and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  union all select 'anon-readable public tables with an anon policy or without RLS', count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege('anon', c.oid, 'SELECT') and (not c.relrowsecurity or exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and ('anon' = any (p.roles) or 'public' = any (p.roles))))
  union all select 'public tables without RLS', count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity" | tee "$EV/exposure-after.tsv"
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-after.tsv"

step "13. Date-of-birth backfill: dry run only"
psqlq -c "select * from public.backfill_patient_dates_of_birth(false)" | tee "$EV/dob-backfill-dry-run.tsv"
psqlq -c "select 'patients with a date of birth after the dry run', count(*) from public.patients where date_of_birth is not null"

step "14. Permissions and behaviour: pgTAP on the migrated, repaired, data-bearing database"
# Two suites assert exact row counts over their own fixtures, so they need empty
# tables, and run on the clean build in step 17 instead:
#   access_referral_inbox: also exercises the reception actions the post-deploy SQL withdraws;
#   document_backups: counts pending objects, which the seeded documents would add to.
mapfile -t suites < <(ls supabase/tests/*.test.sql | grep -vE "/(access_referral_inbox|document_backups)\.test\.sql$")
"${SB[@]}" test db "${suites[@]}" 2>&1 | grep -E "^Files=|^Result|not ok|Failed" | tee "$EV/pgtap-after.txt"

step "15. Restore the pre-migration backup into a separate database and compare"
psqlq -c "drop database if exists rehearsal_restore" -c "create database rehearsal_restore"
timed docker exec "$DB" sh -c 'pg_restore -U supabase_admin -d rehearsal_restore --exit-on-error /tmp/rehearsal-before.dump 2> /tmp/restore.err || (tail -5 /tmp/restore.err; exit 1)'
docker exec -i "$DB" psql -U postgres -X -At -F $'\t' -d rehearsal_restore -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-restored.tsv"
node scripts/release/compare-inspection.mjs "$EV/inspection-before.tsv" "$EV/inspection-restored.tsv" > "$EV/compare-restored.txt" && echo "   restored schema identical to the pre-migration schema" || { awk '/^DIFF/{p=1} /^(same|info)/{p=0} p' "$EV/compare-restored.txt"; exit 1; }
docker exec -i "$DB" psql -U postgres -X -At -F $'\t' -d rehearsal_restore -c "$counts_sql" > "$EV/counts-restored.tsv"
diff "$EV/counts-before.tsv" "$EV/counts-restored.tsv" && echo "   restored record counts identical"
docker exec -i "$DB" psql -U postgres -X -At -d rehearsal_restore -c "select md5(string_agg(id::text || entry_hash, ',' order by id)) from public.audit_logs" | cmp -s - "$EV/audit-md5-before.txt" && echo "   restored audit chain identical"
psqlq -c "drop database rehearsal_restore"

step "16. Undo of a history repair (metadata only), rehearsed on the repaired versions"
"${SB[@]}" migration repair --status reverted 0001 >/dev/null && psqlq -c "select 'after revert, 0001 recorded: ' || exists (select 1 from supabase_migrations.schema_migrations where version = '0001')"
"${SB[@]}" migration repair --status applied 0001 >/dev/null && psqlq -c "select 'after re-apply, 0001 recorded: ' || exists (select 1 from supabase_migrations.schema_migrations where version = '0001')"

step "17. The rehearsed schema equals a clean build of the release (definitions, grants, policies, triggers)"
timed "${SB[@]}" db reset --local >/dev/null 2>&1
psqlq -q < supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-clean-build.tsv"
node scripts/release/compare-inspection.mjs "$EV/inspection-clean-build.tsv" "$EV/inspection-after.tsv" > "$EV/compare-after-vs-clean.txt" \
  && echo "   0 schema differences between the repaired-and-migrated database and a clean build" \
  || { awk '/^DIFF/{p=1} /^(same|info)/{p=0} p' "$EV/compare-after-vs-clean.txt" | head -40; exit 1; }
# The full suite runs before the post-deploy withdrawal (access_referral_inbox exercises those actions).
timed "${SB[@]}" db reset --local >/dev/null 2>&1
"${SB[@]}" test db 2>&1 | grep -E "^Files=|^Result|not ok|Failed" | tee "$EV/pgtap-clean-build.txt"

step "18. Expected outputs for the production package"
mkdir -p docs/release/prod-inspection/expected
cp "$EV/inspection-baseline-full-history.tsv" docs/release/prod-inspection/expected/baseline.tsv
cp "$EV/inspection-clean-build.tsv" docs/release/prod-inspection/expected/after-deploy.tsv
echo "   expected/baseline.tsv (before) and expected/after-deploy.tsv (after) written"

echo; echo "Rehearsal complete."
