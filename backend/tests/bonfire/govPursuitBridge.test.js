// Gov pursuit bridge: promote a SAM.gov / SBIR / state-portal bid from the
// opportunities table into the Bonfire pursuit flow. No DB: models mocked.

jest.mock('../../src/models', () => ({
  sequelize: {},
  Opportunity: { findByPk: jest.fn() },
  BonfireOpportunity: { findOne: jest.fn(), create: jest.fn() },
}));
jest.mock('../../src/bonfire/bonfirePursuit.service', () => ({ transition: jest.fn() }));

const { Opportunity, BonfireOpportunity } = require('../../src/models');
const pursuitSvc = require('../../src/bonfire/bonfirePursuit.service');
const bridge = require('../../src/bonfire/govPursuitBridge.service');
const portal = require('../../src/bonfire/portalSource');

function govOpp(overrides = {}) {
  return {
    id: 4242,
    type: 'gov_contract',
    source: 'sc_scbo',
    sourceId: 'clemson university|rfp-2026-17',
    title: 'Business Intelligence Modernization',
    description: 'Clemson seeks a vendor for BI modernization.',
    category: 'Data',
    value: 250000,
    expiresAt: new Date('2026-12-30T16:00:00Z'),
    sourceUrl: 'https://scbo.sc.gov/online-edition?s=99123',
    sourceData: { agency: 'Clemson University', state: 'SC' },
    ...overrides,
  };
}

function pursuitResult(overrides = {}) {
  return {
    bonfire_opportunity_id: 'uuid-1', pursuit_status: 'pursuing', transitioned: true, ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  pursuitSvc.transition.mockResolvedValue(pursuitResult());
});

describe('shapeFromOpportunity', () => {
  it('maps the listing row into pursuit-row fields with a namespaced external id', () => {
    const out = bridge.shapeFromOpportunity(govOpp());
    expect(out).toMatchObject({
      title: 'Business Intelligence Modernization',
      agency: 'Clemson University',
      estimatedValue: 25000000, // dollars -> cents
      closeDate: new Date('2026-12-30T16:00:00Z'),
      sourceUrl: 'https://scbo.sc.gov/online-edition?s=99123',
      externalId: 'gov:sc_scbo:clemson university|rfp-2026-17',
      source: 'sc_scbo',
      originOpportunityId: 4242,
    });
  });

  it('never produces a bonfire: prefixed id, so it cannot collide with scraped rows', () => {
    expect(bridge.externalIdFor(govOpp())).not.toMatch(/^bonfire:/);
  });

  it('handles missing value, agency and deadline', () => {
    const out = bridge.shapeFromOpportunity(govOpp({ value: null, sourceData: null, expiresAt: null }));
    expect(out.estimatedValue).toBeNull();
    expect(out.agency).toBeNull();
    expect(out.closeDate).toBeNull();
  });

  it('caps the external id at the column width (200)', () => {
    const out = bridge.shapeFromOpportunity(govOpp({ sourceId: 'x'.repeat(500) }));
    expect(out.externalId).toHaveLength(200);
  });
});

describe('pursueGovOpportunity', () => {
  it('creates the pursuit row on first pursue and marks it pursuing', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue(null);
    BonfireOpportunity.create.mockResolvedValue({ id: 'uuid-1' });

    const out = await bridge.pursueGovOpportunity('4242', { userId: 7 });

    expect(BonfireOpportunity.create).toHaveBeenCalledWith(expect.objectContaining({
      externalId: 'gov:sc_scbo:clemson university|rfp-2026-17', source: 'sc_scbo',
    }));
    expect(pursuitSvc.transition).toHaveBeenCalledWith('uuid-1', { to: 'pursuing', userId: 7 });
    expect(out).toMatchObject({
      bonfire_opportunity_id: 'uuid-1', pursuit_status: 'pursuing', opportunity_id: 4242,
      source: 'sc_scbo', created: true,
    });
  });

  it('is idempotent: a second pursue reuses the same row and creates nothing', async () => {
    const existing = { id: 'uuid-1', update: jest.fn().mockResolvedValue(undefined) };
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue(existing);
    pursuitSvc.transition.mockResolvedValue(pursuitResult({ transitioned: false }));

    const out = await bridge.pursueGovOpportunity(4242, { userId: 7 });

    expect(BonfireOpportunity.create).not.toHaveBeenCalled();
    expect(existing.update).toHaveBeenCalledWith(expect.objectContaining({ title: 'Business Intelligence Modernization' }));
    expect(out).toMatchObject({ bonfire_opportunity_id: 'uuid-1', created: false, transitioned: false });
  });

  it('refreshes source fields but never sends pursuit state in the update', async () => {
    const existing = { id: 'uuid-1', update: jest.fn().mockResolvedValue(undefined) };
    Opportunity.findByPk.mockResolvedValue(govOpp({ expiresAt: new Date('2027-01-15T16:00:00Z') }));
    BonfireOpportunity.findOne.mockResolvedValue(existing);

    await bridge.pursueGovOpportunity(4242);

    const sent = existing.update.mock.calls[0][0];
    expect(sent.closeDate).toEqual(new Date('2027-01-15T16:00:00Z'));
    for (const k of ['pursuitStatus', 'pursuedAt', 'pursuedBy', 'vetVerdict', 'overview']) {
      expect(sent).not.toHaveProperty(k);
    }
  });

  it('recovers when a concurrent first pursue wins the unique index', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne
      .mockResolvedValueOnce(null) // before create
      .mockResolvedValueOnce({ id: 'uuid-winner' }); // after the conflict
    const conflict = Object.assign(new Error('duplicate key'), { name: 'SequelizeUniqueConstraintError' });
    BonfireOpportunity.create.mockRejectedValue(conflict);

    const out = await bridge.pursueGovOpportunity(4242);

    expect(pursuitSvc.transition).toHaveBeenCalledWith('uuid-winner', expect.any(Object));
    expect(out.created).toBe(false);
  });

  it('rethrows a non-conflict create error', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue(null);
    BonfireOpportunity.create.mockRejectedValue(new Error('connection lost'));
    await expect(bridge.pursueGovOpportunity(4242)).rejects.toThrow('connection lost');
    expect(pursuitSvc.transition).not.toHaveBeenCalled();
  });

  it.each([
    ['abc'], ['0'], ['-3'], ['1.5'], [''], [null], ['1; DROP TABLE x'], ['12345678901'],
  ])('rejects a malformed id %p with INVALID_ID before any query', async (id) => {
    await expect(bridge.pursueGovOpportunity(id)).rejects.toMatchObject({ code: 'INVALID_ID' });
    expect(Opportunity.findByPk).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND for an unknown opportunity', async () => {
    Opportunity.findByPk.mockResolvedValue(null);
    await expect(bridge.pursueGovOpportunity(1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    [{ type: 'ai_job', source: 'remotive' }],
    [{ type: 'gov_contract', source: 'usa_spending' }], // past awards, not bids
    [{ type: 'bonfire', source: 'bonfire' }], // already in the flow natively
    [{ type: 'grant', source: 'grants_gov' }],
    [{ sourceId: null }],
  ])('refuses a row that is not an open gov bid: %p', async (overrides) => {
    Opportunity.findByPk.mockResolvedValue(govOpp(overrides));
    await expect(bridge.pursueGovOpportunity(4242)).rejects.toMatchObject({ code: 'NOT_ELIGIBLE' });
    expect(BonfireOpportunity.create).not.toHaveBeenCalled();
  });

  it.each(portal.PURSUABLE_SOURCES)('accepts gov bids from %s', async (source) => {
    Opportunity.findByPk.mockResolvedValue(govOpp({ source }));
    BonfireOpportunity.findOne.mockResolvedValue(null);
    BonfireOpportunity.create.mockResolvedValue({ id: 'uuid-1' });
    await expect(bridge.pursueGovOpportunity(4242)).resolves.toMatchObject({ source });
  });

  it('propagates an illegal transition (e.g. already submitted) unchanged', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue({ id: 'uuid-1', update: jest.fn() });
    pursuitSvc.transition.mockRejectedValue(Object.assign(new Error('Illegal'), { code: 'ILLEGAL_TRANSITION' }));
    await expect(bridge.pursueGovOpportunity(4242)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
  });
});

describe('getGovPursuit', () => {
  it('reports none when the bid was never promoted', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue(null);
    await expect(bridge.getGovPursuit(4242)).resolves.toEqual({
      opportunity_id: 4242, bonfire_opportunity_id: null, pursuit_status: 'none',
    });
  });

  it('returns the pursuit row id and status once promoted', async () => {
    Opportunity.findByPk.mockResolvedValue(govOpp());
    BonfireOpportunity.findOne.mockResolvedValue({ id: 'uuid-1', pursuitStatus: 'pursuing', pursuedAt: null });
    await expect(bridge.getGovPursuit(4242)).resolves.toMatchObject({
      bonfire_opportunity_id: 'uuid-1', pursuit_status: 'pursuing',
    });
  });
});

describe('portalSource', () => {
  it('treats rows without a source (legacy) as Bonfire', () => {
    expect(portal.isBonfireRow({})).toBe(true);
    expect(portal.isBonfireRow({ source: 'bonfire' })).toBe(true);
    expect(portal.isBonfireRow({ source: 'sc_sceis' })).toBe(false);
  });

  it('labels known portals and falls back for unknown ones', () => {
    expect(portal.portalLabel('sam_gov')).toBe('SAM.gov');
    expect(portal.portalLabel('sc_scbo')).toBe('South Carolina SCBO');
    expect(portal.portalLabel('new_portal')).toBe('new_portal');
    expect(portal.portalLabel(null)).toBe('the issuing portal');
  });

  it('never lets usa_spending (past awards) be pursued', () => {
    expect(portal.PURSUABLE_SOURCES).not.toContain('usa_spending');
  });
});
