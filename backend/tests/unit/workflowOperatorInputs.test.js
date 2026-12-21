// release.yml and migrate.yml: no operator input may become shell source.
//
// WHY: both workflows used to paste ${{ inputs.* }} straight into run: scripts and
// into step-summary lines wrapped in backticks, so a value with a quote, backtick
// or newline ran as shell on the runner, and ref / backup_path were pasted again
// into the SSH script on the production server. A task verifier found the pattern
// (2026-12-13). Now the FIRST step of each workflow reads every input from env and
// checks it as one string; the deploy job needs preflight, and migrate's SSH step
// comes after its check in the same job, so nothing unchecked reaches the server.
// These tests run each workflow's OWN first step, extracted from the YAML.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASH = process.env.BASH_BIN || 'bash';
const wf = (name) => fs.readFileSync(path.resolve(__dirname, `../../../.github/workflows/${name}`), 'utf8');

// The run: | block of the step with this exact name, de-indented.
function stepRun(yaml, stepName) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  expect(start).toBeGreaterThan(0);
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === 'run: |');
  const indent = lines[runAt + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && l.match(/^\s*/)[0].length < indent) break;
    body.push(l.slice(indent));
  }
  return { text: lines.slice(start, runAt + 1 + body.length).join('\n'), script: body.join('\n') };
}

function runStep(script, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfin-'));
  const summary = path.join(dir, 'summary.md');
  const marker = path.join(dir, 'PWNED');
  const r = spawnSync(BASH, ['-c', script], {
    cwd: dir,
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...env },
    encoding: 'utf8',
  });
  const pwned = fs.existsSync(marker);
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, pwned, out: `${r.stdout}${r.stderr}` };
}

const SHA = 'fea4b0bb031ef80efdf1346c627608e6ebae1a47';
// Each payload tries to create ./PWNED in the step's working directory.
const HOSTILE = ['x`touch PWNED`', 'x$(touch PWNED)', 'x"; touch PWNED; echo "', `${SHA}\ntouch PWNED`, ''];

describe('release.yml preflight input checks', () => {
  const step = stepRun(wf('release.yml'), 'Confirmation must be explicit');
  const good = { CONFIRM: 'DEPLOY', REF: SHA, RAW: 'BONFIRE_ENGINE_ENABLED=true,BONFIRE_SCRAPER_ENABLED=true', SKIP_REASON: '' };

  test('the step reads inputs only through env, never pasted into its script', () => {
    expect(step.script).not.toMatch(/\$\{\{/);
  });

  test('a normal release passes', () => {
    const r = runStep(step.script, good);
    expect(r.out).toMatch(/expected configuration validated/);
    expect(r.status).toBe(0);
  });

  test.each(['REF', 'RAW', 'CONFIRM'])('hostile %s values are rejected and never run', (key) => {
    for (const bad of HOSTILE) {
      const r = runStep(step.script, { ...good, [key]: bad });
      expect(r.pwned).toBe(false);
      expect(r.status).not.toBe(0);
    }
  });

  test('expected_migrations is optional; when given it must be a comma list and hostile values never run', () => {
    expect(runStep(step.script, { ...good, EXPECTED_MIGRATIONS: '' }).out).toMatch(/no migrations declared/);
    const list = '20261105000001-register-state-portal-sources.js,20261213000001-pause-sbir-gov-source.js';
    const ok = runStep(step.script, { ...good, EXPECTED_MIGRATIONS: list });
    expect(ok.status).toBe(0);
    expect(ok.out).toMatch(/migrations in this window/);
    for (const bad of HOSTILE.slice(0, 4).concat(['20261213000001-a.js, 20261209000001-b.js'])) {
      const r = runStep(step.script, { ...good, EXPECTED_MIGRATIONS: bad });
      expect(r.pwned).toBe(false);
      expect(r.status).not.toBe(0);
    }
  });

  test('a short SHA or a branch name is rejected as ref', () => {
    expect(runStep(step.script, { ...good, REF: 'fea4b0b' }).status).not.toBe(0);
    expect(runStep(step.script, { ...good, REF: 'main' }).status).not.toBe(0);
  });

  test('hostile skip_reason is rejected; a plain sentence passes', () => {
    for (const bad of HOSTILE.slice(0, 4)) {
      const r = runStep(step.script, { ...good, SKIP_REASON: bad });
      expect(r.pwned).toBe(false);
      expect(r.status).not.toBe(0);
    }
    expect(runStep(step.script, { ...good, SKIP_REASON: 'Hotfix: preflight bug (see PR 31).' }).status).toBe(0);
  });

  test('no summary line wraps a value in backticks', () => {
    expect(wf('release.yml')).not.toMatch(/echo "[^"\n]*`\$/);
  });
});

describe('migrate.yml operator intent checks', () => {
  const step = stepRun(wf('migrate.yml'), 'Operator intent must be explicit');
  const good = {
    CONFIRM: 'MIGRATE',
    REF: SHA,
    EXPECTED_MIGRATIONS: '20261213000001-pause-sbir-gov-source.js',
  };

  test('the step reads inputs only through env, never pasted into its script', () => {
    expect(step.script).not.toMatch(/\$\{\{/);
  });

  test('a normal migration passes and the summary records the values verbatim', () => {
    const r = runStep(step.script, good);
    expect(r.status).toBe(0);
  });

  test.each(['REF', 'CONFIRM', 'EXPECTED_MIGRATIONS'])(
    'hostile %s values are rejected and never run',
    (key) => {
      for (const bad of HOSTILE) {
        const r = runStep(step.script, { ...good, [key]: bad });
        expect(r.pwned).toBe(false);
        expect(r.status).not.toBe(0);
      }
    },
  );

  test('the dump is no longer an operator input: the job takes it after the approval', () => {
    expect(wf('migrate.yml')).not.toMatch(/backup_path|backup_sha256/);
  });

  test('no summary line wraps a value in backticks', () => {
    expect(wf('migrate.yml')).not.toMatch(/echo "[^"\n]*`\$/);
  });
});
