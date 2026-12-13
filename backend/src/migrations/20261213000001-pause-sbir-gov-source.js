'use strict';

// Pause the sbir_gov data source with a recorded reason.
//
// Measured in production 2026-12-13: sbir_gov last succeeded 2026-08-13 and has
// failed 228 runs in a row since 2026-08-14, every one with "SBIR.gov API returned
// 403". The adapter code stays: if sbir.gov reopens its API, re-enable the source
// (run this migration's down, or set enabled=true and remove pausedReason).
//
// Data only, no schema change. Idempotent: up only touches the row while it is
// enabled (or carries this migration's own stale reason); it never overwrites a
// pause an operator already made. Down only reverses a pause this migration made.

const NAME = 'sbir_gov';
const REASON = 'sbir.gov API returns HTTP 403 to every request since 2026-08-14';
const MARK = '20261213000001-pause-sbir-gov-source';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `UPDATE data_sources
          SET enabled = false,
              config = COALESCE(config, '{}'::jsonb)
                       || jsonb_build_object('pausedReason', CAST(:reason AS text), 'pausedBy', CAST(:mark AS text), 'pausedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
              updated_at = now()
        WHERE name = :name
          AND (enabled = true
               OR (config->>'pausedBy' = :mark AND COALESCE(config->>'pausedReason', '') <> :reason))`,
      { replacements: { name: NAME, reason: REASON, mark: MARK } },
    );
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      `UPDATE data_sources
          SET enabled = true,
              config = config - 'pausedReason' - 'pausedBy' - 'pausedAt',
              updated_at = now()
        WHERE name = :name
          AND config->>'pausedBy' = :mark`,
      { replacements: { name: NAME, mark: MARK } },
    );
  },
};
