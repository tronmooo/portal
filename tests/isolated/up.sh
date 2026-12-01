#!/usr/bin/env bash
# Bring up the isolated test stack and print how to point the app and the
# tests at it:
#   tests/isolated/up.sh           # database, auth, REST, gateway, schema, test accounts
#   tests/isolated/down.sh         # remove it (and its data)
# The database is EMPTY apart from the two test accounts: no production row is
# copied, only the structure in schema.sql.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .run/env ] || node keys.mjs
set -a; . .run/env; set +a
# The stack's host ports (54321-54326) sit inside Linux's ephemeral range, so an
# outgoing connection made just before (npm, the image pulls) can still hold one
# and the container fails with "address already in use". Retry a few times.
compose_up() {
  for i in 1 2 3 4 5; do
    docker compose up -d "$@" && return 0
    echo "docker compose up $* failed (attempt $i); retrying"; sleep $((i * 3))
  done
  docker compose up -d "$@"
}
compose_up db
until [ "$(docker inspect -f '{{.State.Health.Status}}' isolated-db-1 2>/dev/null)" = "healthy" ]; do sleep 2; done
# the image creates these roles; this run's password lets auth and REST sign in
until docker exec isolated-db-1 psql -U supabase_admin -d postgres -q -v ON_ERROR_STOP=1 \
  -c "alter user authenticator with password '$ISOLATED_DB_PASSWORD'; alter user supabase_auth_admin with password '$ISOLATED_DB_PASSWORD'; alter user supabase_storage_admin with password '$ISOLATED_DB_PASSWORD'; alter user supabase_admin with password '$ISOLATED_DB_PASSWORD';" >/dev/null 2>&1; do sleep 2; done
compose_up mail auth rest
for _ in $(seq 1 60); do curl -s -o /dev/null --noproxy '*' -f http://127.0.0.1:54323/health && break; sleep 2; done
if [ "$(docker exec isolated-db-1 psql -U supabase_admin -d postgres -Atc "select count(*) from pg_tables where schemaname='public'")" = "0" ]; then
  echo "applying schema.sql"; ./apply-schema.sh
fi
docker restart isolated-rest-1 >/dev/null   # pick up the schema
compose_up storage
for _ in $(seq 1 60); do curl -s -o /dev/null --noproxy '*' -f http://127.0.0.1:54326/status && break; sleep 2; done
# the two buckets the app uses (private, as in production)
for b in documents profile-photos; do
  curl -s --noproxy '*' -o /dev/null -X POST http://127.0.0.1:54326/bucket \
    -H "apikey: $ISOLATED_SERVICE_KEY" -H "Authorization: Bearer $ISOLATED_SERVICE_KEY" -H "Content-Type: application/json" \
    -d "{\"id\":\"$b\",\"name\":\"$b\",\"public\":false}"
done
# The migration pipeline's files (migrations/ from PIPELINE_CUTOFF_VERSION on,
# scripts/db/migration-safety.ts) on top of schema.sql, so the app is tested
# WITH every migration that is waiting to reach production. They are
# re-runnable by rule, so one already folded into schema.sql applies again
# harmlessly. A migration that fails here, adds an unallowed security finding
# or cannot be re-run stops the stack (and the run) here.
( cd ../.. && DATABASE_URL="postgres://supabase_admin:${ISOLATED_DB_PASSWORD}@127.0.0.1:54322/postgres" \
    MIGRATION_CREATED_BY=isolated-stack NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    npx tsx scripts/db/migrate.ts verify | grep -v '^  notice:' )
docker restart isolated-rest-1 >/dev/null   # pick up what they added
[ -f .run/gateway.pid ] && kill "$(cat .run/gateway.pid)" 2>/dev/null || true
nohup node gateway.mjs > .run/gateway.log 2>&1 &
echo $! > .run/gateway.pid
for _ in $(seq 1 20); do curl -s -o /dev/null --noproxy '*' -f http://127.0.0.1:54321/auth/v1/health && break; sleep 1; done
# The two test accounts, with the ids and sign-ins the fixtures already use
# (tests/smoke/fixture/account.ts; the second is only ever REFUSED things).
user() {
  curl -s --noproxy '*' -o /dev/null -X POST http://127.0.0.1:54321/auth/v1/admin/users \
    -H "apikey: $ISOLATED_SERVICE_KEY" -H "Authorization: Bearer $ISOLATED_SERVICE_KEY" -H "Content-Type: application/json" \
    -d "{\"id\":\"$1\",\"email\":\"$2\",\"password\":\"$3\",\"email_confirm\":true}"
}
user 229685c4-8dcb-4349-8448-57fc38e6e3d2 "${SMOKE_EMAIL:-portol-smoke@aol.com}" "${SMOKE_PASSWORD:-Smoke-Test-2026!}"
user 7d0c2f6e-3b1a-4c58-9e47-1f2a3b4c5d6e "${INTEGRITY_OTHER_EMAIL:-testfix2026@aol.com}" "${INTEGRITY_OTHER_PASSWORD:-Testtest1!}"
# Worker accounts, so several runs can go side by side (ISOLATED_WORKER=1..9).
for i in 1 2 3 4 5 6 7 8 9; do user "00000000-0000-4000-8000-00000000010$i" "worker$i@isolated.test" "${SMOKE_PASSWORD:-Smoke-Test-2026!}"; done
# Every one of them is a TEST account (account_environments, migrations/
# 20261201_test_data_environment.sql): a request a test run marks
# (X-Portol-Test-Run) may write only into a test account.
docker exec isolated-db-1 psql -U supabase_admin -d postgres -q -v ON_ERROR_STOP=1 -c \
  "insert into public.account_environments (user_id, environment)
     select id, 'test' from auth.users
      where id in ('229685c4-8dcb-4349-8448-57fc38e6e3d2', '7d0c2f6e-3b1a-4c58-9e47-1f2a3b4c5d6e')
         or email like 'worker_@isolated.test'
   on conflict (user_id) do update set environment = 'test';" >/dev/null \
  && echo "marked the test accounts" || { echo "could not mark the test accounts"; exit 1; }
# Reference data the screens list from (the "Add asset" / "Add Liability"
# type pickers): production holds it; a fresh database does not.
if [ "$(docker exec isolated-db-1 psql -U supabase_admin -d postgres -Atc "select count(*) from public.profile_type_definitions")" = "0" ]; then
  ( cd ../.. && VITE_SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY="$ISOLATED_SERVICE_KEY" \
      NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost npx tsx scripts/seed-type-registry.ts >/dev/null ) \
    && echo "seeded profile type definitions" || echo "could not seed profile type definitions"
fi
cat > .run/app.env <<ENV
VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_ANON_KEY=$ISOLATED_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$ISOLATED_SERVICE_KEY
SUPABASE_JWT_SECRET=$ISOLATED_JWT_SECRET
SMOKE_SB_URL=http://127.0.0.1:54321
SUPABASE_ANON_KEY=$ISOLATED_ANON_KEY
SMOKE_API_BASE=http://127.0.0.1:5199/api
SMOKE_UI_BASE=http://127.0.0.1:5199
WRITE_RATE_LIMIT_PER_MIN=100000
# One test account drives two browser tabs AND the run's own API calls: a
# scenario that writes a lot (asset ownership: ~940 reads in one minute,
# measured 2026-12-01) put the account over the 900-a-minute read limit, the
# next screen's reads came back 429, the tab's read breaker paused every read
# for 20 s, and a LATER scenario's Settings -> Export failed with no file.
# Like the write limit above, the per-account read limit is not what these
# runs measure (tests/read-rate-limit.test.ts does).
READ_RATE_LIMIT_PER_MIN=100000
INTEGRITY_NO_AI=1
INTEGRITY_ISOLATED=1
ISOLATED_SERVICE_KEY=$ISOLATED_SERVICE_KEY
ISOLATED_MAIL_API=http://127.0.0.1:54325
# Placeholder TEST-mode Stripe keys: they make the connected-bank section of
# Finance render (GET /api/finance/connections answers configured) so its
# screens can be driven over rows seeded in this throwaway database. Nothing on
# those screens calls Stripe; a call that did would be refused (not a real key).
STRIPE_SECRET_KEY=sk_test_isolated_placeholder
STRIPE_PUBLISHABLE_KEY=pk_test_isolated_placeholder
INTEGRITY_FINANCE_CONNECTED=1
ENV
echo "isolated stack is up. App + test environment: tests/isolated/.run/app.env"
