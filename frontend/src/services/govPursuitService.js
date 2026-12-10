// Gov pursuit bridge client: pursue a SAM.gov / SBIR / state-portal bid from
// its opportunity page. The backend copies it into the Bonfire pursuit flow and
// returns the pursuit row id used by the Submission Readiness page.

import api from './api';

// Mirrors backend/src/bonfire/portalSource.js PURSUABLE_SOURCES.
export const PURSUABLE_SOURCES = ['sam_gov', 'sam_gov_scraper', 'sbir_gov', 'ga_gpr', 'sc_sceis', 'sc_scbo'];

export const PORTAL_LABELS = {
  bonfire: 'Bonfire',
  sam_gov: 'SAM.gov',
  sam_gov_scraper: 'SAM.gov',
  sbir_gov: 'SBIR.gov',
  sc_sceis: 'South Carolina SCEIS',
  sc_scbo: 'South Carolina SCBO',
  ga_gpr: 'Georgia Procurement Registry',
};

export function portalLabel(source) {
  return PORTAL_LABELS[source] || source || 'the issuing portal';
}

export function isPursuable(opportunity) {
  return Boolean(opportunity)
    && opportunity.type === 'gov_contract'
    && PURSUABLE_SOURCES.includes(opportunity.source);
}

export async function getGovPursuit(opportunityId) {
  const res = await api.get(`/bonfire/gov-bids/${encodeURIComponent(opportunityId)}/pursuit`);
  return res.data?.data || null;
}

export async function pursueGovBid(opportunityId) {
  const res = await api.post(`/bonfire/gov-bids/${encodeURIComponent(opportunityId)}/pursue`);
  return res.data?.data || null;
}

export function workspacePath(bonfireOpportunityId) {
  return `/admin/bonfire/${encodeURIComponent(bonfireOpportunityId)}/submission-readiness`;
}
