// Guards that keep promoted gov bids (source != 'bonfire') out of the
// Bonfire-only code paths. See govPursuitBridge.service.js.

jest.mock('../../src/models', () => ({
  sequelize: {},
  BonfireOpportunity: { findByPk: jest.fn(), findAll: jest.fn() },
  Opportunity: { upsert: jest.fn() },
  OpportunityAttachment: { findOne: jest.fn(), create: jest.fn() },
}));

const { BonfireOpportunity, Opportunity } = require('../../src/models');
const fetcher = require('../../src/bonfire/attachmentFetcher.service');
const { syncBonfireToOpportunities } = require('../../src/bonfire/bonfireSync.service');

beforeEach(() => jest.clearAllMocks());

describe('attachment auto-fetch', () => {
  it('refuses a promoted state-portal bid with NOT_BONFIRE before launching a browser', async () => {
    BonfireOpportunity.findByPk.mockResolvedValue({
      id: 'uuid-1', source: 'sc_scbo', sourceUrl: 'https://scbo.sc.gov/online-edition?s=1',
    });
    await expect(fetcher.fetchOneBonfireOpp({ bonfireOpportunityId: 'uuid-1' }))
      .rejects.toMatchObject({ code: 'NOT_BONFIRE', message: expect.stringContaining('South Carolina SCBO') });
  });

  it('still reports NOT_FOUND for a missing row', async () => {
    BonfireOpportunity.findByPk.mockResolvedValue(null);
    await expect(fetcher.fetchOneBonfireOpp({ bonfireOpportunityId: 'nope' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('lets a Bonfire row through the guard (fails later only on the missing URL)', async () => {
    BonfireOpportunity.findByPk.mockResolvedValue({ id: 'uuid-2', source: 'bonfire', sourceUrl: null });
    await expect(fetcher.fetchOneBonfireOpp({ bonfireOpportunityId: 'uuid-2' }))
      .rejects.toMatchObject({ code: 'NO_SOURCE_URL' });
  });
});

describe('bonfire -> opportunities sync', () => {
  it('selects Bonfire rows only, so a promoted bid is never listed twice', async () => {
    BonfireOpportunity.findAll.mockResolvedValue([]);
    await syncBonfireToOpportunities();
    const { where } = BonfireOpportunity.findAll.mock.calls[0][0];
    expect(where.source).toBe('bonfire');
    expect(Opportunity.upsert).not.toHaveBeenCalled();
  });
});
