// South Carolina state/local bid adapters (SCEIS + SCBO) and the shared
// StateBid helpers. Network is mocked: portalHttp.fetchText returns inline
// fixtures shaped like the live portal markup the parsers target.

jest.mock('../../src/ingestion/adapters/stateLocal/portalHttp', () => {
  const actual = jest.requireActual('../../src/ingestion/adapters/stateLocal/portalHttp');
  return { ...actual, fetchText: jest.fn(), politeDelay: jest.fn(async () => undefined) };
});

const { fetchText } = require('../../src/ingestion/adapters/stateLocal/portalHttp');
const ScSceisAdapter = require('../../src/ingestion/adapters/scSceis.adapter');
const ScScboAdapter = require('../../src/ingestion/adapters/scScbo.adapter');
const { toOpportunity, zonedTimeToUtc, cleanText } = require('../../src/ingestion/adapters/stateLocal/stateBid');
const { GOV_BID_SOURCES, STATE_LOCAL_BID_SOURCES } = require('../../src/config/constants');

// ---- fixtures ------------------------------------------------------------

function sceisRow(number, title, agency = 'Materials Management Office', opening = '20270108 110000') {
  return `<tr>
    <td class="solicitNumber">${number}</td>
    <td class="solicitName">${title}</td>
    <td class="group">${agency}</td>
    <td class="openingDate"><input type="hidden" value="${opening}"/>01/08/2027 11:00 AM</td>
  </tr>`;
}

function sceisPage(rows, total) {
  return `<html><body><p>${total} solicitations found</p>
    <table class="solicitationSearchList"><tbody>${rows.join('')}</tbody></table></body></html>`;
}

function scboAd({ adId, title, number, agency, description = '', published = 'December 1, 2026', due = 'December 30, 2026 - 2:00pm' }) {
  const item = (label, value) => `<div class="adata_itm"><b>${label}:</b></div><div class="adata_itm">${value}</div>`;
  return item('Ad Title', title)
    + item('Solicitation #', number)
    + item('Purchasing Agent/Entity', agency)
    + item('Description', description)
    + item('Ad Publish Date', published)
    + item('Bid/Submittal Due Date', due)
    + item('Buyer Email', 'buyer@example.gov')
    + `<a href="/printad?a=${adId}">Print</a>`;
}

beforeEach(() => {
  jest.clearAllMocks();
  fetchText.mockReset(); // drop queued once-responses between tests
});

// ---- shared helpers --------------------------------------------------------

describe('stateBid helpers', () => {
  it('converts Eastern wall-clock time to UTC across DST', () => {
    expect(zonedTimeToUtc({ year: 2026, month: 11, day: 24, hour: 11 }).toISOString()).toBe('2026-11-24T16:00:00.000Z');
    expect(zonedTimeToUtc({ year: 2026, month: 7, day: 1, hour: 11 }).toISOString()).toBe('2026-07-01T15:00:00.000Z');
  });

  it('returns null for non-numeric date parts instead of an invalid Date', () => {
    expect(zonedTimeToUtc({ year: NaN, month: 1, day: 1 })).toBeNull();
  });

  it('cleans whitespace and caps length', () => {
    expect(cleanText('  a \n\t b  ')).toBe('a b');
    expect(cleanText('x'.repeat(50), 10)).toHaveLength(10);
    expect(cleanText('   ')).toBeNull();
    expect(cleanText(null)).toBeNull();
  });

  it('builds a GOV_CONTRACT opportunity with a service match and no invented NAICS', () => {
    const out = toOpportunity({
      source: 'sc_sceis', sourceId: '5400012345', title: 'IT Staff Augmentation Services',
      agency: 'DTO', description: null, sourceUrl: 'https://example.gov/1', state: 'SC',
      postedAt: null, dueAt: null, solicitationNumber: '5400012345', naicsCode: null, extra: {},
    });
    expect(out.type).toBe('gov_contract');
    expect(out.sourceData.naicsCode).toBeNull();
    expect(out.sourceData.serviceMatch.services[0].id).toBe('staff_augmentation');
    expect(out.tags).toEqual(expect.arrayContaining(['state:SC', 'sol:5400012345']));
    expect(out.description).toBe('DTO - IT Staff Augmentation Services');
  });

  it('registers every state source as a biddable gov source', () => {
    for (const s of STATE_LOCAL_BID_SOURCES) expect(GOV_BID_SOURCES).toContain(s);
    expect(GOV_BID_SOURCES).not.toContain('usa_spending');
  });
});

// ---- SCEIS -----------------------------------------------------------------

describe('ScSceisAdapter', () => {
  it('parses rows and the result banner', () => {
    const page = ScSceisAdapter.parseListPage(sceisPage([sceisRow('5400011111', 'Data Warehouse Modernization')], '1,234'));
    expect(page.total).toBe(1234);
    expect(page.rows[0]).toMatchObject({ number: '5400011111', openingValue: '20270108 110000' });
  });

  it('reads the hidden opening value as Eastern time', () => {
    expect(ScSceisAdapter.parseOpening('20270108 110000').toISOString()).toBe('2027-01-08T16:00:00.000Z');
    expect(ScSceisAdapter.parseOpening('garbage')).toBeNull();
  });

  it('pages with the session cookie, keeps only catalog-relevant rows', async () => {
    fetchText
      .mockResolvedValueOnce(sceisPage([
        sceisRow('5400011111', 'Business Intelligence and Data Warehouse Modernization'),
        sceisRow('5400022222', 'Road Salt Supply'),
      ], 20)) // 20 open at 15 per page = 2 pages
      .mockResolvedValueOnce(sceisPage([sceisRow('5400033333', 'IT Staff Augmentation Services')], 20));

    const adapter = new ScSceisAdapter({ config: { delayMs: 0 } });
    const rows = await adapter.fetch();

    expect(rows.map((r) => r.number).sort()).toEqual(['5400011111', '5400033333']);
    const [, secondCall] = fetchText.mock.calls;
    expect(secondCall[0]).toContain('d-49653-p=2');
    expect(secondCall[1].cookieJar).toBe(fetchText.mock.calls[0][1].cookieJar); // same session
    const opps = adapter.transform(rows);
    expect(opps[0]).toMatchObject({ source: 'sc_sceis', location: 'SC', type: 'gov_contract' });
    expect(opps[0].sourceUrl).toContain('solicitnumber=5400011111');
  });

  it('keeps rows already read when a later page fails (partial, not lost)', async () => {
    fetchText
      .mockResolvedValueOnce(sceisPage([sceisRow('5400011111', 'IT Staff Augmentation Services')], 30))
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { errorClass: 'server' }));
    const rows = await new ScSceisAdapter({ config: { delayMs: 0 } }).fetch();
    expect(rows).toHaveLength(1);
  });

  it('fails the run when page 1 has no result banner (layout changed)', async () => {
    fetchText.mockResolvedValueOnce('<html><body>Maintenance</body></html>');
    await expect(new ScSceisAdapter({ config: {} }).fetch()).rejects.toMatchObject({ errorClass: 'malformed' });
  });

  it('respects maxPages', async () => {
    fetchText.mockResolvedValue(sceisPage([sceisRow('5400011111', 'IT Staff Augmentation Services')], 900));
    await new ScSceisAdapter({ config: { maxPages: 2, delayMs: 0 } }).fetch();
    expect(fetchText).toHaveBeenCalledTimes(2);
  });
});

// ---- SCBO ------------------------------------------------------------------

describe('ScScboAdapter', () => {
  it('parses ad fields and the print-ad id', () => {
    const ads = ScScboAdapter.parseAds(scboAd({ adId: 77, title: 'BI Modernization', number: 'RFP-26-17', agency: 'Clemson University' }));
    expect(ads).toHaveLength(1);
    expect(ads[0].adId).toBe('77');
    expect(ads[0].fields['Solicitation #']).toBe('RFP-26-17');
    expect(ads[0].fields['Purchasing Agent/Entity']).toBe('Clemson University');
  });

  it('parses SCBO dates as Eastern, with and without a time', () => {
    expect(ScScboAdapter.parseScboDate('November 24, 2026 - 11:00am').toISOString()).toBe('2026-11-24T16:00:00.000Z');
    expect(ScScboAdapter.parseScboDate('November 24, 2026 - 12:30pm').toISOString()).toBe('2026-11-24T17:30:00.000Z');
    expect(ScScboAdapter.parseScboDate('October 9, 2026').toISOString()).toBe('2026-10-09T04:00:00.000Z');
    expect(ScScboAdapter.parseScboDate('Smarch 1, 2026')).toBeNull();
  });

  it('dedupes a re-posted edit to one row (latest publish wins) and skips SCEIS numbers', async () => {
    const html = [
      scboAd({ adId: 1, title: 'Business Intelligence Modernization', number: 'RFP-26-17', agency: 'Clemson University', published: 'December 1, 2026' }),
      scboAd({ adId: 2, title: 'Business Intelligence Modernization (Amended)', number: 'RFP-26-17', agency: 'Clemson University', published: 'December 3, 2026', due: 'January 15, 2027 - 2:00pm' }),
      scboAd({ adId: 3, title: 'IT Staff Augmentation Services', number: '5400099999', agency: 'DTO' }),
      scboAd({ adId: 4, title: 'Janitorial Services', number: 'IFB-9', agency: 'City of Columbia' }),
    ].join('');
    fetchText.mockResolvedValue(html);

    const adapter = new ScScboAdapter({ config: { categories: [7], delayMs: 0, now: '2026-12-09T15:00:00Z' } });
    const ads = await adapter.fetch();

    expect(ads).toHaveLength(1);
    expect(ads[0].adId).toBe('2');
    expect(fetchText.mock.calls[0][0]).toContain('c=7-2026-12-09');
    const [opp] = adapter.transform(ads);
    expect(opp.sourceId).toBe('clemson university|rfp-26-17');
    expect(opp.expiresAt.toISOString()).toBe('2027-01-15T19:00:00.000Z');
    expect(opp.sourceData.contactEmail).toBe('buyer@example.gov');
  });

  it('falls back to the ad id when the solicitation number is a placeholder', () => {
    const [ad] = ScScboAdapter.parseAds(scboAd({ adId: 9, title: 'Data Analytics Services', number: 'N/A', agency: 'Horry County' }));
    const [opp] = new ScScboAdapter({ config: {} }).transform([ad]);
    expect(opp.sourceId).toBe('ad:9');
  });

  it('survives one failed category, fails only when every category fails', async () => {
    fetchText
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { errorClass: 'timeout' }))
      .mockResolvedValueOnce(scboAd({ adId: 5, title: 'Data Warehouse Modernization', number: 'RFP-1', agency: 'USC' }));
    const ok = await new ScScboAdapter({ config: { categories: [7, 4], delayMs: 0 } }).fetch();
    expect(ok).toHaveLength(1);

    fetchText.mockReset();
    fetchText.mockRejectedValue(Object.assign(new Error('down'), { errorClass: 'server' }));
    await expect(new ScScboAdapter({ config: { categories: [7, 4], delayMs: 0 } }).fetch())
      .rejects.toThrow(/every category failed/);
  });

  it('computes the edition date in Eastern time, not UTC', () => {
    // 02:00 UTC on Dec 10 is still Dec 9 in South Carolina.
    expect(ScScboAdapter.easternDate(new Date('2026-12-10T02:00:00Z'))).toBe('2026-12-09');
  });
});
