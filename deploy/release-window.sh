#!/usr/bin/env bash
# deploy/release-window.sh - the workflow opens the maintenance window itself,
# AFTER the production approval, and closes it again if it fails early.
#
# WHY THIS EXISTS
# Until 2026-12, the operator stopped op-backend and took the dump BEFORE
# dispatching migrate.yml / release.yml, and only then could the approver click.
# Every minute spent waiting for the approval was downtime. Between 2026-12-13 and
# 2026-12-15, five attempts took OP down for 16 to 25 minutes each and the approval
# never arrived, so production gained nothing from any of them. Now the approval
# comes first, with OP still serving, and this script opens the window afterwards.
#
# COMMANDS
#   open [--backup <env-file>]
#                  1. Drain: wait (OP still up) until no ingestion run is in
#                     flight, read twice DRAIN_GAP_SECONDS apart. If that does not
#                     happen within DRAIN_TIMEOUT_SECONDS, exit 3 and touch nothing.
#                  2. Arm the server-side release guard (deploy/release-guard.sh).
#                     If it cannot be armed, exit 4 and do NOT stop op-backend.
#                  3. docker stop -t 60 op-backend (graceful; never -t 0, never kill).
#                  4. Refuse (exit 5) if a run was interrupted by the stop anyway.
#                  5. With --backup: pg_dump -Fc AFTER the stop, written as
#                     .partial and renamed only on success, then read back for its
#                     SHA-256. Writes BACKUP_PATH= and BACKUP_SHA256= to <env-file>.
#                     Keeps the KEEP_DUMPS newest pre-migrate-*.dump files.
#                  If op-backend is already stopped (an operator opened the window
#                  by hand), steps 1 and 3 are skipped and the window is recorded
#                  as NOT ours, so abort will not restart it.
#   commit <label> The point of no return: called just before db:migrate and just
#                  before the rollout. After it, abort leaves recovery to the guard.
#   abort          What the workflow's EXIT trap runs on failure. If this script
#                  stopped op-backend and no commit point was reached, start the
#                  SAME container again (it is still on the old image) and disarm
#                  the guard. Otherwise do nothing and say why: the guard restores
#                  PREV_IMAGE on its own timer.
#   close          Successful end: clears this script's state. Does not touch
#                  the guard (release.yml disarms it only after verification).
#   status         Print the recorded state.
#
# FAILURE MODES HANDLED: a run in flight (wait, then give up without stopping), a
# run interrupted by the stop (restart, do not migrate), the guard not installed or
# failing to arm (never stop), a failed or empty dump (restart), any failure before
# a commit point (restart on the old image), docker start failing (guard stays
# armed and restores). NOT HANDLED: a failure after a commit point (guard restores
# PREV_IMAGE; see docs/gov-phase2/PRE-MIGRATION-FREEZE.md section 3), and the
# docker daemon being down.
set -euo pipefail

STATE_DIR="${RW_STATE_DIR:-/var/lib/op-release}"
CONTAINER="${RW_CONTAINER:-op-backend}"
PG_CONTAINER="${RW_PG_CONTAINER:-op-postgres}"
GUARD="${RW_GUARD:-/usr/local/sbin/op-release-guard}"
GUARD_MINUTES="${RW_GUARD_MINUTES:-150}"
BACKUP_DIR="${RW_BACKUP_DIR:-/opt/opportunity-pulse/release-backups}"
KEEP_DUMPS="${RW_KEEP_DUMPS:-3}"
DRAIN_TIMEOUT_SECONDS="${RW_DRAIN_TIMEOUT_SECONDS:-1200}"
DRAIN_GAP_SECONDS="${RW_DRAIN_GAP_SECONDS:-60}"
DRAIN_POLL_SECONDS="${RW_DRAIN_POLL_SECONDS:-30}"

log() { printf '%s release-window %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

is_running() { docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; }

# Credentials come from the postgres container, which stays up for the window.
in_flight() {
  docker exec "$PG_CONTAINER" sh -c \
    'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t -A -c "select count(*) from ingestion_logs where status = '"'"'running'"'"';"'
}

drain() {
  local waited=0 first second
  while :; do
    first="$(in_flight)"
    if [ "$first" = "0" ]; then
      sleep "$DRAIN_GAP_SECONDS"
      second="$(in_flight)"
      if [ "$second" = "0" ]; then
        log "drained: no ingestion run in flight, read twice ${DRAIN_GAP_SECONDS}s apart"
        return 0
      fi
      first="$second"
      waited=$(( waited + DRAIN_GAP_SECONDS ))
    fi
    if [ "$waited" -ge "$DRAIN_TIMEOUT_SECONDS" ]; then
      log "NOT DRAINED: ${first} ingestion run(s) still in flight after ${DRAIN_TIMEOUT_SECONDS}s. ${CONTAINER} left running; nothing changed. Dispatch again later."
      return 1
    fi
    log "waiting: ${first} ingestion run(s) in flight (waited ${waited}s of ${DRAIN_TIMEOUT_SECONDS}s)"
    sleep "$DRAIN_POLL_SECONDS"
    waited=$(( waited + DRAIN_POLL_SECONDS ))
  done
}

take_backup() {
  local out="$1" ts dump sha
  mkdir -p "$BACKUP_DIR"
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dump="${BACKUP_DIR}/pre-migrate-${ts}.dump"
  log "backup: pg_dump -Fc to ${dump} (taken after the stop)"
  # shellcheck disable=SC2016  # expanded inside the postgres container, not here
  if ! docker exec "$PG_CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "${dump}.partial"; then
    rm -f "${dump}.partial"
    log "BACKUP FAILED: pg_dump exited non-zero"
    return 1
  fi
  if [ ! -s "${dump}.partial" ] || [ "$(head -c 5 "${dump}.partial")" != "PGDMP" ]; then
    rm -f "${dump}.partial"
    log "BACKUP FAILED: the dump is empty or not a custom-format archive"
    return 1
  fi
  chmod 600 "${dump}.partial"
  mv "${dump}.partial" "$dump"
  sha="$(sha256sum "$dump" | cut -d' ' -f1)"
  printf 'BACKUP_PATH=%s\nBACKUP_SHA256=%s\n' "$dump" "$sha" > "$out"
  log "backup: $(stat -c %s "$dump") bytes, sha256 ${sha}"
  # Retention only after a good dump, newest first by name (the name is a UTC time).
  local old
  old="$(find "$BACKUP_DIR" -maxdepth 1 -name 'pre-migrate-*.dump' -printf '%f\n' | sort -r | tail -n +"$(( KEEP_DUMPS + 1 ))")"
  if [ -n "$old" ]; then
    while IFS= read -r f; do rm -f "${BACKUP_DIR:?}/${f}"; log "retention: removed ${f}"; done <<< "$old"
  fi
}

cmd_open() {
  local backup_out=""
  if [ "${1:-}" = "--backup" ]; then
    backup_out="${2:?open --backup needs an output file}"
  fi
  mkdir -p "$STATE_DIR"
  rm -f "${STATE_DIR}/window.ours" "${STATE_DIR}/window.commit"
  [ -x "$GUARD" ] || { log "REFUSED: ${GUARD} is not installed. Nothing was stopped (no server-side safety restart)."; exit 4; }

  if is_running; then
    drain || exit 3
    "$GUARD" arm "$GUARD_MINUTES" || { log "REFUSED: the release guard did not arm. ${CONTAINER} left running."; exit 4; }
    date -u +%s > "${STATE_DIR}/window.ours"
    log "stopping ${CONTAINER} gracefully (stop -t 60)"
    docker stop -t 60 "$CONTAINER" >/dev/null
  else
    log "${CONTAINER} is already stopped: an operator opened this window, so abort will not restart it"
    "$GUARD" arm "$GUARD_MINUTES" || log "WARNING: the release guard did not arm"
  fi
  is_running && { log "FREEZE FAILED: ${CONTAINER} is still running after the stop"; exit 5; }

  local interrupted
  interrupted="$(in_flight)"
  if [ "$interrupted" != "0" ]; then
    log "ABORT: ${interrupted} ingestion run(s) started between the drain and the stop and were interrupted. Do NOT migrate."
    exit 5
  fi
  log "window open: ${CONTAINER} stopped, nothing in flight"

  if [ -n "$backup_out" ]; then
    take_backup "$backup_out" || exit 6
  fi
}

cmd_commit() {
  local label="${1:?commit needs a label}"
  mkdir -p "$STATE_DIR"
  printf '%s %s\n' "$(date -u +%s)" "$label" > "${STATE_DIR}/window.commit"
  log "point of no return: ${label}"
}

cmd_abort() {
  if [ ! -f "${STATE_DIR}/window.ours" ]; then
    log "abort: this run did not stop ${CONTAINER}; nothing to restart"
    return 0
  fi
  if [ -f "${STATE_DIR}/window.commit" ]; then
    log "abort: past the point of no return ($(cut -d' ' -f2- "${STATE_DIR}/window.commit")). NOT restarting the old code here; the release guard restores PREV_IMAGE on its timer ($("$GUARD" status 2>/dev/null || echo 'guard status unavailable'))."
    return 0
  fi
  if is_running; then
    log "abort: ${CONTAINER} is already running"
  elif docker start "$CONTAINER" >/dev/null; then
    log "abort: ${CONTAINER} restarted on the old image; production is unchanged"
  else
    log "abort: docker start ${CONTAINER} FAILED. The release guard stays armed and restores it on its timer."
    return 1
  fi
  "$GUARD" disarm || log "WARNING: could not disarm the guard; it will find the container running"
  rm -f "${STATE_DIR}/window.ours"
}

cmd_close() {
  rm -f "${STATE_DIR}/window.ours" "${STATE_DIR}/window.commit"
  log "window state cleared"
}

cmd_status() {
  if [ -f "${STATE_DIR}/window.ours" ]; then echo "opened by a workflow at $(cat "${STATE_DIR}/window.ours")"; else echo "no workflow-opened window"; fi
  if [ -f "${STATE_DIR}/window.commit" ]; then echo "point of no return: $(cat "${STATE_DIR}/window.commit")"; fi
}

case "${1:-}" in
  open) shift; cmd_open "$@" ;;
  commit) shift; cmd_commit "$@" ;;
  abort) cmd_abort ;;
  close) cmd_close ;;
  status) cmd_status ;;
  *) echo "usage: $0 {open [--backup <env-file>]|commit <label>|abort|close|status}" >&2; exit 64 ;;
esac
