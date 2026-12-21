#!/usr/bin/env bash
# deploy/migrate-in-window.sh - verify the dump, restore-test it, migrate, prove.
#
# WHY THIS EXISTS
# This was the inline SSH script of migrate.yml. It moved here unchanged in
# substance on 2026-12-21 so that release.yml can run the same migration inside
# the SAME approved window as the rollout (input expected_migrations), instead of
# a second approval with OP stopped in between. migrate.yml calls it too.
#
# Run from the app directory on the server, with op-backend ALREADY stopped (by
# deploy/release-window.sh open). Inputs, all as environment variables:
#   REF                  full reviewed SHA (validated by the workflow)
#   EXPECTED_MIGRATIONS  comma list of migration file names (validated by the workflow)
#   BACKUP_PATH          dump taken after the stop
#   BACKUP_SHA256        its SHA-256
#   RW                   path to release-window.sh, for the point-of-no-return marker
#
# Exit 0 = migrated and proven; op-backend still stopped. Any other exit = do NOT
# roll out; nothing was migrated unless the message says the migration ran.
set -euo pipefail

: "${REF:?REF is required}"
: "${EXPECTED_MIGRATIONS:?EXPECTED_MIGRATIONS is required}"
: "${BACKUP_PATH:?BACKUP_PATH is required}"
: "${BACKUP_SHA256:?BACKUP_SHA256 is required}"
: "${RW:?RW is required}"
[[ "$REF" =~ ^[0-9a-f]{40}$ ]] || { echo "REF must be a full SHA" >&2; exit 1; }
[[ "$BACKUP_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "BACKUP_SHA256 must be 64 hex" >&2; exit 1; }

: > /tmp/release_evidence.txt

DBU="$(docker exec op-postgres printenv POSTGRES_USER)"
DBN="$(docker exec op-postgres printenv POSTGRES_DB)"
psql_t() { docker exec op-postgres psql -U "$DBU" -d "$DBN" -t -A "$@"; }

ENV_FLAG=()
if [ -f .env.prod ]; then ENV_FLAG=(--env-file .env.prod); fi
dc() { docker compose ${ENV_FLAG[@]+"${ENV_FLAG[@]}"} -f docker-compose.prod.yml "$@"; }

# ---- Migration proofs come from the REVIEWED ref, not the old tree that is still
# checked out here: deploy/migrate-verify.sh (tested in
# backend/tests/integration/govPhase2MigrateVerify.integration.test.js).
git fetch origin --prune
MV=/tmp/op-migrate-verify.sh
git show "${REF}:deploy/migrate-verify.sh" > "$MV"
export MV_PSQL="docker exec op-postgres psql -U $DBU -d $DBN -t -A"
bash "$MV" validate-list "$EXPECTED_MIGRATIONS"
echo "- expected migrations: ${EXPECTED_MIGRATIONS}" >> /tmp/release_evidence.txt

# ---- ROLLBACK ANCHOR: the immutable image ID the current container was created
# from, captured BEFORE any build. Recovery uses this ID, not a tag.
PREV_IMAGE="$(docker inspect -f '{{.Image}}' op-backend 2>/dev/null || echo none)"
echo "rollback anchor: previous backend image = ${PREV_IMAGE}"
echo "- rollback image: ${PREV_IMAGE}" >> /tmp/release_evidence.txt

# ---- WRITE FREEZE, enforced by absence of a writer (see
# docs/gov-phase2/PRE-MIGRATION-FREEZE.md for why not a flag).
echo "--- write freeze: no application container may be running ---"
if docker ps --format '{{.Names}}' | grep -qx 'op-backend'; then
  echo "FREEZE FAILED: op-backend is still running." >&2
  exit 1
fi
echo "  op-backend: not running"
STRAY=$(docker ps --format '{{.Names}}' | grep -E 'backend[-_]run[-_]' || true)
if [ -n "$STRAY" ]; then
  echo "FREEZE FAILED: stray backend run container(s): ${STRAY}" >&2
  exit 1
fi
echo "  no stray one-shot backend containers"
echo "  still running (expected non-writers only):"
docker ps --format '    {{.Names}} ({{.Image}})'

# ---- INTEGRITY TRIPWIRE (not prevention): selected state recorded now, compared
# after the migration by `prove`.
bash "$MV" snapshot /tmp/op-migrate-before.txt

# ---- DRAIN VERIFICATION: with the writer stopped, a row still 'running' means a
# run was INTERRUPTED. Abort, do not bake partial state into the baseline.
RUNNING=$(psql_t -c "select count(*) from ingestion_logs where status = 'running';")
if [ "$RUNNING" != "0" ]; then
  echo "ABORT: ${RUNNING} ingestion run(s) still marked running while op-backend is stopped." >&2
  exit 1
fi
echo "  drain verified: no interrupted ingestion runs"

# ---- RESTORE VERIFICATION, machine-verified: restore the dump into an isolated
# scratch database and compare it with the live one. Dropped on every exit path.
echo "--- restore verification ---"
test -f "$BACKUP_PATH" || { echo "backup artifact not found: ${BACKUP_PATH}" >&2; exit 1; }
ACTUAL_SHA="$(sha256sum "$BACKUP_PATH" | cut -d' ' -f1)"
echo "  dump sha256: ${ACTUAL_SHA}"
if [ "$ACTUAL_SHA" != "$BACKUP_SHA256" ]; then
  echo "DUMP SHA-256 MISMATCH (expected ${BACKUP_SHA256}, actual ${ACTUAL_SHA})" >&2
  exit 1
fi
echo "  sha256 matches"
{
  echo "- dump: ${BACKUP_PATH}"
  echo "- dump sha256: ${ACTUAL_SHA}"
} >> /tmp/release_evidence.txt

SCRATCH="restore_check_$(date -u +%Y%m%d%H%M%S)"
cleanup_scratch() {
  docker exec op-postgres psql -U "$DBU" -d postgres \
    -c "DROP DATABASE IF EXISTS ${SCRATCH};" >/dev/null 2>&1 || true
}
trap cleanup_scratch EXIT
docker exec op-postgres psql -U "$DBU" -d postgres -c "CREATE DATABASE ${SCRATCH};"
if head -c 5 "$BACKUP_PATH" | grep -q 'PGDMP'; then
  docker exec -i op-postgres pg_restore -U "$DBU" -d "${SCRATCH}" --no-owner --no-privileges < "$BACKUP_PATH"
else
  docker exec -i op-postgres psql -U "$DBU" -d "${SCRATCH}" -v ON_ERROR_STOP=1 < "$BACKUP_PATH" > /dev/null
fi
scratch_t() { docker exec op-postgres psql -U "$DBU" -d "${SCRATCH}" -t -A "$@"; }

RESTORE_FAIL=0
compare_restore() {
  local label="$1" sql="$2" live rest
  live="$(psql_t -c "$sql")"; rest="$(scratch_t -c "$sql")"
  if [ "$live" = "$rest" ]; then
    echo "  OK    ${label}: ${live}"
  else
    echo "  FAIL  ${label}: live=${live} restored=${rest}" >&2
    RESTORE_FAIL=1
  fi
}
compare_restore "bonfire_opportunities" "select count(*) from bonfire_opportunities;"
compare_restore "close_date non-null"   "select count(close_date) from bonfire_opportunities;"
compare_restore "ingestion_logs"        "select count(*) from ingestion_logs;"
compare_restore "SequelizeMeta"         'select count(*) from "SequelizeMeta";'
compare_restore "deadline checksum"     "select coalesce(md5(string_agg(id::text || coalesce(close_date::text,'-'), ',' order by id)),'empty') from bonfire_opportunities;"
[ "$RESTORE_FAIL" = "0" ] \
  || { echo "RESTORE MISMATCH: dump does not match the live database. Do NOT migrate." >&2; exit 1; }
REST_TABLES=$(scratch_t -c "select count(*) from information_schema.tables where table_schema='public';")
[ "$REST_TABLES" -gt 10 ] \
  || { echo "restored database has only ${REST_TABLES} tables: not a full dump" >&2; exit 1; }
echo "  restored schema has ${REST_TABLES} tables; restore VERIFIED"
cleanup_scratch
trap - EXIT
echo "  scratch database dropped"

# ---- Check out the reviewed commit and BUILD the image that holds the migration.
git checkout --detach "$REF"
test "$(git rev-parse HEAD)" = "$(git rev-parse "${REF}^{commit}")" \
  || { echo "checkout did not land on ${REF}" >&2; exit 1; }
dc build backend

# ---- ONE-SHOT ASSERTION (behavioural, against the built image): the one-shot
# command must replace the server startup, or the scheduler would boot inside it.
PROBE_OUT="$(dc run --rm --no-deps -T backend node --version 2>&1 || true)"
echo "$PROBE_OUT" | grep -qE '^v[0-9]+\.' || {
  echo "FREEZE FAILED: a one-shot command did not execute. Do NOT migrate." >&2
  echo "$PROBE_OUT" | tail -20 >&2
  exit 1
}
if echo "$PROBE_OUT" | grep -qiE 'listening on|server started|scheduler|Xvfb'; then
  echo "FREEZE FAILED: a one-shot run started the server, scheduler or X display." >&2
  echo "$PROBE_OUT" | tail -20 >&2
  exit 1
fi
echo "  one-shot assertion: command ran, no server/scheduler/X startup"

dc run --rm --no-deps -T backend ls -1 src/migrations | bash "$MV" check-image "$EXPECTED_MIGRATIONS"

echo "--- pending BEFORE ---"
dc run --rm --no-deps -T backend npx sequelize-cli db:migrate:status | tail -20

# ---- POINT OF NO RETURN: from here a failure is NOT answered by restarting the
# old code from the workflow; the release guard restores PREV_IMAGE on its timer.
bash "$RW" commit migrating
dc run --rm --no-deps -T backend npx sequelize-cli db:migrate

echo "--- pending AFTER ---"
dc run --rm --no-deps -T backend npx sequelize-cli db:migrate:status | tail -20

# ---- PROOF, not "exited 0": newly applied set equals the declared set exactly;
# existing rows, deadline values and ingestion_logs unchanged.
bash "$MV" prove /tmp/op-migrate-before.txt "$EXPECTED_MIGRATIONS"

cat /tmp/release_evidence.txt
if docker ps --format '{{.Names}}' | grep -qx 'op-backend'; then
  echo "ABORT: op-backend is running at the end of migration." >&2
  exit 1
fi
echo "Migrated from $(git rev-parse HEAD) at $(date -u). op-backend still stopped."
