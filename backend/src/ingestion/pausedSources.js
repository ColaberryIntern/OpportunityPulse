/**
 * Paused data sources: one definition shared by the digest and the health monitor.
 *
 * A source is PAUSED when an operator (or a migration) disabled it on purpose and
 * recorded why in config.pausedReason. A disabled source with no reason is just
 * "disabled" and is not announced. Why this exists: sbir_gov failed 228 runs in a
 * row (2026-08-14 to 2026-12-12) because sbir.gov returns HTTP 403 to every request.
 * Disabling it silently would trade a loud failure for an invisible gap, so the
 * pause carries its reason and the digest says it out loud.
 */
const { DataSource } = require('../models');
const { INGESTION_STATUS } = require('../config/constants');

/** Pure: health state of one source given its newest logs (newest first). */
function classifySource(source, logs, threshold) {
  if (!source.enabled) {
    return source.config && source.config.pausedReason ? 'paused' : 'disabled';
  }
  const streak = logs.length === threshold && logs.every((l) => l.status === INGESTION_STATUS.FAILED);
  return streak ? 'failing' : 'healthy';
}

/** Pure: one digest sentence for the paused sources, or '' when there are none. */
function describePausedSources(sources) {
  const paused = (sources || []).filter((s) => s.config && s.config.pausedReason);
  if (paused.length === 0) return '';
  const items = paused.map((s) => `${s.name} (${s.config.pausedReason})`);
  return `Paused source${paused.length === 1 ? '' : 's'}: ${items.join('; ')}.`;
}

/** Disabled sources that carry a pause reason. */
async function listPausedSources() {
  const rows = await DataSource.findAll({ where: { enabled: false } });
  return rows.filter((s) => s.config && s.config.pausedReason);
}

module.exports = { classifySource, describePausedSources, listPausedSources };
