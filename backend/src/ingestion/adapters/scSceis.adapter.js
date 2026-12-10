// South Carolina SCEIS solicitation search - open solicitations from state
// agencies (Materials Management Office, DTO/ITMO, DHHS, PEBA...). This is the
// system of record for SC state term contracts: IT staff augmentation, IT
// professional services, Medicaid data consulting.
//
// HOW IT WORKS (no login, no API key):
//   1. POST solicitationSearch.do with searchStatus=O. Page 1 (15 rows) comes
//      back with "N solicitations found" and a JSESSIONID cookie.
//   2. GET solicitationSearch.do?d-49653-p=2..last WITH that cookie. Without
//      it, later pages come back empty: paging lives in the server session.
//   3. Keep rows whose title matches the service catalog.
// The detail page repeats the same short title (no description), so it is not
// fetched; its URL is the public link for the bid.
//
// FAILURE BEHAVIOUR:
//   - Page 1 fails after retries, or has no result banner -> fetch() throws.
//   - A later page fails or comes back empty -> rows already read are kept,
//     the run logs status=partial with how many were missed. Upserts are by
//     solicitation number, so the next run fills the gap.

const cheerio = require('cheerio');
const BaseAdapter = require('./base.adapter');
const logger = require('../../logging/logger');
const { fetchText, politeDelay, PortalHttpError } = require('./stateLocal/portalHttp');
const { toOpportunity, isRelevant, cleanText, zonedTimeToUtc } = require('./stateLocal/stateBid');

const BASE_URL = 'https://apps.sceis.sc.gov/SCSolicitationWeb';
const SOURCE = 'sc_sceis';
const PAGE_SIZE = 15; // fixed server-side; searchLimit does not change it
const DEFAULT_MAX_PAGES = 30;
const DEFAULT_DELAY_MS = 1000;

const SEARCH_BODY = 'searchNumber=&searchName=&searchGroup=&searchStatus=O&btnSearch=Search&searchLimit=';

// "20270108 110000" (hidden sort value) -> UTC, read as Eastern.
function parseOpening(value) {
  const m = String(value || '').match(/^(\d{4})(\d{2})(\d{2}) (\d{2})(\d{2})/);
  if (!m) return null;
  return zonedTimeToUtc({
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4]), minute: Number(m[5]),
  });
}

/** Parse one result page: rows plus the total the banner reports. */
function parseListPage(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('table.solicitationSearchList tbody tr').each((_, tr) => {
    const number = cleanText($(tr).find('td.solicitNumber').text(), 20);
    if (!number) return;
    const openingCell = $(tr).find('td.openingDate');
    const hidden = (openingCell.html() || '').match(/value="(\d{8} \d{6})"/);
    rows.push({
      number,
      title: cleanText($(tr).find('td.solicitName').text(), 200),
      agency: cleanText($(tr).find('td.group').text(), 200),
      openingText: cleanText(openingCell.text(), 40),
      openingValue: hidden ? hidden[1] : null,
    });
  });
  const banner = $('body').text().match(/([\d,]+) solicitations? found/i);
  return { rows, total: banner ? Number(banner[1].replace(/,/g, '')) : null };
}

function detailUrl(number) {
  return `${BASE_URL}/contractSearch.do?solicitnumber=${encodeURIComponent(number)}`;
}

class ScSceisAdapter extends BaseAdapter {
  constructor(dataSource) {
    super(dataSource);
    const config = dataSource.config || {};
    this.maxPages = config.maxPages || DEFAULT_MAX_PAGES;
    this.delayMs = config.delayMs != null ? config.delayMs : DEFAULT_DELAY_MS;
  }

  async fetch() {
    const started = Date.now();
    const cookieJar = { cookie: '' };
    const first = parseListPage(await fetchText(`${BASE_URL}/solicitationSearch.do`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: SEARCH_BODY,
      label: SOURCE,
      cookieJar,
    }));
    if (first.total == null) {
      throw new PortalHttpError(`${SOURCE}: search page had no result banner`, { errorClass: 'malformed' });
    }

    const byNumber = new Map(first.rows.map((r) => [r.number, r]));
    const pages = Math.min(this.maxPages, Math.ceil(first.total / PAGE_SIZE));
    for (let p = 2; p <= pages; p += 1) {
      try {
        await politeDelay(this.delayMs);
        const page = parseListPage(await fetchText(`${BASE_URL}/solicitationSearch.do?d-49653-p=${p}`, {
          label: SOURCE, cookieJar,
        }));
        if (page.rows.length === 0) break; // session lost; keep what we have
        for (const r of page.rows) byNumber.set(r.number, r);
      } catch (err) {
        logger.warn(`${SOURCE}: page ${p} failed`, { operation: `${SOURCE}.page`, error_class: err.errorClass || err.name });
        break;
      }
    }

    const all = [...byNumber.values()];
    const relevant = all.filter((r) => isRelevant({ title: r.title }));
    logger.info(`${SOURCE}: fetch complete`, {
      operation: `${SOURCE}.fetch`,
      status: all.length < first.total ? 'partial' : 'success',
      duration_ms: Date.now() - started,
      open_total: first.total,
      read: all.length,
      relevant: relevant.length,
    });
    return relevant;
  }

  transform(rows) {
    return rows.map((r) => toOpportunity({
      source: SOURCE,
      sourceId: r.number,
      title: r.title,
      agency: r.agency,
      description: null,
      sourceUrl: detailUrl(r.number),
      state: 'SC',
      postedAt: null, // SCEIS publishes no issue date
      dueAt: parseOpening(r.openingValue),
      solicitationNumber: r.number,
      naicsCode: null,
      extra: { openingDateLocal: r.openingText },
    }));
  }
}

module.exports = ScSceisAdapter;
module.exports.parseListPage = parseListPage;
module.exports.parseOpening = parseOpening;
