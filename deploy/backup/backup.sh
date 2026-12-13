#!/bin/sh
# Nightly PostgreSQL backup (runs inside the op-backup container, postgres:15-alpine).
#
# WHY THIS CHANGED (2026-12-13)
# This file is mounted read-only with git mode 100644, and the crontab ran it as
# `/backup.sh`. Every run since 2026-02 logged `/bin/sh: /backup.sh: Permission
# denied` and wrote nothing. The crontab now runs `/bin/sh /backup.sh`, which
# needs no exec bit, and this script is plain POSIX sh.
#
# BEHAVIOUR
#   - pg_dump -F c (custom format: migrate.yml restore-tests these with pg_restore)
#   - written to a .partial file and renamed only on success, so a half-written
#     dump never counts as a backup and never displaces a good one in retention
#   - retention: keep the KEEP newest backup_*.dump (default 7); runs only after a
#     successful dump, so the newest good dump is never deleted
#   - status: one line in $BACKUP_DIR/last_status, BACKUP_OK or BACKUP_FAILED.
#     Read by the release check (`docker exec op-backup cat /backups/last_status`,
#     PRE-MIGRATION-FREEZE.md); no automated monitor reads it yet.
#   - exit code non-zero on failure
#
# NOT HANDLED: disk full mid-dump beyond reporting it, database unreachable for
# longer than one run (each night reports BACKUP_FAILED until fixed).
set -u

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP="${BACKUP_KEEP:-7}"
# A KEEP below 1 would make retention delete the dump just written.
case "$KEEP" in ''|*[!0-9]*|0) KEEP=7 ;; esac
PG_DUMP="${PG_DUMP:-pg_dump}"
PG_HOST="${PG_HOST:-postgres}"
TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
FINAL="${BACKUP_DIR}/backup_${TIMESTAMP}.dump"
PARTIAL="${FINAL}.partial"
STATUS="${BACKUP_DIR}/last_status"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

echo "[$(now)] backup start -> ${FINAL}"
"$PG_DUMP" -h "$PG_HOST" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -F c -f "$PARTIAL"
rc=$?

if [ "$rc" -ne 0 ] || [ ! -s "$PARTIAL" ]; then
  rm -f "$PARTIAL"
  echo "BACKUP_FAILED $(now) pg_dump_exit=${rc}" > "$STATUS"
  echo "[$(now)] BACKUP_FAILED pg_dump exit ${rc}; no file kept, retention skipped" >&2
  exit 1
fi

mv "$PARTIAL" "$FINAL"
size="$(wc -c < "$FINAL" | tr -d ' ')"
echo "BACKUP_OK $(now) backup_${TIMESTAMP}.dump bytes=${size}" > "$STATUS"
echo "[$(now)] backup ok: backup_${TIMESTAMP}.dump (${size} bytes)"

# Retention: names sort by timestamp, so everything after the KEEP newest goes.
for f in "$BACKUP_DIR"/backup_*.dump; do
  [ -e "$f" ] && printf '%s\n' "${f##*/}"
done | grep -E '^backup_[0-9]{8}_[0-9]{6}\.dump$' | sort -r | tail -n +"$((KEEP + 1))" |
  while IFS= read -r old; do
    rm -f "${BACKUP_DIR}/${old}"
    echo "[$(now)] retention: removed ${old}"
  done
exit 0
