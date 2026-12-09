// Gov pursuit bridge: lets a SAM.gov, SBIR or state/local portal bid enter the
// pursuit flow Bonfire bids use (manual RFP upload, deep vet, AI requirements,
// readiness, submission package).
//
// Those steps only need a bonfire_opportunities row plus uploaded documents, so
// the bridge copies the bid from `opportunities` into `bonfire_opportunities`
// (source = the portal, origin_opportunity_id = the listing row) and then runs
// the ordinary pursuit transition. Nothing downstream is forked.
//
// IDEMPOTENCY: the copy is keyed on external_id `gov:<source>:<source_id>`,
// which is unique in bonfire_opportunities. Promoting the same bid twice
// returns the same row; pursuing an already-pursued row is a no-op (the
// pursuit service treats same-state transitions as idempotent). Two
// simultaneous first promotions race on the unique index: the loser catches the
// conflict and reads the winner's row.
//
// FAILURE MODES:
//   NOT_FOUND     no opportunities row with that id            -> 404
//   NOT_ELIGIBLE  not an open gov bid from a pursuable source  -> 422
//   ILLEGAL_TRANSITION (from the pursuit service, e.g. already submitted) -> 409
//   DB errors propagate; the copy and the transition are separate writes, and
//   a failure between them leaves an un-pursued row that the next call reuses.
//
// NOT handled: automatic attachment fetch. It logs in to Bonfire, so for these
// rows the human downloads the RFP from the portal and uploads it (the same
// path ~80% of Bonfire bids already take because of Cloudflare).

const { Opportunity, BonfireOpportunity } = require('../models');
const { OPPORTUNITY_TYPES } = require('../config/constants');
const pursuitSvc = require('./bonfirePursuit.service');
const { PURSUABLE_SOURCES } = require('./portalSource');
const logger = require('../logging/logger');

class BridgeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

function externalIdFor(opp) {
  return `gov:${opp.source}:${opp.sourceId}`.slice(0, 200);
}

function clip(value, max) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

/** opportunities row -> source-derived bonfire_opportunities fields. */
function shapeFromOpportunity(opp) {
  const sd = opp.sourceData || {};
  const valueUsd = Number(opp.value);
  return {
    title: clip(opp.title, 500) || 'Untitled Solicitation',
    agency: clip(sd.agency || sd.fullParentPathName || sd.organizationName, 300),
    description: opp.description || null,
    categoryRaw: clip(opp.category, 200),
    estimatedValue: Number.isFinite(valueUsd) && valueUsd > 0 ? Math.round(valueUsd * 100) : null,
    closeDate: opp.expiresAt || null,
    sourceUrl: opp.sourceUrl || null,
    rawText: opp.description || null,
    externalId: externalIdFor(opp),
    source: opp.source,
    originOpportunityId: opp.id,
  };
}

function parseOpportunityId(raw) {
  const s = String(raw == null ? '' : raw);
  if (!/^\d{1,10}$/.test(s) || Number(s) < 1) {
    throw new BridgeError('opportunityId must be a positive integer', 'INVALID_ID');
  }
  return Number(s);
}

async function loadEligible(opportunityId) {
  const opp = await Opportunity.findByPk(opportunityId);
  if (!opp) throw new BridgeError('Opportunity not found', 'NOT_FOUND');
  if (opp.type !== OPPORTUNITY_TYPES.GOV_CONTRACT || !PURSUABLE_SOURCES.includes(opp.source)) {
    throw new BridgeError(
      `Only open gov bids can be pursued (got type=${opp.type}, source=${opp.source})`,
      'NOT_ELIGIBLE',
    );
  }
  if (!opp.sourceId) throw new BridgeError('Opportunity has no source id', 'NOT_ELIGIBLE');
  return opp;
}

/**
 * Find or create the pursuit row for a gov bid. Source-derived fields (title,
 * deadline, link...) are refreshed on every call so a re-promotion picks up an
 * amended due date; pursuit state, uploads and AI output are never touched.
 *
 * @returns {Promise<{row: object, created: boolean}>}
 */
async function upsertPursuitRow(opp) {
  const fields = shapeFromOpportunity(opp);
  const where = { externalId: fields.externalId };
  const existing = await BonfireOpportunity.findOne({ where });
  if (existing) {
    await existing.update(fields);
    return { row: existing, created: false };
  }
  try {
    const row = await BonfireOpportunity.create(fields);
    return { row, created: true };
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      const winner = await BonfireOpportunity.findOne({ where });
      if (winner) return { row: winner, created: false };
    }
    throw err;
  }
}

/** Promote a gov bid into the pursuit flow and mark it pursuing. */
async function pursueGovOpportunity(rawOpportunityId, { userId } = {}) {
  const opportunityId = parseOpportunityId(rawOpportunityId);
  const opp = await loadEligible(opportunityId);
  const { row, created } = await upsertPursuitRow(opp);
  const pursuit = await pursuitSvc.transition(row.id, { to: 'pursuing', userId });
  logger.info('gov bid promoted into pursuit', {
    operation: 'govPursuitBridge.pursue',
    opportunityId,
    bonfireOpportunityId: row.id,
    source: opp.source,
    created,
    transitioned: pursuit.transitioned,
  });
  return { ...pursuit, opportunity_id: opportunityId, source: opp.source, created };
}

/** Read-only: the pursuit row for a gov bid, or null if never promoted. */
async function getGovPursuit(rawOpportunityId) {
  const opportunityId = parseOpportunityId(rawOpportunityId);
  const opp = await loadEligible(opportunityId);
  const row = await BonfireOpportunity.findOne({
    where: { externalId: externalIdFor(opp) },
    attributes: ['id', 'pursuitStatus', 'pursuedAt'],
  });
  if (!row) return { opportunity_id: opportunityId, bonfire_opportunity_id: null, pursuit_status: 'none' };
  return {
    opportunity_id: opportunityId,
    bonfire_opportunity_id: row.id,
    pursuit_status: row.pursuitStatus || 'none',
    pursued_at: row.pursuedAt || null,
  };
}

module.exports = {
  BridgeError,
  externalIdFor,
  shapeFromOpportunity,
  pursueGovOpportunity,
  getGovPursuit,
};
