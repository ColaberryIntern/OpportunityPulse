// migrate.yml: the operator's `expected_migrations` input must never become shell
// source on the production server.
//
// WHY: the first version validated it with `printf | grep -qE`, which matches line
// by line, so a value with a newline passed on its first line, and the SSH script
// then pasted `${{ inputs.expected_migrations }}` into its source. A task verifier
// reproduced shell execution from that (2026-12-13). These tests run the
// workflow's OWN check lines against hostile values, and pin that the SSH step
// receives the value only as an environment variable.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WF = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/migrate.yml'), 'utf8');
const BASH = process.env.BASH_BIN || 'bash';

// The two lines of the runner check: `re='...'` and `[[ ... =~ $re ]]`.
function runnerCheck() {
  const lines = WF.split('\n');
  const i = lines.findIndex((l) => /^\s*re='\^\[0-9\]\{14\}/.test(l));
  expect(i).toBeGreaterThan(0);
  expect(lines[i + 1]).toMatch(/\[\[ "\$EXPECTED_MIGRATIONS" =~ \$re \]\]/);
  return `${lines[i].trim()}\n[[ "$EXPECTED_MIGRATIONS" =~ $re ]] && echo ACCEPTED || echo REJECTED`;
}

function check(value) {
  const r = spawnSync(BASH, ['-c', runnerCheck()], { env: { ...process.env, EXPECTED_MIGRATIONS: value }, encoding: 'utf8' });
  return r.stdout.trim();
}

describe('migrate.yml expected_migrations input', () => {
  test('accepts a single name and a comma list', () => {
    expect(check('20261213000001-pause-sbir-gov-source.js')).toBe('ACCEPTED');
    expect(check('20261105000001-register-state-portal-sources.js,20261209000001-bonfire-opportunity-source.js')).toBe('ACCEPTED');
  });

  test('rejects a value with a newline (the bypass found in review)', () => {
    expect(check('20261213000001-a.js\n"; touch X; echo "')).toBe('REJECTED');
  });

  test('rejects shell metacharacters, spaces and empty', () => {
    for (const bad of ['20261213000001-a.js;rm -rf /', '20261213000001-a.js, 20261209000001-b.js', '$(id).js', '']) {
      expect(check(bad)).toBe('REJECTED');
    }
  });

  test('the SSH script never pastes the input into its source; it arrives via envs', () => {
    const sshStart = WF.indexOf('uses: appleboy/ssh-action');
    expect(sshStart).toBeGreaterThan(0);
    const ssh = WF.slice(sshStart);
    expect(ssh).toMatch(/envs: (REF,)?EXPECTED_MIGRATIONS/);
    const script = ssh.slice(ssh.indexOf('script: |'));
    expect(script).not.toMatch(/inputs\.expected_migrations/);
  });
});
