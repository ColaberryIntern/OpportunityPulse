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
# heartbeat, double arm, out-of-range timer, timer that fails to start (arm refuses
# and says do not stop op-backend). Arm pins PREV_IMAGE with a guard-prev tag.
# Every restore failure (PREV_IMAGE gone or its state file missing, start/rm/tag/compose failing, wrong image
# after) is logged to guard.log as RESTORE FAILED and exits 4; if PREV_IMAGE is gone
# the existing container is left untouched. NOT HANDLED: docker daemon down, and a
# host reboot while armed (transient timers do not survive it: run `status`, which
# then reports timer running: no, and restore by hand per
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
    # A failed transient unit stays loaded and would block the next systemd-run.
    systemctl reset-failed "${UNIT}.timer" "${UNIT}.service" >/dev/null 2>&1 || true
    systemd-run --quiet --unit="${UNIT}" --on-active="${seconds}s" --timer-property=AccuracySec=1s \
      /bin/bash "$SELF" fire || return 1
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
    [ -s "${STATE_DIR}/timer.pid" ] || return 1
  fi
}

stop_timer() {
  if [ -f "${STATE_DIR}/timer.systemd" ]; then
    systemctl stop "${UNIT}.timer" "${UNIT}.service" 2>/dev/null || true
    systemctl reset-failed "${UNIT}.timer" "${UNIT}.service" >/dev/null 2>&1 || true
    rm -f "${STATE_DIR}/timer.systemd"
  fi
  if [ -f "${STATE_DIR}/timer.pid" ]; then
    kill "$(cat "${STATE_DIR}/timer.pid")" 2>/dev/null || true
    rm -f "${STATE_DIR}/timer.pid"
  fi
}

container_image() { docker inspect --type container -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true; }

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
  prev="$(container_image)"
  if [ -z "$prev" ]; then
    echo "arm: ${CONTAINER} does not exist, so there is no image to protect. Not armed." >&2
    exit 3
  fi
  # Pin the image with its own tag so it is never "dangling" while the guard
  # needs it. Recovery still goes by the recorded ID, never by this tag.
  docker tag "$prev" "${COMPOSE_TAG}:guard-prev" || { echo "arm: could not pin PREV_IMAGE ${prev}. Not armed." >&2; exit 5; }
  printf '%s\n' "$prev" > "${STATE_DIR}/prev_image"
  rm -f "${STATE_DIR}/heartbeat"
  # Written before the timer starts (a short timer may fire at once), and removed
  # again if the timer fails, so "armed" never stands without a timer behind it.
  date -u +%s > "${STATE_DIR}/armed"
  if ! start_timer "$minutes"; then
    rm -f "${STATE_DIR}/armed" "${STATE_DIR}/prev_image"
    echo "arm: the timer did not start. NOT armed: do not stop op-backend." >&2
    exit 5
  fi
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

# Every failure on the restore path lands here: logged to guard.log, exit 4.
restore_failed() {
  log "RESTORE FAILED: $1. Manual recovery: docs/gov-phase2/PRE-MIGRATION-FREEZE.md section 3"
  exit 4
}

recreate_on_prev() {
  local prev="$1"
  docker tag "$prev" "${COMPOSE_TAG}:latest" || return 1
  ( cd "$APP_DIR" || exit 1
    local env_flag=()
    if [ -f .env.prod ]; then env_flag=(--env-file .env.prod); fi
    docker compose ${env_flag[@]+"${env_flag[@]}"} -f docker-compose.prod.yml -p opportunity-pulse \
      up -d --no-build --no-deps --force-recreate backend ) || return 1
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
  prev="$(cat "${STATE_DIR}/prev_image" 2>/dev/null)" || prev=""
  [ -n "$prev" ] || restore_failed "armed but prev_image is missing or empty (state corrupted); ${CONTAINER} left as it is"
  current="$(container_image)"
  if [ -n "$current" ] && [ "$current" = "$prev" ]; then
    log "fire: ${CONTAINER} exists on PREV_IMAGE; starting it"
    docker start "$CONTAINER" >/dev/null || restore_failed "docker start ${CONTAINER} failed"
  else
    # Check the image BEFORE removing anything: without it, removing the candidate
    # would turn "wrong container" into "no container".
    docker image inspect "$prev" >/dev/null 2>&1 \
      || restore_failed "PREV_IMAGE ${prev} is not present; ${CONTAINER} left as it was (${current:-missing})"
    if [ -n "$current" ]; then
      log "fire: ${CONTAINER} is on ${current}, not PREV_IMAGE ${prev} (failed rollout); removing and recreating on PREV_IMAGE"
      docker rm -f "$CONTAINER" >/dev/null || restore_failed "could not remove the candidate container"
    else
      log "fire: ${CONTAINER} is missing; recreating on PREV_IMAGE ${prev}"
    fi
    recreate_on_prev "$prev" || restore_failed "recreating ${CONTAINER} on PREV_IMAGE ${prev} failed"
  fi

  local after
  after="$(container_image)"
  [ "$after" = "$prev" ] || restore_failed "${CONTAINER} image is '${after}', expected ${prev}"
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
