// South Carolina Business Opportunities (SCBO) - the state's daily procurement
// publication. Unlike SCEIS it carries universities (USC, Clemson, Coastal
// Carolina...), cities, counties and school districts, with buyer contact and
// a description on every ad.
//
// HOW IT WORKS (no login, no API key):
//   GET /online-edition?c=<categoryId>-<YYYY-MM-DD> lists every ad in that
//   category still due on or after the date, full detail inline, no paging.
//   Default categories: 7 Information Technology, 4 Consultant/Professional,
//   11 Services. Keep ads that match the service catalog.
//
// POLITENESS: scbo.sc.gov/robots.txt sets Crawl-delay: 10 and allows
// /online-edition. Requests are spaced 10s apart (3 categories ~ 30s a run).
//
// DEDUPE: an edited ad is re-posted as a NEW ad id with the same solicitation
// number. sourceId is therefore agency + solicitation number when the number is
// real, so an edit updates the existing row instead of adding a second one.
// Ads whose number is a SCEIS solicitation (54000xxxxx) are skipped: the
// sc_sceis adapter carries those, and SCEIS has the amended dates.
//
// FAILURE BEHAVIOUR: one category failing is logged and skipped; the others
// still ingest. Every category failing throws, so the run is marked failed.

const cheerio = require('cheerio');
const BaseAdapter = require('./base.adapter');
const logger = require('../../logging/logger');
const { fetchText, politeDelay, PortalHttpError } = require('./stateLocal/portalHttp');
const { toOpportunity, isRelevant, cleanText, zonedTimeToUtc } = require('./stateLocal/stateBid');

const BASE_URL = 'https://scbo.sc.gov';
const SOURCE = 'sc_scbo';
const DEFAULT_CATEGORIES = [7, 4, 11];
const DEFAULT_DELAY_MS = 10000;
const SCEIS_NUMBER_RE = /^54000\d{5}$/;
const PLACEHOLDER_NUMBER_RE = /^(n\/?a|none|tbd|rfi|rfp|rfq|ifb|-+)$/i;

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

// "November 24, 2026 - 11:00am" or "October 9, 2026" -> UTC, read as Eastern.
function parseScboDate(text) {
  const m = String(text || '').match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})(?:\s*-\s*(\d{1,2}):(\d{2})\s*([ap]m)?)?/i);
  if (!m || !MONTHS[m[1].toLowerCase()]) return null;
  let hour = m[4] ? Number(m[4]) : 0;
  const ampm = (m[6] || '').toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  return zonedTimeToUtc({
    year: Number(m[3]), month: MONTHS[m[1].toLowerCase()], day: Number(m[2]), hour, minute: m[5] ? Number(m[5]) : 0,
  });
}

/** Today's date in Eastern time, YYYY-MM-DD (the edition date SCBO expects). */
function easternDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
}

/** Split a category page into ads, each a {label: value} map plus links. */
function parseAds(html) {
  const chunks = String(html).split('<b>Ad Title:</b>').slice(1);
  return chunks.map((chunk) => {
    // Each chunk opens with the "</div>" that closed the label cell we split
    // on; drop it so the title value stays a sibling of the rebuilt label.
    const body = chunk.replace(/^\s*<\/div>/, '');
    const $ = cheerio.load(`<div><div class="adata_itm"><b>Ad Title:</b></div>${body}</div>`);
    const fields = {};
    $('b').each((_, b) => {
      const label = $(b).text().replace(/:\s*$/, '').trim();
      if (!label || fields[label] !== undefined) return;
      const value = $(b).closest('.adata_itm').next('.adata_itm');
      fields[label] = cleanText(value.text(), 4000);
      if (label === 'Full Details / Download') fields[label] = value.find('a').attr('href') || fields[label];
    });
    const printHref = $('a[href*="printad?a="]').attr('href') || '';
    const adId = (printHref.match(/printad\?a=(\d+)/) || [])[1] || null;
    return { adId, fields };
  }).filter((ad) => ad.adId && ad.fields['Ad Title']);
}

function realNumber(n) {
  const v = cleanText(n, 100);
  return v && v.length >= 4 && !PLACEHOLDER_NUMBER_RE.test(v) ? v : null;
}

function sourceIdFor(ad) {
  const number = realNumber(ad.fields['Solicitation #']);
  const agency = cleanText(ad.fields['Purchasing Agent/Entity'], 200);
  return number && agency ? `${agency.toLowerCase()}|${number.toLowerCase()}` : `ad:${ad.adId}`;
}

class ScScboAdapter extends BaseAdapter {
  constructor(dataSource) {
    super(dataSource);
    const config = dataSource.config || {};
    this.categories = config.categories || DEFAULT_CATEGORIES;
    this.delayMs = config.delayMs != null ? config.delayMs : DEFAULT_DELAY_MS;
    this.now = config.now ? new Date(config.now) : null; // tests pin the edition date
  }

  async fetch() {
    const started = Date.now();
    const date = easternDate(this.now || new Date());
    const ads = [];
    let failures = 0;
    for (const [i, cat] of this.categories.entries()) {
      try {
        if (i > 0) await politeDelay(this.delayMs);
        const html = await fetchText(`${BASE_URL}/online-edition?c=${cat}-${date}`, { label: SOURCE });
        for (const ad of parseAds(html)) ads.push({ ...ad, categoryId: cat });
      } catch (err) {
        failures += 1;
        logger.warn(`${SOURCE}: category ${cat} failed`, { operation: `${SOURCE}.category`, error_class: err.errorClass || err.name });
      }
    }
    if (failures === this.categories.length) {
      throw new PortalHttpError(`${SOURCE}: every category failed`, { errorClass: 'network' });
    }

    // Latest publish date wins when an edit re-posted the same solicitation.
    const byKey = new Map();
    for (const ad of ads) {
      if (SCEIS_NUMBER_RE.test(realNumber(ad.fields['Solicitation #']) || '')) continue;
      if (!isRelevant({ title: ad.fields['Ad Title'], description: ad.fields.Description })) continue;
      const key = sourceIdFor(ad);
      const prev = byKey.get(key);
      const published = parseScboDate(ad.fields['Ad Publish Date']);
      if (!prev || (published && (!prev.published || published > prev.published))) {
        byKey.set(key, { ...ad, key, published });
      }
    }
    const relevant = [...byKey.values()];

    logger.info(`${SOURCE}: fetch complete`, {
      operation: `${SOURCE}.fetch`,
      status: failures ? 'partial' : 'success',
      duration_ms: Date.now() - started,
      ads: ads.length,
      relevant: relevant.length,
      category_failures: failures,
    });
    return relevant;
  }

  transform(ads) {
    return ads.map((ad) => {
      const f = ad.fields;
      return toOpportunity({
        source: SOURCE,
        sourceId: ad.key || sourceIdFor(ad),
        title: f['Ad Title'],
        agency: f['Purchasing Agent/Entity'],
        description: f.Description,
        sourceUrl: `${BASE_URL}/online-edition?s=${ad.adId}`,
        state: 'SC',
        postedAt: ad.published || parseScboDate(f['Ad Publish Date']),
        dueAt: parseScboDate(f['Bid/Submittal Due Date']),
        solicitationNumber: realNumber(f['Solicitation #']),
        naicsCode: null,
        extra: {
          adId: ad.adId,
          categoryId: ad.categoryId || null,
          dueDateLocal: f['Bid/Submittal Due Date'] || null,
          contactName: f['Direct Inquiries To'] || null,
          contactEmail: f['Buyer Email'] || null,
          contactPhone: f['Buyer Phone#'] || null,
          preBid: f['Pre-Bid Information'] || null,
          fullDetailsUrl: f['Full Details / Download'] || null,
        },
      });
    });
  }
}

module.exports = ScScboAdapter;
module.exports.parseAds = parseAds;
module.exports.parseScboDate = parseScboDate;
module.exports.easternDate = easternDate;
