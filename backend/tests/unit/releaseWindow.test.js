// Behavioural tests for deploy/release-window.sh.
//
// WHY THESE EXIST
// Until 2026-12-21 the operator stopped op-backend BEFORE dispatching migrate.yml /
// release.yml, so the outage included however long the production approval took.
// Five attempts (2026-12-13..15) took OP down 16 to 25 minutes each and none was
// approved. Now the approval comes first and this script opens the window after
// it. These tests run the REAL script against a fake `docker` and a fake guard and
// assert what production ends up as: still serving, stopped, or restarted.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'deploy/release-window.sh');
const BASH = process.env.BASH_BIN || 'bash';
const fwd = (p) => p.split(path.sep).join('/');

// Fake docker. running/<name> exists when up; inflight = queue of counts (one per
// line, the last value sticks); FAKE_DUMP=fail|empty changes pg_dump.
const FAKE_DOCKER = `#!/usr/bin/env bash
D="$FAKE_DOCKER_DIR"
echo "$*" >> "$D/calls.log"
case "$1" in
  ps) ls "$D/running" ;;
  stop) rm -f "$D/running/\${@: -1}" ;;
  start) touch "$D/running/$2" ;;
  exec)
    case "$*" in
      *pg_dump*)
        case "$FAKE_DUMP" in
          fail) printf 'PGDMPpartial'; exit 1 ;;
          empty) exit 0 ;;
          *) printf 'PGDMP-fake-archive' ;;
        esac ;;
      *ingestion_logs*)
        head -1 "$D/inflight"
        [ "$(wc -l < "$D/inflight")" -gt 1 ] && sed -i '1d' "$D/inflight"
        exit 0 ;;
    esac ;;
  *) exit 0 ;;
esac
`;

// Fake guard: records its calls; FAKE_ARM=fail makes arm exit 5.
const FAKE_GUARD = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DOCKER_DIR/guard.log"
[ "$1" = arm ] && [ "$FAKE_ARM" = fail ] && exit 5
[ "$1" = status ] && echo "armed (fake)"
exit 0
`;

function setup({ running = true, inflight = ['0'], guard = true, dumps = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relwin-'));
  const bin = path.join(dir, 'bin');
  const fake = path.join(dir, 'docker-state');
  const state = path.join(dir, 'state');
  const backups = path.join(dir, 'backups');
  for (const d of [bin, fake, state, backups, path.join(fake, 'running')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  const guardPath = path.join(bin, 'op-release-guard');
  if (guard) fs.writeFileSync(guardPath, FAKE_GUARD, { mode: 0o755 });
  if (running) fs.writeFileSync(path.join(fake, 'running', 'op-backend'), '');
  fs.writeFileSync(path.join(fake, 'inflight'), `${inflight.join('\n')}\n`);
  for (const d of dumps) fs.writeFileSync(path.join(backups, d), 'PGDMP-old');
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_DOCKER_DIR: fwd(fake),
    RW_STATE_DIR: fwd(state),
    RW_GUARD: fwd(guardPath),
    RW_BACKUP_DIR: fwd(backups),
    RW_DRAIN_GAP_SECONDS: '0',
    RW_DRAIN_POLL_SECONDS: '1',
    RW_DRAIN_TIMEOUT_SECONDS: '2',
  };
  const run = (args, extra = {}) => spawnSync(BASH, [fwd(SCRIPT), ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
  const read = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
  return {
    run,
    out: path.join(dir, 'backup.env'),
    outArg: fwd(path.join(dir, 'backup.env')),
    running: () => fs.existsSync(path.join(fake, 'running', 'op-backend')),
    calls: () => read(path.join(fake, 'calls.log')),
    guard: () => read(path.join(fake, 'guard.log')),
    backups: () => fs.readdirSync(backups).sort(),
    backupsDir: backups,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('release-window.sh', () => {
  test('1. approved with OP up and nothing in flight: guard armed, stopped gracefully, dump taken after the stop', () => {
    const w = setup();
    try {
      const r = w.run(['open', '--backup', w.outArg]);
      expect(r.status).toBe(0);
      expect(w.running()).toBe(false);
      expect(w.calls()).toMatch(/stop -t 60 op-backend/);
      expect(w.guard()).toMatch(/^arm 150$/m);
      const env = fs.readFileSync(w.out, 'utf8');
      const file = env.match(/^BACKUP_PATH=(.+)$/m)[1];
      expect(env).toMatch(/^BACKUP_SHA256=[0-9a-f]{64}$/m);
      expect(fs.readFileSync(file, 'utf8')).toBe('PGDMP-fake-archive');
      // The guard is armed BEFORE the stop, and the dump comes AFTER it.
      const calls = w.calls().split('\n');
      expect(calls.findIndex((c) => /pg_dump/.test(c))).toBeGreaterThan(calls.findIndex((c) => /^stop /.test(c)));
    } finally { w.cleanup(); }
  });

  test('2. a run stays in flight past the timeout: exit 3, OP left serving, guard never armed, nothing stopped', () => {
    const w = setup({ inflight: ['1'] });
    try {
      const r = w.run(['open', '--backup', w.outArg]);
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(/NOT DRAINED/);
      expect(w.running()).toBe(true);
      expect(w.guard()).toBe('');
      expect(w.calls()).not.toMatch(/^stop /m);
      expect(fs.existsSync(w.out)).toBe(false);
    } finally { w.cleanup(); }
  });

  test('3. a run finishes while we wait: the window opens once it reads 0 twice', () => {
    const w = setup({ inflight: ['1', '0', '0', '0'] });
    try {
      const r = w.run(['open'], { RW_DRAIN_TIMEOUT_SECONDS: '30' });
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/waiting: 1 ingestion run/);
      expect(w.running()).toBe(false);
    } finally { w.cleanup(); }
  });

  test('4. guard not installed, or it fails to arm: exit 4 and OP is NEVER stopped', () => {
    for (const [opts, extra] of [[{ guard: false }, {}], [{}, { FAKE_ARM: 'fail' }]]) {
      const w = setup(opts);
      try {
        const r = w.run(['open'], extra);
        expect(r.status).toBe(4);
        expect(w.running()).toBe(true);
        expect(w.calls()).not.toMatch(/^stop /m);
      } finally { w.cleanup(); }
    }
  });

  test('5. a run starts between the drain and the stop: exit 5, and abort restarts OP and disarms', () => {
    const w = setup({ inflight: ['0', '0', '1'] });
    try {
      expect(w.run(['open']).status).toBe(5);
      expect(w.running()).toBe(false);
      const a = w.run(['abort']);
      expect(a.status).toBe(0);
      expect(w.running()).toBe(true);
      expect(w.guard()).toMatch(/^disarm$/m);
    } finally { w.cleanup(); }
  });

  test('6. pg_dump fails or writes nothing: exit 6, no dump left behind, abort restarts OP', () => {
    for (const mode of ['fail', 'empty']) {
      const w = setup();
      try {
        const r = w.run(['open', '--backup', w.outArg], { FAKE_DUMP: mode });
        expect(r.status).toBe(6);
        expect(r.stderr).toMatch(/BACKUP FAILED/);
        expect(w.backups()).toEqual([]);
        expect(fs.existsSync(w.out)).toBe(false);
        w.run(['abort']);
        expect(w.running()).toBe(true);
      } finally { w.cleanup(); }
    }
  });

  test('7. after a commit point, abort does NOT restart the old code: the guard owns recovery', () => {
    const w = setup();
    try {
      expect(w.run(['open']).status).toBe(0);
      expect(w.run(['commit', 'migrating']).status).toBe(0);
      const a = w.run(['abort']);
      expect(a.status).toBe(0);
      expect(a.stderr).toMatch(/point of no return \(migrating\)/);
      expect(w.running()).toBe(false);
      expect(w.calls()).not.toMatch(/^start /m);
      expect(w.guard()).not.toMatch(/disarm/);
    } finally { w.cleanup(); }
  });

  test('8. an operator stopped OP by hand: open proceeds, but abort never restarts what it did not stop', () => {
    const w = setup({ running: false });
    try {
      expect(w.run(['open']).status).toBe(0);
      expect(w.calls()).not.toMatch(/^stop /m);
      w.run(['abort']);
      expect(w.running()).toBe(false);
    } finally { w.cleanup(); }
  });

  test('9. retention keeps the 3 newest dumps, and only after a good dump', () => {
    const old = ['pre-migrate-20261212T133921Z.dump', 'pre-migrate-20261213T235546Z.dump', 'pre-migrate-20261214T044835Z.dump', 'pre-migrate-20261215T184652Z.dump'];
    const w = setup({ dumps: old });
    try {
      expect(w.run(['open', '--backup', w.outArg], { FAKE_DUMP: 'fail' }).status).toBe(6);
      expect(w.backups()).toEqual(old);
      w.run(['abort']);
      expect(w.run(['open', '--backup', w.outArg]).status).toBe(0);
      const kept = w.backups();
      expect(kept).toHaveLength(3);
      expect(kept).toEqual(expect.arrayContaining(old.slice(2)));
    } finally { w.cleanup(); }
  });

  test('10. close clears the state, so a later abort restarts nothing', () => {
    const w = setup();
    try {
      w.run(['open']);
      w.run(['close']);
      w.run(['abort']);
      expect(w.running()).toBe(false);
    } finally { w.cleanup(); }
  });
});

describe('workflow wiring', () => {
  const release = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  const migrate = fs.readFileSync(path.join(ROOT, '.github/workflows/migrate.yml'), 'utf8');
  const miw = fs.readFileSync(path.join(ROOT, 'deploy/migrate-in-window.sh'), 'utf8');
  const at = (s, needle) => { const i = s.indexOf(needle); expect(i).toBeGreaterThan(0); return i; };

  test('release.yml: preflight runs first, trap before open, migrations before the rollout commit point', () => {
    expect(at(release, 'command -v python3')).toBeLessThan(at(release, 'bash "$RW" open'));
    expect(at(release, "trap 'bash \"$RW\" abort' EXIT")).toBeLessThan(at(release, 'bash "$RW" open'));
    expect(at(release, 'bash "$MIW"')).toBeLessThan(at(release, 'bash "$RW" commit rollout'));
    expect(at(release, 'bash "$RW" commit rollout')).toBeLessThan(at(release, 'up -d --build'));
    expect(at(release, 'op-release-guard disarm')).toBeLessThan(at(release, 'bash "$RW" close'));
  });

  test('migrate.yml: inputs are checked in a job with NO environment, before the approval', () => {
    const pre = migrate.slice(at(migrate, '  preflight:'), at(migrate, '  migrate:'));
    expect(pre).not.toMatch(/environment:/);
    expect(pre).toMatch(/Operator intent must be explicit/);
    expect(migrate.slice(at(migrate, '  migrate:'))).toMatch(/needs: \[preflight\]/);
    expect(migrate).not.toMatch(/backup_path|backup_sha256/);
  });

  test('migrate-in-window.sh: the commit point comes right before the real db:migrate', () => {
    const commit = at(miw, 'bash "$RW" commit migrating');
    const migrateCmd = miw.indexOf('npx sequelize-cli db:migrate\n');
    expect(migrateCmd).toBeGreaterThan(commit);
    expect(miw.slice(0, commit)).not.toMatch(/npx sequelize-cli db:migrate\n/);
  });

  test('neither SSH script pastes expected_migrations into its source', () => {
    for (const wf of [release, migrate]) {
      const script = wf.slice(wf.indexOf('uses: appleboy/ssh-action'));
      expect(script).toMatch(/envs: .*EXPECTED_MIGRATIONS/);
      expect(script.slice(script.indexOf('script: |'))).not.toMatch(/inputs\.expected_migrations/);
    }
  });
});
