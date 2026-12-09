#!/usr/bin/env bash
# Local rehearsal of the production schema reconciliation and release
# migration, on the production shape G0 reported (synthetic data only).
#
#   scripts/reconciliation/rehearse-reconciliation.sh
#
# Builds what production has (every migration up to 0063 plus
# protected_record_operations, WITHOUT restrict_direct_record_writes), loads
# production-volume synthetic data, recreates every G0 difference
# (docs/release/reconciliation/rehearsal/production-shape.sql), records only
# production's four history versions, then runs the revised procedure:
# inspections, the two stop tests, backup, history repair, dry run, push,
# post-deploy SQL, preservation checks, pgTAP, restore, and a comparison with a
# clean build. Evidence: docs/release/reconciliation/rehearsal/evidence/.
#
# Resets the LOCAL Supabase database only. Never connects to a remote project.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
EV="$ROOT/docs/release/reconciliation/rehearsal/evidence"
mkdir -p "$EV"
DB=${REHEARSAL_DB_CONTAINER:-supabase_db_dtm-inc}
SB=(npx -y supabase@3.5.0)
export SUPABASE_INTERNAL_IMAGE_REGISTRY=${SUPABASE_INTERNAL_IMAGE_REGISTRY:-docker.io}
RECORDED=(20260629072505 20261018054719 20261018054722 20261018054726)
# Equivalent repository file for each recorded version (R14 proves it on production).
declare -A RECORDED_SOURCE=([20260629072505]=0056 [20261018054719]=20261016071255 [20261018054722]=0062 [20261018054726]=0063)
PENDING=(20261016071633 20261206090000 20261206090200 20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300)

psqlq() { docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -At -F $'\t' "$@"; }
step() { echo; echo "== $(date -u +%H:%M:%S) $*"; }
fail() { echo "STOP: $*"; exit 1; }

HOLD=$(mktemp -d)
restore_pending() { for v in "${PENDING[@]}"; do for f in "$HOLD/$v"_*.sql; do if [ -e "$f" ]; then mv "$f" supabase/migrations/; fi; done; done; return 0; }
trap restore_pending EXIT

exec > >(tee "$EV/rehearsal.log") 2>&1
echo "DTM reconciliation rehearsal $(date -u +%FT%TZ) on $(git rev-parse --short HEAD)"

step "1. What production has: every migration up to 0063 plus protected_record_operations (no restrict_direct_record_writes)"
for v in "${PENDING[@]}"; do mv supabase/migrations/"$v"_*.sql "$HOLD/"; done
"${SB[@]}" db reset --local >/dev/null 2>&1
psqlq -c "select count(*) || ' versions applied' from supabase_migrations.schema_migrations"
# This is also the baseline build the function reconciliation is generated
# from: the committed file must be exactly what the generator produces now.
P3=docs/release/reconciliation/inspection-3.sql; p3_before=$(md5sum < "$P3")
node scripts/reconciliation/generate-function-reconciliation.mjs "$DB" | sed 's/^/   /'
if [ "$(md5sum < "$P3")" != "$p3_before" ] && [ "${REGENERATE:-}" != 1 ]; then fail "$P3 P02 block was stale: it is now regenerated; review and commit it"; fi
FN=20261206090200_reconcile_drifted_functions.sql
if ! cmp -s "supabase/migrations/$FN" "$HOLD/$FN"; then
  if [ "${REGENERATE:-}" = 1 ]; then mv "supabase/migrations/$FN" "$HOLD/$FN"; echo "   regenerated $FN"
  else rm "supabase/migrations/$FN"; fail "$FN is stale: re-run with REGENERATE=1 and commit it"; fi
else rm "supabase/migrations/$FN"; echo "   $FN is current"; fi

step "2. Production-volume synthetic data, then production's shape (G0 differences)"
psqlq -q -o /dev/null < docs/release/rehearsal/seed-production-shape.sql
psqlq -q < docs/release/reconciliation/rehearsal/production-shape.sql
psqlq -c "select 'patients', count(*) from public.patients union all select 'documents', count(*) from public.patient_documents
  union all select 'documents with source deleted', count(*) from public.patient_documents where source_deleted_at is not null
  union all select 'outbox dead-lettered', count(*) from public.audit_log_outbox where dead_lettered_at is not null and processed_at is null
  union all select 'reservations', count(*) from public.file_number_reservations"

step "3. Production's history: only the four recorded versions, with the statements they applied"
for v in "${RECORDED[@]}"; do
  psqlq -c "update supabase_migrations.schema_migrations r set statements = s.statements from supabase_migrations.schema_migrations s
             where r.version = '$v' and s.version = '${RECORDED_SOURCE[$v]}'" >/dev/null
done
in_list=$(printf "'%s'," "${RECORDED[@]}"); in_list=${in_list%,}
psqlq -c "delete from supabase_migrations.schema_migrations where version not in ($in_list)" >/dev/null
psqlq -c "select string_agg(version || ' ' || name, '; ' order by version) from supabase_migrations.schema_migrations"

step "4. G0 inspection (package 1) on the production shape, compared with the repository baseline"
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/g0-production-shape.tsv"
node scripts/release/compare-inspection.mjs docs/release/prod-inspection/expected/baseline.tsv "$EV/g0-production-shape.tsv" > "$EV/g0-compare.txt" || true
grep -E "^(DIFF|same|info)|schema differences" "$EV/g0-compare.txt" | sed 's/^/   /'
grep -qE "patients_clinical_write" "$EV/g0-compare.txt" || fail "fixture does not reproduce the clinical write policies"
grep -qE "source_retention_status" "$EV/g0-compare.txt" || fail "fixture does not reproduce the document columns"

step "5. Package 2 on the production shape"
psqlq -q < docs/release/reconciliation/inspection-2.sql > "$EV/package2-production-shape.tsv"
cut -f1 "$EV/package2-production-shape.tsv" | tr '\n' ' '; echo
node -e '
  const rows = Object.fromEntries(require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.includes("\t")).map((l) => [l.slice(0, l.indexOf("\t")), JSON.parse(l.slice(l.indexOf("\t") + 1))]));
  const c = {}; for (const r of rows.r01_function_classification) (c[r.classification] ||= []).push(r.k.slice(0, r.k.indexOf("(")) + (Object.keys(r.attribute_diffs).length ? " [" + Object.keys(r.attribute_diffs).join(",") + "]" : ""));
  for (const [k, v] of Object.entries(c)) console.log("   R01 " + k + " (" + v.length + "): " + v.filter((x) => k !== "same_body_as_baseline" || x.includes("[")).join(", "));
  console.log("   R02 function sources returned: " + rows.r02_function_source.length);
  console.log("   R11 write paths: " + rows.r11_write_paths.filter((r) => r.k.startsWith("function")).map((r) => r.k.slice(9, r.k.indexOf("(")) + (r.security_definer ? "" : "(invoker)")).join(", "));
  for (const r of rows.r13_audit_outbox.filter((r) => r.k.startsWith("state"))) console.log("   R13 " + r.k + ": " + r.events);
' "$EV/package2-production-shape.tsv"
node scripts/reconciliation/compare-recorded-migrations.mjs "$EV/package2-production-shape.tsv" | sed 's/^/   R14 /' | tee "$EV/recorded-migrations.txt"
psqlq -q < docs/release/reconciliation/inspection-3.sql > "$EV/package3-production-shape.tsv"
node -e '
  const l = require("fs").readFileSync(process.argv[1], "utf8").split("\n").find((x) => x.startsWith("p00_preflight\t"));
  const rows = JSON.parse(l.slice(l.indexOf("\t") + 1)); const bad = rows.filter((r) => !r.ok);
  console.log("   P00 preflight: " + (rows.length - bad.length) + " of " + rows.length + " ok" + (bad.length ? ": " + bad.map((r) => r.k).join(", ") : ""));
  process.exit(bad.length ? 1 : 0);' "$EV/package3-production-shape.tsv" || fail "package 3 preflight fails on the production shape"
node -e '
  const l = require("fs").readFileSync(process.argv[1], "utf8").split("\n").find((x) => x.startsWith("p02_function_code\t"));
  const rows = JSON.parse(l.slice(l.indexOf("\t") + 1)); const bad = rows.filter((r) => !r.ok);
  console.log("   P02 function code: " + (rows.length - bad.length) + " of " + rows.length + " match the baseline" + (bad.length ? ": " + bad.map((r) => r.k).join(", ") : ""));
  process.exit(bad.length || rows.length !== 25 ? 1 : 0);' "$EV/package3-production-shape.tsv" || fail "package 3 function check fails on the production shape"

step "6. Stop tests: the reconciliation migrations refuse what they do not recognise, and change nothing"
restore_pending
before=$(psqlq -c "select md5(string_agg(pg_get_functiondef(p.oid), '' order by p.oid)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'")
saved=$(psqlq -c "select pg_get_functiondef('public.release_maintenance_lock(text)'::regprocedure)")
psqlq -q -c "create or replace function public.release_maintenance_lock(p_name text) returns void language plpgsql security definer set search_path = public, pg_temp as \$\$ begin perform 1; end \$\$"
out=$(docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -q < supabase/migrations/20261206090200_reconcile_drifted_functions.sql 2>&1 || true)
echo "$out" | grep -o "function reconciliation stopped, nothing changed: .*" | cut -c1-200 | sed 's/^/   /'
echo "$out" | grep -q "code not from the repository" || fail "function reconciliation did not stop on unknown code"
printf '%s;\n' "$saved" | psqlq -q
# A change the old lowercase comparison could not see: "T" -> "t" inside the
# to_char format of audit_iso8601_utc (it would change every audit timestamp).
saved=$(psqlq -c "select pg_get_functiondef('public.audit_iso8601_utc(timestamp with time zone)'::regprocedure)")
printf '%s;\n' "${saved/\"T\"/\"t\"}" | psqlq -q
psqlq -q < docs/release/reconciliation/inspection-3.sql | grep '^p02_function_code' | grep -q '"k": "audit_iso8601_utc(timestamp with time zone)", "ok": false' || fail "P02 did not flag the literal change"
out=$(docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -q < supabase/migrations/20261206090200_reconcile_drifted_functions.sql 2>&1 || true)
echo "$out" | grep -o "function reconciliation stopped, nothing changed: .*" | cut -c1-200 | sed 's/^/   /'
echo "$out" | grep -q "audit_iso8601_utc(timestamp with time zone): differs from the baseline in letter case, a string literal or version (code, literals)" || fail "function reconciliation did not stop on a literal change"
printf '%s;\n' "$saved" | psqlq -q
after=$(psqlq -c "select md5(string_agg(pg_get_functiondef(p.oid), '' order by p.oid)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'")
[ "$before" = "$after" ] && echo "   functions unchanged after the stop" || fail "functions changed"
psqlq -q -c "alter table public.patient_documents drop constraint patient_documents_source_file_size_chk, add constraint patient_documents_source_file_size_chk check (source_file_size is null or source_file_size > 0)"
out=$(docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -q < supabase/migrations/20261206090000_reconcile_production_drift.sql 2>&1 || true)
echo "$out" | grep -o "production drift reconciliation stopped, nothing changed: .*" | cut -c1-200 | sed 's/^/   /'
echo "$out" | grep -q "patient_documents_source_file_size_chk" || fail "drift reconciliation did not stop on a different constraint"
psqlq -q -c "alter table public.patient_documents drop constraint patient_documents_source_file_size_chk, add constraint patient_documents_source_file_size_chk check (source_file_size is null or source_file_size >= 0)"
psqlq -c "select 'source columns still present', count(*) from pg_attribute where attrelid = 'public.patient_documents'::regclass and attname like 'source%' and not attisdropped"
for v in "${PENDING[@]}"; do mv supabase/migrations/"$v"_*.sql "$HOLD/"; done

step "7. Backup before any change"
docker exec "$DB" pg_dump -U postgres -Fc -f /tmp/reconcile-before.dump postgres
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-before.tsv"

step "8. Preservation fingerprints before"
fp_sql="select 'patients', count(*)::text, md5(string_agg(id::text || file_number || coalesce(id_number, '') || updated_at::text, ',' order by id)) from public.patients
 union all select 'documents (incl. production-only columns)', count(*)::text, md5(string_agg(concat_ws('|', id, storage_key, file_size, compression_status, upload_optimisation_status, upload_optimisation_version, source_mime_type, source_file_size, source_retention_status, source_object_checked_at, source_deleted_at, source_deleted_by, source_delete_reason), ',' order by id)) from public.patient_documents
 union all select 'audit_logs', count(*)::text, md5(string_agg(id::text || entry_hash, ',' order by id)) from public.audit_logs
 union all select 'audit outbox', count(*)::text, md5(string_agg(concat_ws('|', id, processed_at, dead_lettered_at, attempt_count, md5(payload_json::text)), ',' order by id)) from public.audit_log_outbox
 union all select 'audit outbox dead-lettered unprocessed', count(*)::text, '' from public.audit_log_outbox where dead_lettered_at is not null and processed_at is null
 union all select 'file_number_reservations', count(*)::text, md5(string_agg(concat_ws('|', prefix, year, seq, reason, consumed_at), ',' order by prefix, year, seq)) from public.file_number_reservations
 union all select 'consent_records', count(*)::text, md5(string_agg(id::text, ',' order by id)) from public.consent_records
 union all select 'clinical_notes', count(*)::text, md5(string_agg(id::text || coalesce(updated_at::text, ''), ',' order by id)) from public.clinical_notes
 union all select 'patient_referrals', count(*)::text, md5(string_agg(id::text, ',' order by id)) from public.patient_referrals"
psqlq -c "$fp_sql" | tee "$EV/fingerprints-before.tsv"

step "9. History repair: record the repository versions production already has (metadata only)"
restore_pending
applied=$(ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1 | sort -u | while read -r v; do
  case " ${PENDING[*]} ${RECORDED[*]} " in *" $v "*) ;; *) echo "$v";; esac; done | tr '\n' ' ')
echo "   marking $(echo $applied | wc -w) versions applied; production's four recorded rows are kept"
"${SB[@]}" migration repair --status applied $applied >/dev/null 2>&1
psqlq -c "select count(*) || ' rows; recorded rows kept: ' || count(*) filter (where version in ($in_list)) from supabase_migrations.schema_migrations"

step "10. Dry run: exactly the security correction, the two reconciliation migrations and the six release migrations"
"${SB[@]}" db push --include-all --dry-run --skip-vault 2>&1 | tee "$EV/push-dry-run.txt" | grep -E "^ ?•|Would push" | sed 's/^/   /'
listed=$(grep -oE "20[0-9]{12}_" "$EV/push-dry-run.txt" | tr -d _ | sort -u | tr '\n' ' ')
[ "$listed" = "$(printf '%s ' "${PENDING[@]}")" ] || fail "dry run lists: $listed"

step "11. Apply (one push, in version order)"
"${SB[@]}" db push --include-all --skip-vault 2>&1 | tee "$EV/push.txt" | grep -E "NOTICE|Applying|Finished|ERROR" | sed 's/^/   /'

step "12. Post-deploy SQL"
psqlq -q < supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql && echo "   applied"

step "13. Preservation and security checks"
psqlq -c "$fp_sql" | tee "$EV/fingerprints-after.tsv"
diff "$EV/fingerprints-before.tsv" "$EV/fingerprints-after.tsv" && echo "   every fingerprint identical: no patient, document, audit, outbox or reservation row changed" || fail "rows changed"
psqlq -c "select 'authenticated privileges on ' || t, coalesce(string_agg(p, ',' order by p), 'none') from (values ('patients'), ('patient_documents')) v(t)
   cross join lateral (select p from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p where has_table_privilege('authenticated', 'public.' || t, p)) x group by t
 union all select 'clinical write policies left', count(*)::text from pg_policies where policyname in ('patients_clinical_write','patients_clinical_update','patient_documents_clinical_insert','patient_documents_clinical_update')
 union all select 'roles policies', string_agg(policyname, ',') from pg_policies where tablename = 'roles'
 union all select 'write_audit_entry EXECUTE', string_agg(case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end, ',' order by 1) from pg_proc p, aclexplode(p.proacl) x where p.proname = 'write_audit_entry' and x.privilege_type = 'EXECUTE'
 union all select 'compression functions with search_path=public, pg_temp', count(*)::text from pg_proc where proname in ('lease_patient_document_for_compression','patient_document_compression_status_counts','rollback_patient_document_compression','swap_patient_document_to_compressed') and proconfig = array['search_path=public, pg_temp']
 union all select 'set_updated_at settings', coalesce(array_to_string(proconfig, ','), 'none') from pg_proc where proname = 'set_updated_at'
 union all select 'drifted functions at repository code', count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and md5(p.prosrc) = any (array[$(node scripts/reconciliation/build-function-catalog.mjs | grep -E ", (true, (true|false)|false, true)\)" | grep -oE "^ *\('[a-z_0-9]+', '[0-9a-f]{32}'" | grep -oE "[0-9a-f]{32}" | sed "s/.*/'&'/" | paste -sd,)])
 union all select 'patient-documents bucket limit', file_size_limit::text from storage.buckets where id = 'patient-documents'
 union all select 'reservation seq > 0 validated', convalidated::text from pg_constraint where conname = 'file_number_reservations_seq_positive'
 union all select 'identity guardrail validated', convalidated::text from pg_constraint where conname = 'patients_identity_minor_guardrails'
 union all select 'sms_enabled', count(*)::text from public.messaging_settings where sms_enabled
 union all select 'birthday_enabled', count(*)::text from public.messaging_settings where birthday_enabled
 union all select 'referrals backfilled from ACCESS', count(*)::text from public.referrals where legacy_access_inbox_id is not null
 union all select 'doctors without MFA', count(*)::text from public.app_users u join public.roles r on r.id = u.role_id where r.name = 'doctor' and not u.mfa_enabled
 union all select 'history rows', count(*)::text from supabase_migrations.schema_migrations" | tee "$EV/checks-after.tsv"
grep -qP "^authenticated privileges on patients\tSELECT$" "$EV/checks-after.tsv" || fail "patients still writable"
grep -qP "^authenticated privileges on patient_documents\tSELECT$" "$EV/checks-after.tsv" || fail "documents still writable"
grep -qP "^clinical write policies left\t0$" "$EV/checks-after.tsv" || fail "clinical write policies remain"
grep -qP "^write_audit_entry EXECUTE\taudit_writer,service_role$" "$EV/checks-after.tsv" || fail "write_audit_entry grants not production's"
grep -qP "^compression functions with search_path=public, pg_temp\t4$" "$EV/checks-after.tsv" || fail "compression function settings lost"
grep -qP "^drifted functions at repository code\t25$" "$EV/checks-after.tsv" || fail "a drifted function is not at repository code"
grep -qP "^patient-documents bucket limit\t26214400$" "$EV/checks-after.tsv" || fail "bucket limit changed"
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-after.tsv"

step "14. pgTAP on the reconciled, data-bearing database"
# As in the release rehearsal: suites asserting exact counts over their own
# fixtures run on the clean build in step 16 instead.
mapfile -t suites < <(ls supabase/tests/*.test.sql | grep -vE "/(access_referral_inbox|document_backups)\.test\.sql$")
"${SB[@]}" test db "${suites[@]}" 2>&1 | grep -E "^Files=|^Result|not ok|Failed" | tee "$EV/pgtap-after.txt"
grep -q "Result: PASS" "$EV/pgtap-after.txt" || fail "pgTAP failed on the reconciled database"

step "15. Restore the backup into a separate database: identical to the pre-change state"
psqlq -c "drop database if exists reconcile_restore" -c "create database reconcile_restore" >/dev/null
docker exec "$DB" sh -c 'pg_restore -U supabase_admin -d reconcile_restore --exit-on-error /tmp/reconcile-before.dump 2> /tmp/restore.err || (tail -5 /tmp/restore.err; exit 1)'
docker exec -i "$DB" psql -U postgres -X -At -F $'\t' -d reconcile_restore -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-restored.tsv"
node scripts/release/compare-inspection.mjs "$EV/inspection-before.tsv" "$EV/inspection-restored.tsv" > "$EV/compare-restored.txt" && echo "   restored schema identical to the pre-change schema" || fail "restore differs"
# The CLI does not print NOTICEs: replay the three correcting migrations on
# the restored copy to record what each one changes on the production shape.
for f in 20261016071633_restrict_direct_record_writes 20261206090000_reconcile_production_drift 20261206090200_reconcile_drifted_functions; do
  echo "-- $f"; docker exec -i "$DB" psql -U postgres -X -v ON_ERROR_STOP=1 -q -d reconcile_restore < "supabase/migrations/$f.sql" 2>&1 | { grep -E "NOTICE|ERROR" | grep -v "does not exist, skipping" || true; }
done | tee "$EV/migration-notices.txt" | sed 's/^/   /'
# On production's shape exactly two things change: the missing seq > 0 check
# (added, then validated) and the duplicate roles policy.
grep -qF "production drift reconciliation: 3 change(s): alter table public.file_number_reservations add constraint file_number_reservations_seq_positive check (seq > 0) not valid; alter table public.file_number_reservations validate constraint file_number_reservations_seq_positive; drop policy roles_select_authenticated on public.roles" "$EV/migration-notices.txt" || fail "drift reconciliation would change more than the seq check and the duplicate roles policy"
psqlq -c "drop database reconcile_restore" >/dev/null

step "16. Clean build of this branch, full pgTAP, and the difference from the reconciled production shape"
"${SB[@]}" db reset --local >/dev/null 2>&1
psqlq -q < supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql
psqlq -q < docs/release/prod-inspection/inspection.sql > "$EV/inspection-clean-build.tsv"
node scripts/release/compare-inspection.mjs "$EV/inspection-clean-build.tsv" "$EV/inspection-after.tsv" > "$EV/compare-clean-vs-reconciled.txt" || true
grep -E "^(DIFF|same|info)|schema differences" "$EV/compare-clean-vs-reconciled.txt" | sed 's/^/   /'
"${SB[@]}" db reset --local >/dev/null 2>&1
"${SB[@]}" test db 2>&1 | grep -E "^Files=|^Result|not ok|Failed" | tee "$EV/pgtap-clean.txt"
grep -q "Result: PASS" "$EV/pgtap-clean.txt" || fail "pgTAP failed on the clean build"

step "17. Expected outputs for production"
mkdir -p docs/release/reconciliation/expected
cp "$EV/g0-production-shape.tsv" docs/release/reconciliation/expected/production-shape-before.tsv
cp "$EV/inspection-clean-build.tsv" docs/release/reconciliation/expected/after-reconciliation.tsv
echo "   written to docs/release/reconciliation/expected/"

echo; echo "Rehearsal complete."
