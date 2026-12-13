/**
 * sbir_gov pause migration, real Postgres.
 *
 * Named govPhase2* so the gov-phase2 workflow's Postgres job runs it. Locally:
 *
 *   PHASE2_TEST_DB_URL=postgres://testuser:testpw@localhost:55433/optest \
 *     npx jest tests/integration/govPhase2SbirPause --runInBand
 *
 * Proves: up pauses with the reason and keeps the adapter config; up again is a
 * no-op; down restores; up/down/up is stable; down leaves an operator's own pause
 * alone; other sources are untouched.
 */

const { Sequelize } = require('sequelize');

const URL = process.env.PHASE2_TEST_DB_URL;
const d = URL ? describe : describe.skip;

const createDataSources = require('../../src/migrations/20260214000008-create-data-sources');
const pauseSbir = require('../../src/migrations/20261213000001-pause-sbir-gov-source');

const ADAPTER_CONFIG = { rows: 100, keywords: ['education', 'machine learning'], maxRetries: 4 };

d('20261213000001-pause-sbir-gov-source against real Postgres', () => {
  let sequelize;
  let qi;

  const select = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: Sequelize.QueryTypes.SELECT });
  const row = async (name) => (await select('SELECT enabled, config FROM data_sources WHERE name = :name', { name }))[0];
  const insert = (name, enabled, config) => sequelize.query(
    `INSERT INTO data_sources (name, type, config, enabled, created_at, updated_at)
     VALUES (:name, 'api', CAST(:config AS jsonb), :enabled, now(), now())`,
    { replacements: { name, enabled, config: JSON.stringify(config) } },
  );

  beforeAll(async () => {
    sequelize = new Sequelize(URL, { logging: false });
    qi = sequelize.getQueryInterface();
    await sequelize.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await createDataSources.up(qi, Sequelize);
    await insert('sbir_gov', true, ADAPTER_CONFIG);
    await insert('sam_gov', true, { rows: 50 });
  }, 60000);

  afterAll(async () => { if (sequelize) await sequelize.close(); });

  it('up pauses sbir_gov with the reason and keeps the adapter config', async () => {
    await pauseSbir.up(qi, Sequelize);
    const r = await row('sbir_gov');
    expect(r.enabled).toBe(false);
    expect(r.config.pausedReason).toBe('sbir.gov API returns HTTP 403 to every request since 2026-08-14');
    expect(r.config.pausedBy).toBe('20261213000001-pause-sbir-gov-source');
    expect(r.config.keywords).toEqual(ADAPTER_CONFIG.keywords);
  });

  it('up again is a no-op (pausedAt unchanged)', async () => {
    const first = (await row('sbir_gov')).config.pausedAt;
    await pauseSbir.up(qi, Sequelize);
    expect((await row('sbir_gov')).config.pausedAt).toBe(first);
  });

  it('leaves other sources untouched', async () => {
    const r = await row('sam_gov');
    expect(r.enabled).toBe(true);
    expect(r.config).toEqual({ rows: 50 });
  });

  it('down restores, and up/down/up is stable', async () => {
    await pauseSbir.down(qi, Sequelize);
    let r = await row('sbir_gov');
    expect(r.enabled).toBe(true);
    expect(r.config).toEqual(ADAPTER_CONFIG);
    await pauseSbir.up(qi, Sequelize);
    r = await row('sbir_gov');
    expect(r.enabled).toBe(false);
    expect(r.config.pausedReason).toMatch(/403/);
  });

  it("down leaves an operator's own pause alone", async () => {
    await sequelize.query(
      `UPDATE data_sources SET config = config - 'pausedBy' || '{"pausedReason":"operator hold"}'::jsonb WHERE name = 'sbir_gov'`,
    );
    await pauseSbir.down(qi, Sequelize);
    const r = await row('sbir_gov');
    expect(r.enabled).toBe(false);
    expect(r.config.pausedReason).toBe('operator hold');
  });

  it("up never overwrites a pause an operator made BEFORE the migration ran", async () => {
    await sequelize.query("UPDATE data_sources SET enabled = false, config = '{\"pausedReason\":\"operator hold\"}'::jsonb WHERE name = 'sam_gov'");
    await sequelize.query("UPDATE data_sources SET name = 'sbir_gov_old' WHERE name = 'sbir_gov'");
    await sequelize.query("UPDATE data_sources SET name = 'sbir_gov' WHERE name = 'sam_gov'");
    await pauseSbir.up(qi, Sequelize);
    const r = await row('sbir_gov');
    expect(r.enabled).toBe(false);
    expect(r.config.pausedReason).toBe('operator hold');
    expect(r.config.pausedBy).toBeUndefined();
  });
});
