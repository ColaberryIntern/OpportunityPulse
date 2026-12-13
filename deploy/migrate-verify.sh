#!/usr/bin/env bash
# deploy/migrate-verify.sh - general proofs for migrate.yml.
#
# WHY THIS EXISTS
# Until 2026-12, migrate.yml was hard-wired to one migration (20260929000001): it
# grepped the image for that file and then asserted the five gov_* tables were
# EMPTY and nothing was verified. Production now has thousands of gov rows, so any
# later migration would have been applied and then failed its own proof with the
# backend stopped. These checks work for any additive migration, driven by the
# operator's declared list (input `expected_migrations`).
#
# COMMANDS (MV_PSQL must run psql with -t -A against the target database)
#   validate-list <csv>          list is non-empty, each name like 20261213000001-x.js
#   check-image <csv>            stdin = `ls -1 src/migrations` from the BUILT image;
#                                fails naming any declared migration it lacks
#   snapshot <file>              record counts, deadline checksum, applied migrations
#   prove <before-file> <csv>    after migrating: the newly applied set equals the
#                                declared set exactly; existing data unchanged
#
# Exit 0 = proven. Any other exit = do NOT release; the message names the failure.
set -euo pipefail

q() { ${MV_PSQL:?MV_PSQL must be set} -c "$1"; }

DEADLINE_SUM_SQL="select coalesce(md5(string_agg(id::text || coalesce(close_date::text,'-'), ',' order by id)),'empty') from bonfire_opportunities;"

split_list() { printf '%s\n' "$1" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | sort -u; }

cmd_validate_list() {
  local list="${1:-}" bad
  [ -n "$(split_list "$list")" ] || { echo "expected_migrations is empty: declare the migration file names this release applies" >&2; return 1; }
  bad="$(split_list "$list" | grep -vE '^[0-9]{14}-[a-z0-9-]+\.js$' || true)"
  [ -z "$bad" ] || { echo "not a migration file name: ${bad}" >&2; return 1; }
  echo "  declared migrations: $(split_list "$list" | tr '\n' ' ')"
}

cmd_check_image() {
  local list="$1" have missing
  have="$(cat)"
  missing=""
  while IFS= read -r m; do
    grep -qx "$m" <<< "$have" || missing="${missing} ${m}"
  done < <(split_list "$list")
  [ -z "$missing" ] || { echo "built image does not contain declared migration(s):${missing}" >&2; return 1; }
  echo "  built image contains every declared migration"
}

cmd_snapshot() {
  local out="$1"
  {
    echo "ingestion_logs=$(q 'select count(*) from ingestion_logs;')"
    echo "bonfire_rows=$(q 'select count(*) from bonfire_opportunities;')"
    echo "deadline_sum=$(q "$DEADLINE_SUM_SQL")"
    echo "running_runs=$(q "select count(*) from ingestion_logs where status = 'running';")"
  } > "$out"
  q 'select name from "SequelizeMeta" order by name;' > "${out}.meta"
  sed 's/^/  before: /' "$out"
  echo "  before: $(wc -l < "${out}.meta" | tr -d ' ') applied migrations"
}

val() { grep "^$2=" "$1" | head -1 | cut -d= -f2-; }

cmd_prove() {
  local before="$1" list="$2" fail=0 now_meta added declared
  [ -f "$before" ] && [ -f "${before}.meta" ] || { echo "no before-snapshot at ${before}" >&2; return 1; }

  now_meta="$(q 'select name from "SequelizeMeta" order by name;')"
  added="$(comm -13 <(sort "${before}.meta") <(printf '%s\n' "$now_meta" | sort) | grep -v '^$' || true)"
  declared="$(split_list "$list")"
  if [ "$added" != "$declared" ]; then
    echo "APPLIED SET MISMATCH" >&2
    echo "  declared: $(printf '%s' "$declared" | tr '\n' ' ')" >&2
    echo "  applied:  $(printf '%s' "$added" | tr '\n' ' ')" >&2
    fail=1
  else
    echo "  applied exactly the declared migrations: $(printf '%s' "$added" | tr '\n' ' ')"
  fi

  local label sql want got
  for pair in "ingestion_logs|select count(*) from ingestion_logs;" \
              "bonfire_rows|select count(*) from bonfire_opportunities;" \
              "deadline_sum|${DEADLINE_SUM_SQL}"; do
    label="${pair%%|*}"; sql="${pair#*|}"
    want="$(val "$before" "$label")"; got="$(q "$sql")"
    if [ "$want" = "$got" ]; then
      echo "  unchanged ${label}: ${got}"
    else
      echo "CHANGED ${label}: ${want} -> ${got} (migrations must be additive; nothing may write during the freeze)" >&2
      fail=1
    fi
  done
  [ "$fail" = "0" ] || return 1
  echo "  migration PROVEN"
}

case "${1:-}" in
  validate-list) cmd_validate_list "${2:-}" ;;
  check-image) cmd_check_image "${2:?csv required}" ;;
  snapshot) cmd_snapshot "${2:?file required}" ;;
  prove) cmd_prove "${2:?before-file required}" "${3:?csv required}" ;;
  *) echo "usage: $0 {validate-list <csv>|check-image <csv>|snapshot <file>|prove <before-file> <csv>}" >&2; exit 64 ;;
esac
