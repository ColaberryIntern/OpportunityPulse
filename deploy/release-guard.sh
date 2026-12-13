#!/usr/bin/env bash
# deploy/release-guard.sh - op-backend is never left stopped by an abandoned release.
#
# WHY THIS EXISTS
# A release stops op-backend (write freeze), then waits for a human to approve
# migrate.yml and release.yml. On 2026-12-12 the only safety restart was a watcher
# in the operator's laptop session. The session ended, the watcher died with it,
# OP stayed down ~25 hours, and the nightly prune deleted the stopped container.
# This guard runs ON THE SERVER, so it cannot die with a session.
#
# COMMANDS
#   arm [minutes]  Record PREV_IMAGE (op-backend's image ID right now) and start a
#                  detached timer (default 150 min, allowed 30..240). Arming while
#                  already armed changes nothing: one timer only.
#   heartbeat      migrate.yml / release.yml call this every minute while running.
#   disarm         release.yml calls this after a verified rollout. Cancels the timer.
#   fire           What the timer runs. Also safe to run by hand.
#   status         Print the recorded state.
#
# FIRE SEMANTICS (the only cases)
#   - not armed (disarmed)            -> no action.
#   - heartbeat younger than 5 min    -> a workflow is provably running; re-check
#                                        every 5 min, at most 36 times (180 min TTL),
#                                        then restore anyway.
#   - otherwise restore op-backend on PREV_IMAGE, by image ID, never by tag:
#       container exists on PREV_IMAGE   -> docker start
#       container exists on another image (e.g. the candidate after a failed
#       rollout)                         -> remove it, recreate on PREV_IMAGE
#       container missing                -> recreate on PREV_IMAGE
#     "Recreate on PREV_IMAGE" re-points the compose tag at the recorded ID and runs
#     compose up --no-build, so the container gets the full compose config. The
#     result is checked: the new container's image ID must equal PREV_IMAGE.
#
# FAILURE MODES HANDLED: session death, failed rollout, pruned container, stale
# heartbeat, double arm, out-of-range timer. NOT HANDLED: docker daemon down, disk
# full, PREV_IMAGE itself deleted (logged as RESTORE FAILED; manual recovery per
# docs/gov-phase2/PRE-MIGRATION-FREEZE.md section 3).
set -euo pipefail

STATE_DIR="${OP_GUARD_STATE_DIR:-/var/lib/op-release}"
APP_DIR="${OP_GUARD_APP_DIR:-/opt/opportunity-pulse}"
CONTAINER="${OP_GUARD_CONTAINER:-op-backend}"
COMPOSE_TAG="${OP_GUARD_COMPOSE_TAG:-opportunity-pulse-backend}"
RECHECK_SECONDS="${OP_GUARD_RECHECK_SECONDS:-300}"
HEARTBEAT_FRESH_SECONDS="${OP_GUARD_HEARTBEAT_FRESH_SECONDS:-300}"
MAX_DEFERRALS="${OP_GUARD_MAX_DEFERRALS:-36}"
SECONDS_PER_MINUTE="${OP_GUARD_SECONDS_PER_MINUTE:-60}"
USE_SYSTEMD="${OP_GUARD_USE_SYSTEMD:-auto}"
UNIT="op-release-guard"
SELF="$(readlink -f "$0" 2>/dev/null || echo "$0")"

log() { printf '%s release-guard %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${STATE_DIR}/guard.log" >&2; }

is_armed() { [ -f "${STATE_DIR}/armed" ]; }

timer_running() {
  if [ -f "${STATE_DIR}/timer.systemd" ]; then
    systemctl is-active --quiet "${UNIT}.timer" 2>/dev/null
    return
  fi
  [ -f "${STATE_DIR}/timer.pid" ] && kill -0 "$(cat "${STATE_DIR}/timer.pid")" 2>/dev/null
}

start_timer() {
  local minutes="$1"
  local seconds=$(( minutes * SECONDS_PER_MINUTE ))
  if [ "$USE_SYSTEMD" != "0" ] && command -v systemd-run >/dev/null 2>&1; then
    systemd-run --quiet --unit="${UNIT}" --on-active="${seconds}s" --timer-property=AccuracySec=1s \
      /bin/bash "$SELF" fire
    : > "${STATE_DIR}/timer.systemd"
  else
    # The timer writes its OWN pid: $! would be setsid's, and setsid may fork and exit.
    rm -f "${STATE_DIR}/timer.pid"
    local detach=()
    command -v setsid >/dev/null 2>&1 && detach=(setsid)
    ${detach[@]+"${detach[@]}"} nohup bash -c 'echo $$ > "$3"; sleep "$1"; exec bash "$2" fire' _ "$seconds" "$SELF" "${STATE_DIR}/timer.pid" \
      >> "${STATE_DIR}/guard.log" 2>&1 < /dev/null &
    local _i
    for _i in $(seq 1 50); do [ -s "${STATE_DIR}/timer.pid" ] && break; sleep 0.1; done
    [ -s "${STATE_DIR}/timer.pid" ] || { echo "arm: timer did not start" >&2; exit 5; }
  fi
}

stop_timer() {
  if [ -f "${STATE_DIR}/timer.systemd" ]; then
    systemctl stop "${UNIT}.timer" "${UNIT}.service" 2>/dev/null || true
    rm -f "${STATE_DIR}/timer.systemd"
  fi
  if [ -f "${STATE_DIR}/timer.pid" ]; then
    kill "$(cat "${STATE_DIR}/timer.pid")" 2>/dev/null || true
    rm -f "${STATE_DIR}/timer.pid"
  fi
}

cmd_arm() {
  local minutes="${1:-150}"
  if ! [[ "$minutes" =~ ^[0-9]+$ ]] || [ "$minutes" -lt 30 ] || [ "$minutes" -gt 240 ]; then
    echo "arm: minutes must be a whole number from 30 to 240 (got '${minutes}')" >&2
    exit 2
  fi
  mkdir -p "$STATE_DIR"
  if is_armed && timer_running; then
    log "arm: already armed (PREV_IMAGE=$(cat "${STATE_DIR}/prev_image")); one timer only, nothing changed"
    return 0
  fi
  local prev
  prev="$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
  if [ -z "$prev" ]; then
    echo "arm: ${CONTAINER} does not exist, so there is no image to protect. Not armed." >&2
    exit 3
  fi
  printf '%s\n' "$prev" > "${STATE_DIR}/prev_image"
  date -u +%s > "${STATE_DIR}/armed"
  rm -f "${STATE_DIR}/heartbeat"
  start_timer "$minutes"
  log "armed: PREV_IMAGE=${prev}, fires in ${minutes} min unless disarmed or a workflow heartbeat is fresh"
}

cmd_heartbeat() {
  mkdir -p "$STATE_DIR"
  date -u +%s > "${STATE_DIR}/heartbeat"
}

cmd_disarm() {
  mkdir -p "$STATE_DIR"
  stop_timer
  rm -f "${STATE_DIR}/armed" "${STATE_DIR}/heartbeat"
  log "disarmed"
}

heartbeat_fresh() {
  [ -f "${STATE_DIR}/heartbeat" ] || return 1
  local now beat
  now="$(date -u +%s)"
  beat="$(cat "${STATE_DIR}/heartbeat")"
  [ $(( now - beat )) -lt "$HEARTBEAT_FRESH_SECONDS" ]
}

recreate_on_prev() {
  local prev="$1"
  docker tag "$prev" "${COMPOSE_TAG}:latest"
  ( cd "$APP_DIR"
    local env_flag=()
    [ -f .env.prod ] && env_flag=(--env-file .env.prod)
    docker compose ${env_flag[@]+"${env_flag[@]}"} -f docker-compose.prod.yml -p opportunity-pulse \
      up -d --no-build --no-deps --force-recreate backend )
}

cmd_fire() {
  mkdir -p "$STATE_DIR"
  if ! is_armed; then
    log "fire: not armed (disarmed after a verified release); no action"
    return 0
  fi
  local n=0
  while heartbeat_fresh; do
    if [ "$n" -ge "$MAX_DEFERRALS" ]; then
      log "fire: heartbeat still fresh after ${MAX_DEFERRALS} re-checks; lock TTL reached, restoring anyway"
      break
    fi
    n=$(( n + 1 ))
    log "fire: workflow heartbeat is fresh; re-check ${n}/${MAX_DEFERRALS} in ${RECHECK_SECONDS}s"
    sleep "$RECHECK_SECONDS"
    is_armed || { log "fire: disarmed while waiting; no action"; return 0; }
  done

  local prev current
  prev="$(cat "${STATE_DIR}/prev_image")"
  current="$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
  if [ -n "$current" ] && [ "$current" = "$prev" ]; then
    log "fire: ${CONTAINER} exists on PREV_IMAGE; starting it"
    docker start "$CONTAINER" >/dev/null
  elif [ -n "$current" ]; then
    log "fire: ${CONTAINER} is on ${current}, not PREV_IMAGE ${prev} (failed rollout); removing and recreating on PREV_IMAGE"
    docker rm -f "$CONTAINER" >/dev/null
    recreate_on_prev "$prev"
  else
    log "fire: ${CONTAINER} is missing; recreating on PREV_IMAGE ${prev}"
    recreate_on_prev "$prev"
  fi

  local after
  after="$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
  if [ "$after" != "$prev" ]; then
    log "RESTORE FAILED: ${CONTAINER} image is '${after}', expected ${prev}. Manual recovery: PRE-MIGRATION-FREEZE.md section 3"
    exit 4
  fi
  rm -f "${STATE_DIR}/armed" "${STATE_DIR}/heartbeat" "${STATE_DIR}/timer.systemd"
  log "restored: ${CONTAINER} running on PREV_IMAGE ${prev}; guard cleared"
}

cmd_status() {
  if is_armed; then
    echo "armed since $(cat "${STATE_DIR}/armed"); PREV_IMAGE=$(cat "${STATE_DIR}/prev_image"); timer running: $(timer_running && echo yes || echo no)"
  else
    echo "not armed"
  fi
}

case "${1:-}" in
  arm) shift; cmd_arm "$@" ;;
  heartbeat) cmd_heartbeat ;;
  disarm) cmd_disarm ;;
  fire) cmd_fire ;;
  status) cmd_status ;;
  *) echo "usage: $0 {arm [minutes]|heartbeat|disarm|fire|status}" >&2; exit 64 ;;
esac
