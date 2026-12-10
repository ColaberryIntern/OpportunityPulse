// "Pursue this bid" for a SAM.gov / SBIR / state-portal gov contract. Admin
// only. Pursuing moves the bid into the same flow Bonfire bids use (RFP
// upload, deep vet, readiness, submission package) and opens its workspace.
//
// Renders nothing for non-admins, non-pursuable rows, or when the Bonfire
// engine is switched off (the status call then fails and the panel hides).

import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  getGovPursuit, isPursuable, portalLabel, pursueGovBid, workspacePath,
} from '../../services/govPursuitService';

export default function GovPursuePanel({ opportunity, isAdmin }) {
  const navigate = useNavigate();
  const eligible = Boolean(isAdmin) && isPursuable(opportunity);
  const opportunityId = opportunity?.id;
  const [status, setStatus] = useState(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  useEffect(() => {
    if (!eligible) return undefined;
    let cancelled = false;
    getGovPursuit(opportunityId)
      .then((s) => { if (!cancelled) setStatus(s); })
      .catch(() => { if (!cancelled) setHidden(true); });
    return () => { cancelled = true; };
  }, [eligible, opportunityId]);

  if (!eligible || hidden || !status) return null;

  async function handlePursue() {
    setBusy(true); setErr(null);
    try {
      const out = await pursueGovBid(opportunityId);
      navigate(workspacePath(out.bonfire_opportunity_id));
    } catch (e) {
      setErr(e?.response?.data?.message || e.message || 'Pursue failed');
      setBusy(false);
    }
  }

  const portal = portalLabel(opportunity.source);
  const inFlow = status.bonfire_opportunity_id && status.pursuit_status !== 'none';

  return (
    <section
      aria-label="Bid pursuit"
      className="mt-4 p-4 rounded border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20"
    >
      {inFlow ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-gray-800 dark:text-gray-200">
            This bid is <strong>{status.pursuit_status}</strong>.
          </p>
          <Link
            to={workspacePath(status.bonfire_opportunity_id)}
            className="text-sm px-3 py-1.5 rounded bg-blue-700 text-white hover:bg-blue-800"
          >
            Open pursuit workspace
          </Link>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-gray-800 dark:text-gray-200">
            Pursue this bid to vet the RFP, track readiness and build the submission package.
            Download the RFP from {portal}, then upload it in the workspace.
          </p>
          <button
            type="button"
            onClick={handlePursue}
            disabled={busy}
            className="text-sm px-3 py-1.5 rounded bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50"
          >
            {busy ? 'Starting...' : 'Pursue this bid'}
          </button>
        </div>
      )}
      {err && <p role="alert" className="mt-2 text-sm text-red-700">{err}</p>}
    </section>
  );
}
