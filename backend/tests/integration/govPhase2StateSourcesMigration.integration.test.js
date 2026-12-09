/**
 * State/local sources + gov pursuit bridge migrations, real Postgres.
 *
 * Named govPhase2* so the gov-phase2 workflow's Postgres job (which runs
 * `jest tests/integration/govPhase2`) executes it against a real engine; the
 * default CI run skips it like the other suites here. Locally:
 *
 *   PHASE2_TEST_DB_URL=postgres://testuser:testpw@localhost:55433/optest \
 *     npx jest tests/integration/govPhase2StateSources --runInBand
 *
 * Proves what the unit tests cannot:
 *   - both migrations apply, re-apply as no-ops, and roll back on Postgres
 *   - every existing bonfire_opportunities row is backfilled to source='bonfire'
 *   - the portal sources register once, with Georgia disabled
 */

const { Sequelize, DataTypes } = require('sequelize');

const URL = process.env.PHASE2_TEST_DB_URL;
const d = URL ? describe : describe.skip;

const createDataSources = require('../../src/migrations/20260214000008-create-data-sources');
const registerPortals = require('../../src/migrations/20261105000001-register-state-portal-sources');
const bonfireSource = require('../../src/migrations/20261209000001-bonfire-opportunity-source');

const LEGACY_ID = '88888888-8888-4888-8888-888888888888';

d('state sources + pursuit bridge migrations against real Postgres', () => {
  let sequelize;
  let qi;

  const select = (sql, replacements = {}) => sequelize.query(sql, {
    replacements, type: Sequelize.QueryTypes.SELECT,
  });
  const columns = async () => (await select(
    "SELECT column_name::text AS name, is_nullable::text AS nullable, column_default::text AS dflt FROM information_schema.columns WHERE table_name='bonfire_opportunities'",
  ));

  beforeAll(async () => {
    sequelize = new Sequelize(URL, { logging: false });
    qi = sequelize.getQueryInterface();
    await sequelize.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await createDataSources.up(qi, Sequelize);
    // Minimal stand-in for the real table: the migration only adds columns.
    await qi.createTable('bonfire_opportunities', {
      id: { type: DataTypes.UUID, primaryKey: true },
      title: { type: DataTypes.STRING(500), allowNull: false },
      external_id: { type: DataTypes.STRING(200), allowNull: true, unique: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
    });
    await sequelize.query(
      "INSERT INTO bonfire_opportunities (id, title, external_id) VALUES (:id, 'Legacy Bonfire row', 'bonfire:agency:x:1')",
      { replacements: { id: LEGACY_ID } },
    );
  }, 60000);

  afterAll(async () => {
    if (sequelize) await sequelize.close();
  });

  it('registers the portal sources once, Georgia disabled', async () => {
    await registerPortals.up(qi, Sequelize);
    await registerPortals.up(qi, Sequelize); // re-run is a no-op
    const rows = await select('SELECT name, enabled, type FROM data_sources ORDER BY name');
    expect(rows).toEqual([
      { name: 'ga_gpr', enabled: false, type: 'scraper' },
      { name: 'sc_scbo', enabled: true, type: 'scraper' },
      { name: 'sc_sceis', enabled: true, type: 'scraper' },
    ]);
  });

  it('adds source NOT NULL DEFAULT bonfire and backfills existing rows', async () => {
    await bonfireSource.up(qi, Sequelize);
    const cols = await columns();
    const source = cols.find((c) => c.name === 'source');
    expect(source).toBeDefined();
    expect(source.nullable).toBe('NO');
    expect(source.dflt).toMatch(/bonfire/);
    expect(cols.map((c) => c.name)).toContain('origin_opportunity_id');
    const [legacy] = await select('SELECT source, origin_opportunity_id FROM bonfire_opportunities WHERE id = :id', { id: LEGACY_ID });
    expect(legacy).toEqual({ source: 'bonfire', origin_opportunity_id: null });
  });

  it('is a no-op when re-applied', async () => {
    await expect(bonfireSource.up(qi, Sequelize)).resolves.not.toThrow();
  });

  it('accepts a promoted row and keeps external_id unique across namespaces', async () => {
    await sequelize.query(
      "INSERT INTO bonfire_opportunities (id, title, external_id, source, origin_opportunity_id) VALUES ('77777777-7777-4777-8777-777777777777', 'SC bid', 'gov:sc_scbo:usc|rfp-1', 'sc_scbo', 4242)",
    );
    await expect(sequelize.query(
      "INSERT INTO bonfire_opportunities (id, title, external_id, source) VALUES ('66666666-6666-4666-8666-666666666666', 'dup', 'gov:sc_scbo:usc|rfp-1', 'sc_scbo')",
    )).rejects.toThrow();
    const counts = await select('SELECT source, count(*)::int AS n FROM bonfire_opportunities GROUP BY source ORDER BY source');
    expect(counts).toEqual([{ source: 'bonfire', n: 1 }, { source: 'sc_scbo', n: 1 }]);
  });

  it('rolls back cleanly and re-applies', async () => {
    await bonfireSource.down(qi);
    expect((await columns()).map((c) => c.name)).not.toContain('source');
    await bonfireSource.up(qi, Sequelize);
    expect((await columns()).map((c) => c.name)).toContain('source');
    await registerPortals.down(qi);
    expect(await select('SELECT name FROM data_sources')).toEqual([]);
  });
});
