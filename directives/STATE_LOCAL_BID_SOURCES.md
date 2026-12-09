# DIR-013: State/Local Bid Sources and the Gov Pursuit Bridge

## Status
Active

## Last Updated
2026-12-09

## Owner
Ali Muwwakkil (DRI). Implemented by Claude Code sessions managed from the Enterprise repo.

## Goal
Ingest open state and local government solicitations that match the Colaberry service catalog, and let any open gov bid (federal or state) be pursued through the same flow as a Bonfire bid: pursue, RFP upload, deep vet, readiness, submission package.

## Context
Bonfire covers only the agencies that use Bonfire. Many state agencies, universities, cities and counties post on their own portals, and buyers there describe our work as "IT staff augmentation" or "data warehouse", not "AI". Before this directive those bids never reached OP, and SAM.gov bids could be scored but not pursued, because the pursuit flow only accepted rows in `bonfire_opportunities`.

This directive replaces the laptop-only draft of the same name written on 2026-11-05. That draft never reached the repository. The admission rules below restate the decisions it recorded.

## Admission rules for a new portal
A portal becomes an ingestion source only if all five hold:
1. Its solicitations are publicly listed without logging in.
2. It allows automated access: robots.txt permits the path, and any `Crawl-delay` is honored (SCBO sets 10 seconds).
3. Requests are paced and bounded: explicit timeout, capped retries with backoff, and a delay between pages (`stateLocal/portalHttp.js`).
4. Records are filtered to service-catalog matches (`serviceCatalogMatch.service.js`) before they are stored. We do not mirror a state's whole procurement feed.
5. **We identify ourselves honestly.** OP sends its own user agent (`OpportunityPulse/1.0`). If a portal blocks that (403, a bot challenge, or HTML where an API is expected), the source stays disabled until the portal grants written access or publishes a sanctioned feed. We never present a browser user agent, rotate IPs, or route requests through another machine to get past a block.

## Sources
| Source | Portal | Status | Notes |
|---|---|---|---|
| `sc_sceis` | South Carolina SCEIS solicitation search | Enabled | State agencies. Session-cookie paging, 15 rows per page, capped at 30 pages. |
| `sc_scbo` | South Carolina Business Opportunities | Enabled | Universities, cities, counties. Three categories, 10-second spacing. |
| `ga_gpr` | Georgia Procurement Registry | **Disabled** | Answers our honest user agent with HTML instead of JSON. Rule 5. |
| Cal eProcure | California | **Not built** | Returned HTTP 403 to automated requests on 2026-12-09. Rule 5. |
| SamSearch | (reseller of SAM.gov) | **Rejected** | Duplicates `sam_gov`, which OP already ingests directly, and blocks automated access. |
| Starbridge | (commercial aggregator) | **On hold** | Terms of use could not be read (404) on 2026-12-09. Use it to find agencies, then ingest the agency's own portal. |

Adding a source means: an adapter in `backend/src/ingestion/adapters/`, a `case` in `ingestion.service.js`, its name in `STATE_LOCAL_BID_SOURCES` (`config/constants.js`), a `data_sources` row via migration, a label in `bonfire/portalSource.js` and `frontend/src/services/govPursuitService.js`, and parser tests.

## Inputs
- Daily ingestion runs per `data_sources` row (`type='scraper'`, `schedule='daily'`).
- Admin clicks **Pursue this bid** on a gov contract's detail page.

## Outputs
- `opportunities` rows, `type='gov_contract'`, `source=<portal>`, carrying `source_data.serviceMatch`. They are scored by `govContractScoring` and appear in the digest's Top Gov Contracts.
- On pursue: one `bonfire_opportunities` row with `source=<portal>`, `origin_opportunity_id=<opportunities.id>` and `external_id='gov:<source>:<source_id>'`, moved to `pursuit_status='pursuing'`.
- API: `GET /api/v1/bonfire/gov-bids/:opportunityId/pursuit` and `POST /api/v1/bonfire/gov-bids/:opportunityId/pursue` (admin). Both sit behind `BONFIRE_ENGINE_ENABLED`.

## Edge Cases
1. Pursuing the same bid twice: the same row is reused, and pursuing an already-pursuing row is a no-op.
2. Two first-time pursues at the same moment: the unique `external_id` index rejects one, and the loser reads the winner's row.
3. A re-pursue after the portal amended the due date: title, deadline and link are refreshed. Pursuit state, uploads and AI output are never touched.
4. Pursuing a bid already marked submitted: 409 from the pursuit state machine.
5. Non-bid rows (`usa_spending` awards, jobs, grants, Bonfire rows): 422 `NOT_ELIGIBLE`.
6. SCBO re-posts an edited ad under a new ad id: deduped on agency + solicitation number, and the latest publish date wins.
7. SCBO ads carrying a SCEIS number (`54000xxxxx`) are skipped there and ingested from SCEIS.
8. A later SCEIS page fails: rows already read are kept, the run logs `partial`, and the next run fills the gap.

## Safety Constraints
- A promoted row is never copied back into `opportunities` by `bonfireSync` (which selects only `source='bonfire'`). Otherwise the bid would be listed twice.
- Automatic attachment fetch is refused (422 `NOT_BONFIRE`) for promoted rows, because it logs in to Bonfire. Their RFPs arrive by manual upload, and the UI hides the fetch button.
- `external_id` for promoted rows never uses the `bonfire:` prefix, so it cannot collide with scraped Bonfire rows.
- No buyer-published NAICS is ever invented. The catalog's inferred NAICS is stored separately (`serviceMatch.inferredNaics`) and used only when the buyer published none.

## Security Requirements
- Pursue is admin-only (`verifyToken` + `checkPermissions(ADMIN)`). The status read requires a logged-in user.
- `opportunityId` must match `^\d{1,10}$` and be at least 1, or it is rejected with 400 before any query.
- No credentials are involved; every source is public.

## Verification Expectations
- `backend/tests/bonfire/govPursuitBridge.test.js`: shape, idempotency, race recovery, eligibility, malformed ids.
- `backend/tests/bonfire/nonBonfireGuards.test.js`: fetch guard and sync filter.
- `backend/tests/unit/stateLocalAdapters.test.js`: SCEIS and SCBO parsing, paging, dedupe, partial failure, Eastern-time dates across DST.
- `backend/tests/govContracts/serviceCatalogMatch.test.js`: the matcher and its scoring effect.
- `frontend/src/__tests__/GovPursuePanel.test.jsx`: visibility, pursue, already-pursued, errors, engine off.
- The guards were mutation-checked on 2026-12-09. Removing each one makes at least one test fail.

## Dependencies
- DIR-007 data ingestion; `OPPORTUNITY_VETTING_AND_DISQUALIFICATION.md`.
- Migrations `20261105000001-register-state-portal-sources` and `20261209000001-bonfire-opportunity-source`.

## Confidence Assessment
- Directive clarity: 0.85
- Test coverage: 0.8 (portal markup can change without notice. The parsers fail loud on a missing result banner, but a silent layout change that still parses would go undetected.)
- Reversibility: High (migration `down` removes both columns; sources are toggled by `data_sources.enabled`)
- Blast radius: Module

## Revision History
| Date | Change | Author |
|------|--------|--------|
| 2026-11-05 | Laptop draft: SC/GA adapters, service catalog, admission rules (never committed) | Claude Code |
| 2026-12-09 | Recovered into the repo; added the gov pursuit bridge; Cal eProcure, SamSearch and Starbridge assessed | Claude Code |
