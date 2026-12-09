'use strict';

// Register the state/local procurement portal adapters.
//
//   sc_sceis  ENABLED.  South Carolina state-agency solicitations. Live smoke
//                       run 2026-11-05: 134 open, 13 catalog-relevant.
//   sc_scbo   ENABLED.  South Carolina Business Opportunities (universities,
//                       cities, counties). Live smoke run 2026-11-05: 151 ads,
//                       2 relevant. Honors robots.txt Crawl-delay: 10.
//   ga_gpr    DISABLED. Georgia Procurement Registry answers its search
//                       endpoint with HTML instead of JSON for our honestly
//                       identified user agent. Owner decision 2026-11-05: we do
//                       NOT present a browser user agent. Stays disabled until
//                       Georgia DOAS grants written access or a sanctioned feed
//                       (see directives/STATE_LOCAL_BID_SOURCES.md).
//
// Insert-if-absent per source, so re-running is a no-op.

const SOURCES = [
  { name: 'sc_sceis', enabled: true, config: { maxPages: 30, delayMs: 1000 } },
  { name: 'sc_scbo', enabled: true, config: { categories: [7, 4, 11], delayMs: 10000 } },
  { name: 'ga_gpr', enabled: false, config: { pageSize: 1000, maxDetails: 80, delayMs: 1000 } },
];

module.exports = {
  async up(qi) {
    const sequelize = qi.sequelize;
    for (const s of SOURCES) {
      const [existing] = await sequelize.query(
        'SELECT name FROM data_sources WHERE name = :name',
        { replacements: { name: s.name } },
      );
      if (existing && existing.length > 0) continue;
      await sequelize.query(
        `INSERT INTO data_sources (name, type, config, schedule, enabled, created_at, updated_at)
         VALUES (:name, 'scraper', :config, 'daily', :enabled, NOW(), NOW())`,
        { replacements: { name: s.name, config: JSON.stringify(s.config), enabled: s.enabled } },
      );
    }
  },

  async down(qi) {
    await qi.sequelize.query(
      'DELETE FROM data_sources WHERE name IN (:names)',
      { replacements: { names: SOURCES.map((s) => s.name) } },
    );
  },
};
