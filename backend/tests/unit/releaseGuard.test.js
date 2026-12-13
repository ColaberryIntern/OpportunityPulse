// Behavioural tests for deploy/release-guard.sh.
//
// WHY THESE EXIST
// On 2026-12-12 a release stopped op-backend, the approval never came, and the only
// safety restart lived in the operator's session. The session ended, OP stayed down
// ~25 hours and the nightly prune deleted the stopped container. The guard moves
// that safety net onto the server. These tests run the REAL script against a fake
// `docker` that keeps its state in files, and assert what the container ends up
// running, because "bash -n passes" says nothing about whether the guard restores
// the right image.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'deploy/release-guard.sh');
const BASH = process.env.BASH_BIN || 'bash';
const fwd = (p) => p.split(path.sep).join('/');

const PREV = 'sha256:prev0000000000000000000000000000000000000000000000000000000000';
const CAND = 'sha256:cand1111111111111111111111111111111111111111111111111111111111';

// Fake docker. State: containers/<name> = image id, running/<name> exists when up,
// tags/<tag> = image id, calls.log = every invocation.
const FAKE_DOCKER = `#!/usr/bin/env bash
D="$FAKE_DOCKER_DIR"
echo "$*" >> "$D/calls.log"
safe() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }
# Failure injection: FAKE_FAIL is a comma list of subcommands that exit 1.
case ",$FAKE_FAIL," in *",$1,"*) echo "fake docker: $1 failed" >&2; exit 1 ;; esac
case "$1" in
  image)
    [ -f "$D/images/$(safe "$3")" ] || exit 1 ;;
  inspect)
    name="\${@: -1}"
    [ -f "$D/containers/$name" ] || exit 1
    cat "$D/containers/$name" ;;
  start)
    [ -f "$D/containers/$2" ] || exit 1
    touch "$D/running/$2" ;;
  rm)
    name="\${@: -1}"
    rm -f "$D/containers/$name" "$D/running/$name" ;;
  tag)
    [ -f "$D/images/$(safe "$2")" ] || { echo "No such image: $2" >&2; exit 1; }
    printf '%s\\n' "$2" > "$D/tags/$(safe "$3")" ;;
  compose)
    case " $* " in *" up "*)
      img="$(cat "$D/tags/$(safe opportunity-pulse-backend:latest)" 2>/dev/null || echo "$D_DEFAULT")"
      printf '%s\\n' "$img" > "$D/containers/op-backend"
      touch "$D/running/op-backend" ;;
    esac ;;
  *) exit 0 ;;
esac
`;

function setup({ container = PREV, running = false, tag = CAND, images = [PREV, CAND] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relguard-'));
  const bin = path.join(dir, 'bin');
  const fake = path.join(dir, 'docker-state');
  const state = path.join(dir, 'state');
  const app = path.join(dir, 'app');
  for (const d of [bin, fake, state, app, path.join(fake, 'containers'), path.join(fake, 'running'), path.join(fake, 'tags'), path.join(fake, 'images')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const img of images) fs.writeFileSync(path.join(fake, 'images', img.replace(/[^A-Za-z0-9._-]/g, '_')), '');
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(app, 'docker-compose.prod.yml'), 'services: {}\n');
  if (container) fs.writeFileSync(path.join(fake, 'containers', 'op-backend'), `${container}\n`);
  if (running) fs.writeFileSync(path.join(fake, 'running', 'op-backend'), '');
  // The compose tag points at the NEW candidate after migrate.yml builds it.
  fs.writeFileSync(path.join(fake, 'tags', 'opportunity-pulse-backend_latest'), `${tag}\n`);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_DOCKER_DIR: fwd(fake),
    OP_GUARD_STATE_DIR: fwd(state),
    OP_GUARD_APP_DIR: fwd(app),
    OP_GUARD_USE_SYSTEMD: '0',
    OP_GUARD_RECHECK_SECONDS: '1',
    OP_GUARD_HEARTBEAT_FRESH_SECONDS: '300',
    OP_GUARD_SECONDS_PER_MINUTE: '1000',
  };
  const run = (args, extra = {}) => spawnSync(BASH, [fwd(SCRIPT), ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
  const read = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return null; } };
  return {
    run,
    image: () => read(path.join(fake, 'containers', 'op-backend')),
    running: () => fs.existsSync(path.join(fake, 'running', 'op-backend')),
    calls: () => read(path.join(fake, 'calls.log')) || '',
    log: () => read(path.join(state, 'guard.log')) || '',
    armed: () => fs.existsSync(path.join(state, 'armed')),
    state,
    fake,
    cleanup: () => { run(['disarm']); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('release-guard.sh', () => {
  test('1. armed, session gone, timer fires with no fresh heartbeat: op-backend restarted on PREV_IMAGE', async () => {
    const g = setup({ container: PREV, running: false });
    try {
      const arm = g.run(['arm', '30'], { OP_GUARD_SECONDS_PER_MINUTE: '0' });
      expect(arm.status).toBe(0);
      for (let i = 0; i < 40 && g.armed(); i += 1) await sleep(250);
      expect(g.armed()).toBe(false);
      expect(g.running()).toBe(true);
      expect(g.image()).toBe(PREV);
      expect(g.log()).toMatch(/restored: op-backend running on PREV_IMAGE/);
    } finally { g.cleanup(); }
  });

  test('2. missing container (pruned): recreated from the recorded image ID, not the compose tag', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      // the nightly prune deleted the stopped container
      fs.rmSync(path.join(g.state, '..', 'docker-state', 'containers', 'op-backend'));
      const fire = g.run(['fire']);
      expect(fire.status).toBe(0);
      expect(g.image()).toBe(PREV);
      expect(g.calls()).toMatch(new RegExp(`tag ${PREV} opportunity-pulse-backend:latest`));
      expect(g.calls()).toMatch(/compose .*up -d --no-build --no-deps --force-recreate backend/);
    } finally { g.cleanup(); }
  });

  test('3. container exists on the candidate image (failed rollout): removed and recreated on PREV_IMAGE', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      // release.yml rolled out the candidate, then failed readiness, then the session died
      fs.writeFileSync(path.join(g.state, '..', 'docker-state', 'containers', 'op-backend'), `${CAND}\n`);
      const fire = g.run(['fire']);
      expect(fire.status).toBe(0);
      expect(g.calls()).toMatch(/rm -f op-backend/);
      expect(g.image()).toBe(PREV);
      expect(g.log()).toMatch(/failed rollout/);
    } finally { g.cleanup(); }
  });

  test('4. fresh heartbeat: waits, then restores once the heartbeat goes stale', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      expect(g.run(['heartbeat']).status).toBe(0);
      const fire = g.run(['fire'], { OP_GUARD_HEARTBEAT_FRESH_SECONDS: '2' });
      expect(fire.status).toBe(0);
      expect(g.log()).toMatch(/heartbeat is fresh; re-check 1\//);
      expect(g.running()).toBe(true);
      expect(g.image()).toBe(PREV);
    } finally { g.cleanup(); }
  });

  test('5. disarmed: fire takes no action', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      expect(g.run(['disarm']).status).toBe(0);
      const before = g.calls();
      expect(g.run(['fire']).status).toBe(0);
      expect(g.calls()).toBe(before);
      expect(g.running()).toBe(false);
      expect(g.log()).toMatch(/not armed .* no action/);
    } finally { g.cleanup(); }
  });

  test('6. double arm: one timer, PREV_IMAGE unchanged', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      const pid1 = fs.readFileSync(path.join(g.state, 'timer.pid'), 'utf8');
      // the candidate is now on the container; a second arm must not re-record it
      fs.writeFileSync(path.join(g.state, '..', 'docker-state', 'containers', 'op-backend'), `${CAND}\n`);
      expect(g.run(['arm']).status).toBe(0);
      expect(fs.readFileSync(path.join(g.state, 'timer.pid'), 'utf8')).toBe(pid1);
      expect(fs.readFileSync(path.join(g.state, 'prev_image'), 'utf8').trim()).toBe(PREV);
      expect(g.log()).toMatch(/already armed/);
    } finally { g.cleanup(); }
  });

  test('7. timer bound: rejects values outside 30 to 240', () => {
    const g = setup({ container: PREV });
    try {
      for (const bad of ['29', '241', '0', 'abc', '-5']) {
        const r = g.run(['arm', bad]);
        expect(r.status).toBe(2);
        expect(g.armed()).toBe(false);
      }
      expect(g.run(['arm', '30']).status).toBe(0);
      g.run(['disarm']);
      expect(g.run(['arm', '240']).status).toBe(0);
    } finally { g.cleanup(); }
  });

  test('8. arm refuses when op-backend does not exist (nothing to protect)', () => {
    const g = setup({ container: null });
    try {
      const r = g.run(['arm']);
      expect(r.status).toBe(3);
      expect(g.armed()).toBe(false);
    } finally { g.cleanup(); }
  });

  test('9. lock TTL: a heartbeat that never goes stale cannot hold the backend down forever', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      expect(g.run(['heartbeat']).status).toBe(0);
      const fire = g.run(['fire'], { OP_GUARD_HEARTBEAT_FRESH_SECONDS: '100000', OP_GUARD_MAX_DEFERRALS: '2' });
      expect(fire.status).toBe(0);
      expect(g.log()).toMatch(/lock TTL reached, restoring anyway/);
      expect(g.image()).toBe(PREV);
      expect(g.running()).toBe(true);
    } finally { g.cleanup(); }
  });

  test('10. workflow wiring: both workflows heartbeat; release.yml disarms only after post-rollout verification', () => {
    const migrate = fs.readFileSync(path.join(ROOT, '.github/workflows/migrate.yml'), 'utf8');
    const release = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    for (const wf of [migrate, release]) {
      expect(wf).toMatch(/op-release-guard heartbeat/);
    }
    expect(migrate).not.toMatch(/op-release-guard disarm/);
    const verifyAt = release.indexOf('bash scripts/release/post-rollout-verify.sh');
    const disarmAt = release.indexOf('op-release-guard disarm');
    expect(verifyAt).toBeGreaterThan(0);
    expect(disarmAt).toBeGreaterThan(verifyAt);
  });

  test('11. PREV_IMAGE deleted + candidate container: candidate NOT removed, RESTORE FAILED logged, exit 4', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      fs.writeFileSync(path.join(g.fake, 'containers', 'op-backend'), `${CAND}\n`);
      // the nightly prune removed the previous image after the failed rollout
      for (const f of fs.readdirSync(path.join(g.fake, 'images'))) fs.rmSync(path.join(g.fake, 'images', f));
      const fire = g.run(['fire']);
      expect(fire.status).toBe(4);
      expect(g.image()).toBe(CAND);
      expect(g.calls()).not.toMatch(/rm -f op-backend/);
      expect(g.log()).toMatch(/RESTORE FAILED: PREV_IMAGE .* is not present/);
    } finally { g.cleanup(); }
  });

  test('12. compose up fails during recreate: RESTORE FAILED logged, non-zero exit', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      fs.rmSync(path.join(g.fake, 'containers', 'op-backend'));
      const fire = g.run(['fire'], { FAKE_FAIL: 'compose' });
      expect(fire.status).toBe(4);
      expect(g.log()).toMatch(/RESTORE FAILED: recreating op-backend/);
    } finally { g.cleanup(); }
  });

  test('13. docker start fails: RESTORE FAILED logged, non-zero exit', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      const fire = g.run(['fire'], { FAKE_FAIL: 'start' });
      expect(fire.status).toBe(4);
      expect(g.log()).toMatch(/RESTORE FAILED: docker start op-backend failed/);
      expect(g.armed()).toBe(true); // still armed: nothing was restored
    } finally { g.cleanup(); }
  });

  test('14. arm pins PREV_IMAGE with a guard-prev tag; a failed pin means not armed', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      expect(g.calls()).toMatch(new RegExp(`tag ${PREV} opportunity-pulse-backend:guard-prev`));
      g.run(['disarm']);
      const r = g.run(['arm'], { FAKE_FAIL: 'tag' });
      expect(r.status).toBe(5);
      expect(g.armed()).toBe(false);
    } finally { g.cleanup(); }
  });

  test('15. armed but prev_image missing: RESTORE FAILED logged, exit 4, nothing touched', () => {
    const g = setup({ container: PREV });
    try {
      expect(g.run(['arm']).status).toBe(0);
      fs.rmSync(path.join(g.state, 'prev_image'));
      const fire = g.run(['fire']);
      expect(fire.status).toBe(4);
      expect(g.log()).toMatch(/RESTORE FAILED: armed but prev_image is missing/);
      expect(g.calls()).not.toMatch(/rm -f op-backend|compose/);
    } finally { g.cleanup(); }
  });
});
