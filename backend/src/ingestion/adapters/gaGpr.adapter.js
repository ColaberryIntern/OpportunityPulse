// Georgia Procurement Registry (GPR) - every open bid from Georgia state
// agencies AND local governments (counties, cities, K-12), one public portal.
//
// HOW IT WORKS (no login, no API key):
//   1. POST /gpr/eventSearch - the DataTables endpoint behind the search page.
//      One call with length=1000 returns every OPEN event (~540 on 2026-11-05).
//      The list carries title, agency and dates but NO description.
//   2. Keep only events whose TITLE matches the service catalog.
//   3. GET /gpr/eventDetails for each kept event (paced) to add the
//      description, NIGP codes, buyer contact and attachment list.
//
// STATUS: registered DISABLED. The search endpoint does not answer our honest
// user agent, and we do not disguise it. Enable only once Georgia DOAS grants
// written access (directives/STATE_LOCAL_BID_SOURCES.md, admission rule 5).
//
// FAILURE BEHAVIOUR:
//   - List call fails after retries -> fetch() throws; the ingestion run is
//     marked failed and nothing is written (same as every other adapter).
//   - The endpoint answers HTTP 200 {data:null} when the parameter set is
//     incomplete; that is treated as a failure, never as "zero open bids".
//   - One detail page fails -> that event keeps its list fields only and the
//     run continues. A bad page never drops the other events.

const cheerio = require('cheerio');
const BaseAdapter = require('./base.adapter');
const logger = require('../../logging/logger');
const { fetchText, fetchJson, politeDelay, PortalHttpError } = require('./stateLocal/portalHttp');
const { toOpportunity, isRelevant, cleanText } = require('./stateLocal/stateBid');

const BASE_URL = 'https://ssl.doas.state.ga.us/gpr';
const SOURCE = 'ga_gpr';
const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_MAX_DETAILS = 80;
const DEFAULT_DELAY_MS = 1000;

// Every parameter the search page sends. Dropping responseType or the order
// pair makes the endpoint return HTTP 400 or {data:null}.
function searchBody({ start, length }) {
  return new URLSearchParams({
    draw: '1',
    start: String(start),
    length: String(length),
    responseType: 'ALL',
    eventStatus: 'OPEN',
    eventIdTitle: '',
    govType: 'ALL',
    govEntity: '',
    catType: 'ALL',
    eventProcessType: 'ALL',
    dateRangeType: '',
    rangeStartDate: '',
    rangeEndDate: '',
    isReset: 'false',
    persisted: 'false',
    refreshSearchData: 'true',
    'order[0][column]': '5',
    'order[0][dir]': 'asc',
  }).toString();
}

function detailUrl(rec) {
  const params = new URLSearchParams({
    eSourceNumber: rec.esourceNumberKey || rec.esourceNumber,
    sourceSystemType: rec.sourceId || 'gpr20',
  });
  return `${BASE_URL}/eventDetails?${params.toString()}`;
}

// *Sort fields are epoch ms in UTC; the *Str fields are Eastern wall-clock.
function epochToDate(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n) : null;
}

/** Pull the fields the list lacks out of an event detail page. */
function parseDetail(html) {
  const $ = cheerio.load(html);
  const nigp = [];
  $('table.nigp_table tr').each((_, tr) => {
    const cells = $(tr).find('td').map((__, td) => $(td).text().trim()).get();
    if (cells.length >= 2 && cells[0]) nigp.push({ code: cells[0], description: cells[1] });
  });
  const attachments = [];
  $('a.DetattachDownLink').each((_, a) => {
    const href = $(a).attr('href');
    if (href) attachments.push({ name: $(a).text().trim(), url: new URL(href, `${BASE_URL}/`).toString() });
  });
  const field = (header) => cleanText($(`div.td[data-header="${header}"]`).first().text(), 200);
  const contactBlock = $('p.alan-text').first();
  return {
    description: cleanText($('p.paragraph.description').first().text()),
    nigp,
    attachments,
    categoryType: field('Category Type:'),
    eventType: field('Event Type:'),
    contactName: cleanText(contactBlock.text(), 200),
    contactEmail: (contactBlock.find('a[href^="mailto:"]').attr('href') || '').replace(/^mailto:/i, '') || null,
  };
}

class GaGprAdapter extends BaseAdapter {
  constructor(dataSource) {
    super(dataSource);
    const config = dataSource.config || {};
    this.pageSize = config.pageSize || DEFAULT_PAGE_SIZE;
    this.maxDetails = config.maxDetails || DEFAULT_MAX_DETAILS;
    this.delayMs = config.delayMs != null ? config.delayMs : DEFAULT_DELAY_MS;
  }

  async fetchList() {
    const events = [];
    for (let start = 0; ; start += this.pageSize) {
      const page = await fetchJson(`${BASE_URL}/eventSearch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: searchBody({ start, length: this.pageSize }),
        label: SOURCE,
      });
      if (!page || !Array.isArray(page.data)) {
        throw new PortalHttpError(`${SOURCE}: search returned no data (${page && page.message})`, { errorClass: 'malformed' });
      }
      events.push(...page.data);
      const total = Number(page.recordsFiltered) || 0;
      if (page.data.length === 0 || events.length >= total) break;
      await politeDelay(this.delayMs);
    }
    return events;
  }

  async fetch() {
    const started = Date.now();
    const events = await this.fetchList();
    const relevant = events.filter((e) => e && e.title && isRelevant({ title: e.title }));

    const out = [];
    let detailFailures = 0;
    for (const [i, rec] of relevant.entries()) {
      const item = { list: rec, detail: null };
      if (i < this.maxDetails) {
        try {
          await politeDelay(this.delayMs);
          item.detail = parseDetail(await fetchText(detailUrl(rec), { label: SOURCE }));
        } catch (err) {
          detailFailures += 1;
          logger.warn(`${SOURCE}: detail fetch failed, keeping list fields`, {
            operation: `${SOURCE}.detail`, error_class: err.errorClass || err.name, esourceNumber: rec.esourceNumber,
          });
        }
      }
      out.push(item);
    }

    logger.info(`${SOURCE}: fetch complete`, {
      operation: `${SOURCE}.fetch`,
      status: detailFailures ? 'partial' : 'success',
      duration_ms: Date.now() - started,
      open_events: events.length,
      relevant: relevant.length,
      detail_failures: detailFailures,
    });
    return out;
  }

  transform(items) {
    return items.map(({ list: rec, detail }) => toOpportunity({
      source: SOURCE,
      sourceId: rec.esourceNumberKey || rec.esourceNumber,
      title: rec.title,
      agency: rec.agencyName,
      description: detail && detail.description,
      sourceUrl: detailUrl(rec),
      state: 'GA',
      postedAt: epochToDate(rec.postingDateSort),
      dueAt: epochToDate(rec.closingDateSort),
      solicitationNumber: rec.esourceNumber,
      naicsCode: null,
      extra: {
        governmentType: rec.governmentType || null,
        bidProcessType: rec.bidProcessType || null,
        sourceSystemType: rec.sourceId || null,
        closingDateLocal: rec.closingDateStr || null,
        nigp: detail ? detail.nigp : [],
        attachments: detail ? detail.attachments : [],
        categoryType: detail ? detail.categoryType : null,
        contactName: detail ? detail.contactName : null,
        contactEmail: detail ? detail.contactEmail : null,
      },
    }));
  }
}

module.exports = GaGprAdapter;
module.exports.parseDetail = parseDetail;
module.exports.searchBody = searchBody;
