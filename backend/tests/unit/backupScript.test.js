// Behavioural tests for deploy/backup/backup.sh and its crontab.
//
// WHY THESE EXIST
// From 2026-02 to 2026-12 the nightly backup wrote nothing. The container log said
// `/bin/sh: /backup.sh: Permission denied` on every run: the crontab executed a
// file mounted with mode 644. Nothing noticed for ten months. These tests run the
// REAL script with a fake pg_dump and assert the files it leaves behind.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'deploy/backup/backup.sh');
const CRONTAB = path.join(ROOT, 'deploy/backup/crontab');
const SH = process.env.SH_BIN || process.env.BASH_BIN || 'sh';
const fwd = (p) => p.split(path.sep).join('/');

// Fake pg_dump: finds the -f argument and behaves per FAKE_PGDUMP_MODE.
const FAKE_PG_DUMP = `#!/bin/sh
out=""
while [ $# -gt 0 ]; do [ "$1" = "-f" ] && out="$2"; shift; done
case "$FAKE_PGDUMP_MODE" in
  ok) printf 'PGDMP-fake-dump' > "$out"; exit 0 ;;
  partial) printf 'PGD' > "$out"; exit 1 ;;
  empty) : > "$out"; exit 0 ;;
  *) echo "pg_dump: error: connection to server failed" >&2; exit 1 ;;
esac
`;

function setup(existing = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opbackup-'));
  const backups = path.join(dir, 'backups');
  fs.mkdirSync(backups);
  const fake = path.join(dir, 'pg_dump');
  fs.writeFileSync(fake, FAKE_PG_DUMP, { mode: 0o755 });
  for (const name of existing) fs.writeFileSync(path.join(backups, name), 'old');
  const run = (mode, extra = {}) => spawnSync(SH, [fwd(SCRIPT)], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      BACKUP_DIR: fwd(backups),
      PG_DUMP: fwd(fake),
      POSTGRES_USER: 'op',
      POSTGRES_DB: 'op',
      FAKE_PGDUMP_MODE: mode,
      ...extra,
    },
  });
  const files = () => fs.readdirSync(backups).sort();
  const dumps = () => files().filter((f) => /^backup_\d{8}_\d{6}\.dump$/.test(f));
  const status = () => fs.readFileSync(path.join(backups, 'last_status'), 'utf8').trim();
  return { run, files, dumps, status, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const older = (n) => Array.from({ length: n }, (_, i) => `backup_2026010${Math.floor(i / 10)}_${String(100000 + i).slice(-6)}.dump`);

describe('deploy/backup/backup.sh', () => {
  test('success: writes a non-empty dump and a BACKUP_OK status line', () => {
    const b = setup();
    try {
      const r = b.run('ok');
      expect(r.status).toBe(0);
      expect(b.dumps()).toHaveLength(1);
      expect(b.files().some((f) => f.endsWith('.partial'))).toBe(false);
      expect(b.status()).toMatch(/^BACKUP_OK \S+ backup_\d{8}_\d{6}\.dump bytes=\d+$/);
    } finally { b.cleanup(); }
  });

  test('pg_dump failure: exits non-zero, logs BACKUP_FAILED, keeps no file, leaves older dumps alone', () => {
    const b = setup(older(8));
    try {
      const r = b.run('fail');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/BACKUP_FAILED/);
      expect(b.status()).toMatch(/^BACKUP_FAILED .* pg_dump_exit=1$/);
      expect(b.dumps()).toEqual(older(8).sort()); // retention never runs after a failure
    } finally { b.cleanup(); }
  });

  test('half-written dump (pg_dump dies mid-write): the partial file is removed and not counted', () => {
    const b = setup();
    try {
      expect(b.run('partial').status).not.toBe(0);
      expect(b.files().filter((f) => f !== 'last_status')).toEqual([]);
    } finally { b.cleanup(); }
  });

  test('empty dump with exit 0 is treated as a failure', () => {
    const b = setup();
    try {
      expect(b.run('empty').status).not.toBe(0);
      expect(b.status()).toMatch(/^BACKUP_FAILED/);
    } finally { b.cleanup(); }
  });

  test('retention boundary: 6 old + 1 new = 7, nothing removed', () => {
    const b = setup(older(6));
    try {
      expect(b.run('ok').status).toBe(0);
      expect(b.dumps()).toHaveLength(7);
    } finally { b.cleanup(); }
  });

  test('retention boundary: 7 old + 1 new = 8, the oldest goes and the new one stays', () => {
    const b = setup(older(7));
    try {
      const before = older(7).sort();
      expect(b.run('ok').status).toBe(0);
      const after = b.dumps();
      expect(after).toHaveLength(7);
      expect(after).not.toContain(before[0]);
      expect(after[after.length - 1]).toMatch(/^backup_2\d{3}/); // the new dump is the newest and kept
      expect(after.filter((f) => !before.includes(f))).toHaveLength(1);
    } finally { b.cleanup(); }
  });

  test('crontab runs the script through /bin/sh, so it needs no exec bit on the mounted file', () => {
    const line = fs.readFileSync(CRONTAB, 'utf8').trim();
    expect(line).toMatch(/^0 2 \* \* \* \/bin\/sh \/backup\.sh /);
  });

  test('BACKUP_KEEP=0 is ignored (falls back to 7), so the new dump is never deleted', () => {
    const b = setup(older(2));
    try {
      expect(b.run('ok', { BACKUP_KEEP: '0' }).status).toBe(0);
      expect(b.dumps()).toHaveLength(3);
    } finally { b.cleanup(); }
  });
});
