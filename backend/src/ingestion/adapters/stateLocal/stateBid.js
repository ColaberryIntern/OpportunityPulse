// Shared shape for state/local portal bids.
//
// Every state/local adapter normalizes its portal's record into a StateBid,
// then calls toOpportunity(). That keeps one contract between the adapters and
// everything downstream (gov scoring, disqualification, the digest), which all
// read source_data with SAM.gov's key names:
//   fullParentPathName  agency (same convention as the SBIR adapter)
//   solicitationNumber  the buyer's id
//   naicsCode           only when the BUYER published one; never inferred
//   serviceMatch        the service-catalog match (see serviceCatalogMatch)

const { OPPORTUNITY_TYPES } = require('../../../config/constants');
const { matchServices } = require('../../../govContracts/serviceCatalogMatch.service');

/**
 * @typedef {object} StateBid
 * @property {string} source            data source name, e.g. 'ga_gpr'
 * @property {string} sourceId          stable id unique within the source
 * @property {string} title
 * @property {string|null} agency
 * @property {string|null} description
 * @property {string} sourceUrl         public detail page
 * @property {string} state             two-letter state code
 * @property {Date|null} postedAt
 * @property {Date|null} dueAt
 * @property {string|null} solicitationNumber
 * @property {string|null} naicsCode
 * @property {object} extra             portal-specific fields kept for audit
 */

function cleanText(s, max = 4000) {
  if (s == null) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Convert a wall-clock time in a named zone to a UTC Date. Portals print local
 * times with no offset ("November 24, 2026 - 11:00am" means Eastern), and the
 * offset depends on DST on THAT date, so it is looked up, not hard-coded.
 */
function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0 }, timeZone = 'America/New_York') {
  if (![year, month, day, hour, minute].every(Number.isFinite)) return null;
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offsetMinutes = (instant) => {
    const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(new Date(instant)).find((p) => p.type === 'timeZoneName').value; // "GMT-05:00"
    const m = name.match(/GMT([+-])(\d{2}):?(\d{2})?/);
    if (!m) return 0;
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
  };
  // Two passes settle the edge where the guess and the answer straddle a DST switch.
  let utc = guess - offsetMinutes(guess) * 60000;
  utc = guess - offsetMinutes(utc) * 60000;
  const d = new Date(utc);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Whether a bid describes work in the service catalog. */
function isRelevant({ title, description }) {
  return matchServices({ title, description }).relevant;
}

/**
 * @param {StateBid} bid
 * @returns {object} Opportunity model fields
 */
function toOpportunity(bid) {
  const title = cleanText(bid.title, 500) || 'Untitled Solicitation';
  const description = cleanText(bid.description);
  const agency = cleanText(bid.agency, 300);
  const serviceMatch = matchServices({ title, description });

  const tags = [`state:${bid.state}`];
  if (bid.solicitationNumber) tags.push(`sol:${bid.solicitationNumber}`);
  for (const s of serviceMatch.services.slice(0, 3)) tags.push(`service:${s.id}`);

  return {
    type: OPPORTUNITY_TYPES.GOV_CONTRACT,
    source: bid.source,
    sourceId: String(bid.sourceId),
    title,
    description: description || (agency ? `${agency} - ${title}` : title),
    sourceUrl: bid.sourceUrl,
    status: 'active',
    category: serviceMatch.services[0] ? serviceMatch.services[0].category : 'General',
    tags,
    location: bid.state,
    value: null,
    publishedAt: bid.postedAt || null,
    expiresAt: bid.dueAt || null,
    sourceData: {
      ...(bid.extra || {}),
      fullParentPathName: agency,
      agency,
      solicitationNumber: bid.solicitationNumber || null,
      naicsCode: bid.naicsCode || null,
      state: bid.state,
      serviceMatch: {
        score: serviceMatch.score,
        strongHits: serviceMatch.strongHits,
        weakHits: serviceMatch.weakHits,
        services: serviceMatch.services.map((s) => ({ id: s.id, name: s.name, score: s.score })),
        inferredNaics: serviceMatch.inferredNaics,
      },
    },
  };
}

module.exports = { toOpportunity, isRelevant, cleanText, zonedTimeToUtc };
