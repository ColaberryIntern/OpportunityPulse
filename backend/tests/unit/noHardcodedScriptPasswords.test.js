/**
 * Guard: operational scripts must read passwords from the environment only.
 *
 * Why: 27 backend/scripts/capture-*.js files carried the live OP admin password
 * as a fallback literal (`process.env.X || '<password>'`) in this PUBLIC repo from
 * 2026-05 until it was rotated on 2026-12-10. CI's existing secret grep only
 * covers backend/src, so nothing caught it.
 */
const fs = require('fs');
const path = require('path');

const SCRIPTS_DIR = path.resolve(__dirname, '..', '..', 'scripts');

// A password-ish env read whose fallback is a string literal, possibly across lines:
//   process.env.SOMETHING_PASSWORD || 'literal'
//   process.env.A_PASSWORD \n || process.env.B_PASSWORD || "literal"
const FALLBACK_LITERAL = /process\.env\.[A-Z0-9_]*(PASSWORD|SECRET|TOKEN)[A-Z0-9_]*(\s*\|\|\s*process\.env\.[A-Z0-9_]+)*\s*\|\|\s*(['"`])[^'"`\s]{6,}\3/;

function findOffenders(files) {
  return files.filter(({ source }) => FALLBACK_LITERAL.test(source)).map(({ name }) => name);
}

function listScripts() {
  return fs
    .readdirSync(SCRIPTS_DIR, { recursive: true })
    .filter((n) => /\.(c|m)?js$/.test(n))
    .map((n) => ({ name: n, source: fs.readFileSync(path.join(SCRIPTS_DIR, n), 'utf8') }));
}

describe('backend/scripts password hygiene', () => {
  it('has no script with a hardcoded password/secret/token fallback', () => {
    expect(findOffenders(listScripts())).toEqual([]);
  });

  it('detects the single-line fallback pattern', () => {
    const src = "const P = process.env.OIED_TEST_ADMIN_PASSWORD || process.env.ADMIN_DEFAULT_PASSWORD || 'abcDEF123456';";
    expect(findOffenders([{ name: 'x.js', source: src }])).toEqual(['x.js']);
  });

  it('detects the multi-line fallback pattern', () => {
    const src = "const P = process.env.OIED_TEST_ADMIN_PASSWORD\n  || process.env.ADMIN_DEFAULT_PASSWORD\n  || 'abcDEF123456';";
    expect(findOffenders([{ name: 'y.js', source: src }])).toEqual(['y.js']);
  });

  it('allows an env-only read with a fail-fast guard', () => {
    const src = "const P = process.env.OP_ADMIN_PASSWORD || process.env.OIED_TEST_ADMIN_PASSWORD;\nif (!P) process.exit(1);";
    expect(findOffenders([{ name: 'z.js', source: src }])).toEqual([]);
  });

  it('allows a non-secret default such as a URL or email', () => {
    const src = "const BASE = process.env.OIED_TEST_BASE_URL || 'http://localhost:8091';";
    expect(findOffenders([{ name: 'w.js', source: src }])).toEqual([]);
  });
});
