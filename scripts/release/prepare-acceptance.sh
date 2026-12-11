#!/usr/bin/env bash
# Builds the local database in production order: baseline, production-shaped
# data, then the six migrations and the post-deploy SQL.
# Then: npm run build with .env.local pointing at the local stack, `npx next start -H 0.0.0.0`,
# and `node scripts/release/acceptance.mjs`. Synthetic data only.
set -euo pipefail
cd "$(dirname "$0")/../.."
export SUPABASE_INTERNAL_IMAGE_REGISTRY=docker.io
P=(docker exec -i supabase_db_dtm-inc psql -U postgres -X -q -v ON_ERROR_STOP=1 -At)
HOLD=$(mktemp -d); PENDING="20261207090000 20261207090100 20261208090000 20261208090100 20261208090200 20261208090300 20261210090000 20261211093000 20261211110000 20261211130000"
for v in $PENDING; do mv supabase/migrations/${v}_*.sql "$HOLD/"; done
trap 'mv "$HOLD"/*.sql supabase/migrations/ 2>/dev/null || true' EXIT
npx -y supabase@3.5.0 db reset --local >/dev/null 2>&1
"${P[@]}" -o /dev/null < docs/release/rehearsal/seed-production-shape.sql
mv "$HOLD"/*.sql supabase/migrations/
npx -y supabase@3.5.0 db push --skip-vault >/dev/null
"${P[@]}" < supabase/post-deploy/20261208090400_withdraw_access_reception_actions.sql
KEK=$(openssl rand -base64 32)
"${P[@]}" -c "select public.create_app_secret(p_name => 'clinical-notes-kek', p_value => '$KEK', p_description => 'local acceptance only')" >/dev/null
"${P[@]}" -c "select count(*) || ' active patients, ' || (select count(*) from public.referrals) || ' referrals' from public.patients where status = 'active'"
