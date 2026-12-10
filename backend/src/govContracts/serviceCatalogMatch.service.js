// Service-catalog match - does a solicitation describe work Colaberry sells?
//
// Used two ways:
//   1. As the RELEVANCE GATE for state/local portal adapters. Those portals list
//      every bid the state issues (paving, janitorial, HVAC...). An adapter keeps
//      a record only when matchServices(...).relevant is true.
//   2. As an ALIGNMENT SIGNAL for govContractScoring. State/local bids carry no
//      NAICS code and rarely use the AI vocabulary the federal scorer was tuned
//      on, so without this every state bid scored ~25 and fell below the digest
//      floor. The adapter stores the result on source_data.serviceMatch; the
//      scorer reads it from there. SAM.gov rows never carry it, so federal
//      scoring is unchanged.
//
// Pure and deterministic: no I/O, no LLM. Same text in = same match out.
//
// STRONG vs WEAK terms. A catalog keyword that is specific to our work
// ("staff augmentation", "data warehouse") is STRONG: one hit is enough to
// call the bid relevant. A keyword that is common in unrelated bids ("training",
// "pilot", "consulting", "reporting") is WEAK: it raises the score of a bid that
// is already relevant but never makes one relevant on its own. Without this
// split, "Firefighter Training Academy" and "Managed Print Services" matched.

const { SERVICE_CATALOG, SUPPLEMENTAL_TERMS } = require('../config/serviceCatalog');

const WEAK_TERMS = new Set([
  'training', 'pilot', 'prototype', 'evaluation', 'roadmap', 'advisory',
  'consulting', 'reporting', 'recruiting', 'internship', 'apprenticeship',
  'orchestration', 'managed services', 'subject matter expert',
  'technical leadership', 'embedded team', 'past performance',
  'government contracting', 'workforce development', 'professional development',
  'curriculum development', 'e-learning', 'instructor-led training',
  'corporate training', 'certification preparation', 'upskilling', 'reskilling',
  'talent acquisition', 'direct placement', 'feasibility study',
  'opportunity analysis', 'roi analysis', 'records management', 'modernization',
  'migration', 'technical support', 'evaluation', 'python',
]);

const STRONG_POINTS = 45;
const WEAK_POINTS = 10;

// Lowercase, turn every non-alphanumeric run into one space, pad both ends, so
// whole-word matching is a plain substring test on " term ".
function normalize(text) {
  return ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
}

// One entry per distinct normalized term, remembering every service that
// lists it. Built once at load; the catalog is static config.
function buildTermIndex() {
  const index = new Map();
  const add = (serviceId, term) => {
    const key = normalize(term).trim();
    if (!key) return;
    if (!index.has(key)) {
      index.set(key, { term: key, weak: WEAK_TERMS.has(String(term).trim().toLowerCase()), serviceIds: new Set() });
    }
    index.get(key).serviceIds.add(serviceId);
  };
  for (const svc of SERVICE_CATALOG) for (const t of svc.keywords) add(svc.id, t);
  for (const [serviceId, terms] of Object.entries(SUPPLEMENTAL_TERMS)) for (const t of terms) add(serviceId, t);
  // Longest first, so "data engineering staffing" consumes its words before
  // "data engineering" can count them again.
  return [...index.values()].sort((a, b) => b.term.length - a.term.length);
}

const TERM_INDEX = buildTermIndex();
const SERVICES_BY_ID = new Map(SERVICE_CATALOG.map((s) => [s.id, s]));

// Singular/plural tolerance: "dashboard" should hit "dashboards" and the
// reverse, without a stemmer.
function variants(term) {
  const out = [term];
  if (term.endsWith('s')) out.push(term.slice(0, -1));
  else out.push(`${term}s`);
  return out;
}

/**
 * Match a solicitation's text against the service catalog.
 *
 * @param {{title?: string, description?: string}} input
 * @returns {{
 *   relevant: boolean, score: number,
 *   strongHits: string[], weakHits: string[],
 *   services: Array<{id: string, name: string, category: string, score: number, terms: string[]}>,
 *   topServiceId: string|null, inferredNaics: string|null
 * }}
 */
function matchServices({ title, description } = {}) {
  let hay = normalize(`${title || ''} ${description || ''}`);
  const strongHits = [];
  const weakHits = [];
  const perService = new Map();

  for (const entry of TERM_INDEX) {
    for (const v of variants(entry.term)) {
      const needle = ` ${v} `;
      if (!hay.includes(needle)) continue;
      // Mask the matched words (keep the padding spaces) so a shorter term
      // inside them cannot score the same words twice.
      hay = hay.split(needle).join(` ${'#'.repeat(v.length)} `);
      (entry.weak ? weakHits : strongHits).push(entry.term);
      const pts = entry.weak ? WEAK_POINTS : STRONG_POINTS;
      for (const id of entry.serviceIds) {
        const cur = perService.get(id) || { score: 0, terms: [] };
        cur.score += pts;
        cur.terms.push(entry.term);
        perService.set(id, cur);
      }
      break;
    }
  }

  const services = [...perService.entries()]
    .map(([id, s]) => {
      const svc = SERVICES_BY_ID.get(id);
      return { id, name: svc.name, category: svc.category, score: Math.min(100, s.score), terms: s.terms };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const score = Math.min(100, strongHits.length * STRONG_POINTS + weakHits.length * WEAK_POINTS);
  const top = services[0] || null;

  return {
    relevant: strongHits.length > 0,
    score,
    strongHits,
    weakHits,
    services,
    topServiceId: top ? top.id : null,
    // The first NAICS listed on the best-matching service. An INFERENCE, not a
    // buyer-published code: stored under its own key so nothing mistakes it
    // for source_data.naicsCode.
    inferredNaics: top ? SERVICES_BY_ID.get(top.id).naics[0] : null,
  };
}

module.exports = { matchServices, normalize, WEAK_TERMS, STRONG_POINTS, WEAK_POINTS };
