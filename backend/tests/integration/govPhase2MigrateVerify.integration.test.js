/**
 * deploy/migrate-verify.sh against a real, disposable Postgres.
 *
 * Named govPhase2* so the gov-phase2 workflow's Postgres job runs it. Needs the
 * psql client on PATH (present on ubuntu-latest). Locally:
 *
 *   PHASE2_TEST_DB_URL=postgres://testuser:testpw@localhost:55433/optest \
 *     npx jest tests/integration/govPhase2MigrateVerify --runInBand
 *
 * WHY: migrate.yml used to prove one hard-wired migration and assert EMPTY gov_*
 * tables. Production has gov data now, so every later migration would have failed
 * after committing. These cases prove the general replacement:
 *   - declared migrations applied, gov tables populated -> PASS
 *   - a declared migration not applied -> FAIL naming it
 *   - an undeclared migration applied -> FAIL
 *   - a close_date value changed -> FAIL
 *   - image lacks a declared migration -> FAIL naming it
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Sequelize } = require('sequelize');

const URL = process.env.PHASE2_TEST_DB_URL;
const d = URL ? describe : describe.skip;
const SCRIPT = path.resolve(__dirname, '../../../deploy/migrate-verify.sh');
const BASH = process.env.BASH_BIN || 'bash';

const NEW = '20261213000001-pause-sbir-gov-source.js';

d('deploy/migrate-verify.sh against real Postgres', () => {
  let sequelize;
  let dir;

  const sql = (q) => sequelize.query(q);
  const mv = (args, input) => spawnSync(BASH, [SCRIPT, ...args], {
    input,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, MV_PSQL: `psql ${URL} -X -q -t -A` },
  });

  beforeAll(async () => {
    sequelize = new Sequelize(URL, { logging: false });
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-'));
    await sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await sql('CREATE TABLE "SequelizeMeta" (name varchar(255) PRIMARY KEY)');
    await sql("INSERT INTO \"SequelizeMeta\" VALUES ('20260929000001-gov-phase2-deadline-evidence-and-identity.js'), ('20261209000001-bonfire-opportunity-source.js')");
    await sql('CREATE TABLE bonfire_opportunities (id int PRIMARY KEY, close_date timestamptz)');
    await sql("INSERT INTO bonfire_opportunities VALUES (1, '2027-02-03T17:00:00Z'), (2, NULL)");
    await sql('CREATE TABLE ingestion_logs (id serial PRIMARY KEY, status varchar(20))');
    await sql("INSERT INTO ingestion_logs (status) VALUES ('success'), ('failed')");
    // Production reality since 2026-10: gov tables are POPULATED.
    await sql('CREATE TABLE gov_source_snapshots (id serial PRIMARY KEY, content_hash text)');
    await sql("INSERT INTO gov_source_snapshots (content_hash) VALUES ('a'), ('b'), ('c')");
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterAll(async () => { if (sequelize) await sequelize.close(); });

  const snapshot = () => {
    const file = path.join(dir, 'before.txt');
    const r = mv(['snapshot', file]);
    expect(r.status).toBe(0);
    return file;
  };
  const applyMigration = (name) => sql(`INSERT INTO "SequelizeMeta" VALUES ('${name}')`);

  it('PASS: the declared migration applied, populated gov tables, data unchanged', async () => {
    const before = snapshot();
    await applyMigration(NEW);
    const r = mv(['prove', before, NEW]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/migration PROVEN/);
  });

  it('FAIL: a declared migration was not applied, and the message names it', async () => {
    const before = snapshot();
    await applyMigration(NEW);
    const r = mv(['prove', before, `${NEW},20261214000001-not-run.js`]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/APPLIED SET MISMATCH/);
    expect(r.stderr).toMatch(/20261214000001-not-run\.js/);
  });

  it('FAIL: an undeclared migration was applied', async () => {
    const before = snapshot();
    await applyMigration(NEW);
    await applyMigration('20261215000001-surprise.js');
    const r = mv(['prove', before, NEW]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/surprise/);
  });

  it('FAIL: a close_date value changed during the migration', async () => {
    const before = snapshot();
    await applyMigration(NEW);
    await sql("UPDATE bonfire_opportunities SET close_date = '2027-03-01T00:00:00Z' WHERE id = 1");
    const r = mv(['prove', before, NEW]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/CHANGED deadline_sum/);
  });

  it('FAIL: something wrote to ingestion_logs during the freeze', async () => {
    const before = snapshot();
    await applyMigration(NEW);
    await sql("INSERT INTO ingestion_logs (status) VALUES ('running')");
    const r = mv(['prove', before, NEW]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/CHANGED ingestion_logs/);
  });

  it('check-image: passes when present, fails naming a missing migration', () => {
    const listing = `20261209000001-bonfire-opportunity-source.js\n${NEW}\n`;
    expect(mv(['check-image', NEW], listing).status).toBe(0);
    const r = mv(['check-image', `${NEW},20261214000001-not-built.js`], listing);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/20261214000001-not-built\.js/);
  });

  it('validate-list: rejects empty and malformed names', () => {
    expect(mv(['validate-list', NEW]).status).toBe(0);
    expect(mv(['validate-list', '']).status).not.toBe(0);
    expect(mv(['validate-list', 'drop table x;']).status).not.toBe(0);
    expect(mv(['validate-list', `${NEW},../../etc/passwd`]).status).not.toBe(0);
  });
});
