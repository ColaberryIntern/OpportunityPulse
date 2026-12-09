# Opportunity Vetting & Disqualification Scrutiny

**Purpose.** Opportunity Pulse's scores (`priority_score`, `fit_score`, `bid_score`) measure how *relevant and valuable* an opportunity looks from its title, agency, value, and category. **They do NOT measure whether Colaberry can actually submit and win it.** A `priority 74 / fit 70` contract can still be an automatic no-bid. This directive defines the scrutiny that turns a high-scoring row into a `BID` / `NO_BID` / `CONDITIONAL` verdict, and the disqualification taxonomy that gets written back to OP so the reason shows on the app and in the daily digest.

The rule: **a score is a candidate, not a decision.** Nothing is biddable until it clears the gate-check below on the *actual solicitation documents*.

---

## The four stages

### Stage 0 — OP scoring (automatic)
OP ranks candidates by `bid_score`/`fit_score`. This is the funnel's top. It is blind to cert walls, domain fit, scale, experience gates, and deadlines. **Never treat a top-10 row as biddable on the score alone.**

### Stage 1 — Auto-screen (automatic, pre-download)
`disqualification.service.js` scans the title + description + agency for known disqualifier *signals* and attaches a **tentative** flag (`auto: true`). This is a caution, not a verdict — it tells a human which rows are likely dead before anyone downloads anything. Example signals: cert-walled state agencies (TDHCA, UTD, TDCJ), physical-install language ("bid bond", "IFB plans"), out-of-domain keywords ("building automation", "property management", "real estate brokerage", "transportation software"), enterprise-scale ("parent guarantee", "managed services"), narrow experience gates ("minimum of five (5) years").

### Stage 2 — Download the full document set (HUMAN, required)
**You cannot vet from the OP summary.** OP's `overview` is an LLM guess and `raw_text` is a stub; the real requirements live in the RFP package. A human must download the complete zip from the Bonfire/Euna portal (or the SAM.gov attachments) — RFP body, scope/specs, minimum-qualifications, insurance/bonding, addenda, forms. **No verdict is valid without the documents in hand.**

### Stage 3 — Deep vet (AI + human, on the documents)
Read the governing docs and answer each gate. **Any single hard gate = NO_BID.**

| Gate | What kills it | Disqualifier code |
|---|---|---|
| **Security certification** | Mandatory at submission: TX-RAMP, SOC 2, StateRAMP/GovRAMP, FedRAMP, CJIS, FIPS, HECVAT. **See "Cert posture" below — a wall on a cert we're *acquiring* is a watchlist conditional, not a dead no-bid.** | `CERT_WALL` |
| **Domain fit** | Not Colaberry's lane: construction, AV/hardware install, property management, social-services delivery, building automation/HVAC, field inspection, **or physical FIELD LABOR (in-person survey/interviewing, field data collection, on-site staffing) — the work itself is people in the field, not a software build** | `DOMAIN_MISMATCH` |
| **Scale / financial** | Enterprise outsourcing, parent guarantee, source-code escrow, $20M+ capacity | `SCALE_WALL` |
| **Experience gate** | Mandatory N years of *specific* prior work ("5 years infill-housing financial modeling", "3 prior like-for-like deployments") | `EXPERIENCE_GATE` |
| **Product required** | Wants an existing commercial product in a vertical we don't have (EPM, transportation, licensing, AI-video SaaS) | `PRODUCT_REQUIRED` |
| **Physical delivery** | Furnish-and-install hardware, bid bond, IFB plans/drawings, on-site operations, **data-center/server hardware buildout, equipment procurement, structured cabling, or field maintenance of physical devices/sensors (e.g. flood-warning equipment)** | `PHYSICAL_INSTALL` |
| **Professional license** | A state **professional license** required to perform/stamp the work — licensed PE, Certified General/Residential Appraiser, licensed surveyor/architect. **Distinct from `CERT_WALL`: a license is a regulated profession we don't practice, reachable only by teaming with a licensed firm — never by spend, so it never counts as cert-ROI "addressable."** | `LICENSE_GATE` |
| **Set-aside ineligible** | Reserved for a cert we lack: 8(a), WOSB/EDWOSB, HUBZone, SDVOSB | `SET_ASIDE_INELIGIBLE` |
| **Deadline** | Real deadline (verified on cover page + addenda) is < 14 days — too tight to prepare | `DEADLINE_TIGHT` |
| **Incumbent lock** | Re-compete clearly wired to the incumbent / their product | `INCUMBENT_LOCK` |

> Deadlines: OP's `close_date` is unreliable. **Verify against the RFP cover page AND every addendum** before trusting it.

**What the system now tells you about a deadline (Phase 2, not yet migrated in production).**
`GET /api/v2/gov-opportunities` reports a `deadlineState` per opportunity. Read it as follows:

| State | What it means for vetting |
|---|---|
| `verified` | A high-confidence parse of a notice published by the soliciting body itself, with the evidence for that claim stored. Still check addenda — see the limit below. |
| `retained_unverified` | A deadline we once verified, plus a newer observation that did **not** verify. The value shown is the older verified one. Treat the date as stale, not wrong. |
| `legacy_unverified` | A stored date from before deadline evidence existed, produced by the timezone-stripping parser. Treat as unverified. |
| `unknown` | No deadline is known. **This is not "no deadline exists."** |
| `not_published` | The buyer affirmatively stated there is no deadline. Rare. |

Two limits that keep the human step mandatory:

- **A courtesy posting never verifies.** When a portal re-publishes another body's solicitation
  (NASPO/cooperative postings, "on behalf of"), the deadline it renders is the re-publisher's, not the
  buyer's, so the system withholds verification. Absence of `verified` here is a statement about
  *authority*, not about the date being wrong.
- **Ingestion observes no solicitation documents at all.** Portal scraping captures none, so the system
  cannot see an addendum that moves a deadline. `verified` therefore means "verified against the
  notice", never "verified against the cover page and addenda". **The addendum check in the table
  above remains entirely human work.**

**Verdict logic:**
- **NO_BID** — any hard gate fails. Record the code + a verbatim evidence quote.
- **CONDITIONAL** — the **core deliverable is Colaberry's** (software / AI / data) and a partner's credential clears exactly one **eligibility** gate (experience / cert / license / set-aside). Record what unblocks it. **A partner clears eligibility gates, never FIT gates.** If the actual work is the partner's wheelhouse (e.g. Que and property management) and Colaberry would only bolt on a dashboard, that is **not a Colaberry bid → NO_BID** with the fit gate's code, not conditional. This is the narrowed Que rule (it removed the Baltimore property-management RFP). Enforced deterministically by `validateTeamingConditional()` — a conditional whose `unblocked_by` claims teaming on a `DOMAIN_MISMATCH` / `PRODUCT_REQUIRED` / `SCALE_WALL` / `PHYSICAL_INSTALL` gate is forced to no_bid.
- **BID** — clears every gate; Colaberry can deliver and win. Record the lane (services / SBIR / co-op).

### Stage 4 — Record the verdict in OP
Write the result to `opportunities.ai_analysis.vetVerdict`:
```json
{
  "status": "no_bid | conditional | bid | needs_review",
  "disqualifier": "CERT_WALL",
  "label": "No-bid: TX-RAMP + SOC 2 required at submission",
  "evidence": "<verbatim quote from the RFP>",
  "lane": "services | sbir | coop | null",
  "unblocked_by": "Que: 5-yr infill-housing experience",
  "auto": false,
  "vetted_at": "ISO-8601"
}
```
Once written, the verdict label renders on the opportunity card (app) and on each digest row, so the daily email shows **why** a high-scoring row is dead — not just its score.

### Cert posture — a cert we're *acquiring* is a watchlist, not a graveyard
A `CERT_WALL` is only permanent if we will never hold the cert. Colaberry is **acquiring SOC 2** (the gov-bid experiment confirmed it unblocks the most in-lane software pipeline), so a solicitation whose ONLY blocker is SOC 2 is winnable the day the report is issued — it must not be buried with the no-bids.

`certPosture.js` encodes the policy and `applyCertPosture()` runs as the LAST, deterministic step on every verdict (after the AI passes — posture is policy, not a model guess):

| Cert posture | Effect on a sole-blocker `CERT_WALL` no_bid |
|---|---|
| **acquiring** (SOC 2 today) | → `conditional` **WATCHLIST** row; `unblocked_by` names the in-progress cert. Surfaces in the digest (amber ⚠️) with its close date. |
| **held** | → `needs_review` ("cert now held — re-vet remaining gates"). |
| **not_pursuing** (TX-RAMP, StateRAMP, FedRAMP, CJIS, FIPS, HECVAT, USRA today) | → stays `no_bid`. A wall naming *any* not-pursued cert (e.g. "TX-RAMP + SOC 2") stays a no-bid. |

Only a **confirmed** `no_bid` is rescued — a tentative `needs_review`/auto-flag is never promoted. A wall that names no specific cert is left in place (unattributable). Flip a cert with `CERT_POSTURE_HELD="SOC 2"` (or `CERT_POSTURE_ACQUIRING`) the day it lands — no code change — and the next daily disqualification backfill propagates the new posture to already-stored known verdicts (document deep-vets are never clobbered).

---

## Why this matters
Without it, the digest is a list of plausible-looking traps: `Jefferson HS Building Automation` (HVAC, not our lane), `UTD Community Development Software` (TX-RAMP wall), `TxDOT Application Services` (enterprise scale), `Residential Small Group Home / DHHS` (social-services delivery). Every one scores well and every one is a no-bid. The verdict label converts the funnel from "things that look biddable" into "things we have actually scrutinized," and preserves the *reasoning* so the same dead opportunity is never re-vetted from scratch.

**Maintainer note:** `auto` flags are cheap heuristics and can be wrong in both directions — they only triage. A `false`-`auto` verdict (human/AI confirmed on the documents) always overrides an auto flag.
