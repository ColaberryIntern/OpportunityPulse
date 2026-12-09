'use strict';

// Lets a non-Bonfire gov bid (SAM.gov, SBIR, South Carolina SCEIS/SCBO, Georgia
// GPR) enter the same pursuit flow Bonfire bids use: pursue, manual RFP upload,
// deep vet, readiness, submission package. See
// backend/src/bonfire/govPursuitBridge.service.js.
//
//   source                 which portal the row came from. Every existing row
//                          is a Bonfire row, so the NOT NULL DEFAULT 'bonfire'
//                          backfills them in the same statement.
//   origin_opportunity_id  the opportunities.id the row was promoted from
//                          (NULL for Bonfire rows). Plain integer, no FK: the
//                          opportunities table is pruned independently and a
//                          pursued bid must outlive its listing row.
//
// Idempotent: each column is added only if absent, so a re-run is a no-op.

const TABLE = 'bonfire_opportunities';

module.exports = {
  async up(queryInterface, Sequelize) {
    const cols = await queryInterface.describeTable(TABLE);
    if (!cols.source) {
      await queryInterface.addColumn(TABLE, 'source', {
        type: Sequelize.STRING(30),
        allowNull: false,
        defaultValue: 'bonfire',
      });
    }
    if (!cols.origin_opportunity_id) {
      await queryInterface.addColumn(TABLE, 'origin_opportunity_id', {
        type: Sequelize.INTEGER,
        allowNull: true,
      });
    }
    await queryInterface.sequelize.query(
      `CREATE INDEX IF NOT EXISTS idx_bonfire_opps_source ON ${TABLE} (source)`,
    );
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS idx_bonfire_opps_source');
    const cols = await queryInterface.describeTable(TABLE);
    if (cols.origin_opportunity_id) await queryInterface.removeColumn(TABLE, 'origin_opportunity_id');
    if (cols.source) await queryInterface.removeColumn(TABLE, 'source');
  },
};
