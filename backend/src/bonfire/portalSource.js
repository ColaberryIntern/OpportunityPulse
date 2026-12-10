// Portal identity for rows in bonfire_opportunities.
//
// Historically every row was a Bonfire bid. Since the gov pursuit bridge
// (govPursuitBridge.service.js) a row can also be a SAM.gov, SBIR or state
// portal bid promoted into the same pursuit flow. Anything that used to assume
// "Bonfire" (attachment auto-fetch, the opportunities sync, labels, the V1
// contract's publisher.portal) asks this module instead.

const { GOV_BID_SOURCES } = require('../config/constants');

const BONFIRE = 'bonfire';

// Gov bid sources whose opportunities rows may be promoted into pursuit.
// sam_gov_scraper is the HTML fallback for SAM.gov: same bids, different feed.
const PURSUABLE_SOURCES = Object.freeze([...GOV_BID_SOURCES, 'sam_gov_scraper']);

const LABELS = Object.freeze({
  bonfire: 'Bonfire',
  sam_gov: 'SAM.gov',
  sam_gov_scraper: 'SAM.gov',
  sbir_gov: 'SBIR.gov',
  sc_sceis: 'South Carolina SCEIS',
  sc_scbo: 'South Carolina SCBO',
  ga_gpr: 'Georgia Procurement Registry',
});

/** Source of a row, defaulting legacy rows (no column loaded) to Bonfire. */
function sourceOf(row) {
  const s = row && (row.source || (typeof row.get === 'function' ? row.get('source') : null));
  return s ? String(s) : BONFIRE;
}

function isBonfireRow(row) {
  return sourceOf(row) === BONFIRE;
}

/** Human name of the portal a bid is submitted on. */
function portalLabel(source) {
  return LABELS[source] || String(source || 'the issuing portal');
}

module.exports = { BONFIRE, PURSUABLE_SOURCES, sourceOf, isBonfireRow, portalLabel };
