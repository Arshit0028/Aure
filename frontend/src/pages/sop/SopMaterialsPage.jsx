import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  PackageCheck,
  ShoppingBag,
} from 'lucide-react';
import SopStageHeader from './SopStageHeader.jsx';
import { MATERIAL_CODES_SHORTAGE, fmtDate, stageLink, useSopOrder } from './sopContext.js';

/**
 * Stage 2 — Material Readiness & 3-Day Purchase SLA (/sop/materials).
 * Clean branching workflow:
 *   Path A (Available) -> Signed Store Material Issue Slip -> Hand over to Fabrication.
 *   Path B (Shortage)  -> Indent -> PR -> Approval -> 3-Day Purchase Follow-Up SLA -> Hand over to Fabrication.
 */
export default function SopMaterialsPage() {
  const ctx = useSopOrder();
  const { sop, metrics, catalogs, trail, selectedId, busy, loading, mutateSop } = ctx;

  const [issueRef, setIssueRef] = useState('');
  const [followUpNote, setFollowUpNote] = useState('');

  const catalogByCode = useMemo(
    () => new Map((catalogs?.preSteps || []).map(c => [c.code, c])),
    [catalogs]
  );
  const stepByCode = useMemo(
    () => new Map((sop?.preSteps || []).map(s => [s.code, s])),
    [sop]
  );

  const avail = sop?.materialAvailability || 'UNCHECKED';

  const setBranch = async nextAvail => {
    await mutateSop(
      {
        materialAvailability: nextAvail,
        preStep: { code: 'P11', done: true, note: nextAvail === 'AVAILABLE' ? 'All BOM material available in Store' : 'Shortage identified — 3-day Purchase SLA triggered' },
      },
      nextAvail === 'AVAILABLE'
        ? 'Marked all material available in Store.'
        : 'Shortage flagged — 3-day Purchase follow-up timer started and Purchase/Store notified.'
    );
  };

  const toggleStep = async (code, done, extra = {}) => {
    const meta = catalogByCode.get(code);
    await mutateSop(
      { preStep: { code, done, ...extra } },
      done ? `Completed: ${meta?.title || code}.` : `Reopened: ${meta?.title || code}.`
    );
  };

  const confirmFollowUpDone = async e => {
    e.preventDefault();
    await mutateSop(
      {
        markPurchaseFollowUpDone: true,
        ...(followUpNote.trim() ? { purchaseFollowUpNote: followUpNote.trim() } : {}),
      },
      '3-Day Purchase follow-up confirmed complete.'
    );
    setFollowUpNote('');
  };

  return (
    <>
      <SopStageHeader
        currentStageKey="materials"
        title="Stage 2 · Material Readiness & 3-Day SLA"
        subtitle="Verify BOM raw materials in National Store. Issue immediately if in stock, or trigger the tracked Indent → PR → 3-Day Purchase Follow-Up SLA when short."
        ctx={ctx}
      />

      {loading && <p role="status">Loading material readiness…</p>}

      {sop && trail && (
        <>
          {!trail.releaseComplete && (
            <div className="np-notice" role="status">
              <AlertTriangle size={16} />
              <span>
                Stage 1 (Order Release &amp; BOM) is not 100% signed off yet.{' '}
                <Link to={stageLink('/sop/release', selectedId)} style={{ fontWeight: 650, color: 'var(--np-accent)' }}>
                  Finish Stage 1 first →
                </Link>
              </span>
            </div>
          )}

          {trail.matComplete && (
            <section className="nsop-spotlight is-complete" role="status">
              <div className="nsop-spotlight-head">
                <div>
                  <div className="np-kicker" style={{ color: 'var(--np-green)' }}>Stage 2 Complete ✓</div>
                  <h2>Materials Cleared for Shopfloor Fabrication</h2>
                  <p>
                    {avail === 'AVAILABLE'
                      ? 'Raw materials have been issued from Store with signed slip. Production can start Cutting & Fabrication.'
                      : 'Shortage procurement & 3-day Purchase follow-up are complete. Hand over to Production for shopfloor execution.'}
                  </p>
                </div>
                <Link to={stageLink('/sop/fabrication', selectedId)} className="np-btn np-btn-primary">
                  Hand Over to Stage 3: Fabrication <ArrowRight size={16} />
                </Link>
              </div>
            </section>
          )}

          {/* Decision Gate: Store Availability vs Shortage */}
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2>Step 1 · Store BOM Stock Check</h2>
                <p>Supervisor &amp; Store confirm whether all BOM raw materials (SS/MS sheets, hardware, HEPA/components) are available on hand.</p>
              </div>
              <Link to="/inventory/balances" className="np-btn np-btn-secondary np-btn-sm">
                Check Store Stock <ExternalLink size={13} />
              </Link>
            </div>

            <div className="nsop-branch-grid">
              <button
                type="button"
                disabled={busy}
                className={`nsop-branch-btn${avail === 'AVAILABLE' ? ' is-selected-ok' : ''}`}
                onClick={() => setBranch('AVAILABLE')}
              >
                <strong>
                  <PackageCheck size={18} style={{ color: 'var(--np-green)' }} />
                  Material Available in Store
                </strong>
                <p>All BOM materials are in stock. Record the signed Store Material Issue Slip and send straight to Fabrication.</p>
              </button>

              <button
                type="button"
                disabled={busy}
                className={`nsop-branch-btn${avail === 'SHORTAGE' ? ' is-selected-short' : ''}`}
                onClick={() => setBranch('SHORTAGE')}
              >
                <strong>
                  <ShoppingBag size={18} style={{ color: 'var(--np-amber)' }} />
                  Material Shortage — Trigger 3-Day Purchase SLA
                </strong>
                <p>Prepare shortage Indent &amp; Purchase Requisition, notify Purchase &amp; Store automatically, and enforce 3-day follow-up accountability.</p>
              </button>
            </div>
          </section>

          {/* Path A: Available -> Material Issue Slip */}
          {avail === 'AVAILABLE' && (
            <section className="nsop-gate-card">
              <div className="nsop-gate-head">
                <h3>Store Issue Slip Confirmation (Signed Document)</h3>
                <span className={stepByCode.get('P12')?.done ? 'np-status np-completed' : 'np-status np-in_progress'}>
                  {stepByCode.get('P12')?.done ? 'Issued ✓' : 'Pending Issue'}
                </span>
              </div>
              <p style={{ margin: 0, color: 'var(--np-muted)', fontSize: 13.5 }}>
                Issue BOM materials from National Store against a signed Material Issue Slip so shopfloor cutting can begin.
              </p>
              <form
                className="nsop-inline-form"
                onSubmit={async e => {
                  e.preventDefault();
                  await toggleStep('P12', true, { referenceNo: issueRef.trim() });
                  setIssueRef('');
                }}
              >
                <label className="np-field">
                  <span>Material Issue Slip No.</span>
                  <input
                    value={issueRef}
                    onChange={e => setIssueRef(e.target.value)}
                    placeholder={stepByCode.get('P12')?.referenceNo || 'e.g. MIS-2026-118'}
                  />
                </label>
                <button type="submit" className="np-btn np-btn-primary" disabled={busy}>
                  <CheckCircle2 size={15} /> {stepByCode.get('P12')?.done ? 'Update Issue Slip' : 'Confirm Material Issued'}
                </button>
                <Link to="/inventory/issues" className="np-btn np-btn-secondary">
                  Open Store Issue Register <ExternalLink size={14} />
                </Link>
              </form>
              {stepByCode.get('P12')?.done && (
                <small style={{ color: 'var(--np-green)' }}>
                  Signed by {stepByCode.get('P12')?.signedByName || 'Store'}
                  {stepByCode.get('P12')?.referenceNo ? ` · Slip ${stepByCode.get('P12').referenceNo}` : ''}
                  {stepByCode.get('P12')?.signedAt ? ` on ${fmtDate(stepByCode.get('P12').signedAt)}` : ''}
                </small>
              )}
            </section>
          )}

          {/* Path B: Shortage -> Indent -> PR -> Approval -> 3-Day Purchase SLA */}
          {avail === 'SHORTAGE' && (
            <>
              <section className={`nsop-spotlight${metrics?.followUpOverdue ? ' is-warn' : sop.purchaseFollowUpCompletedAt ? ' is-complete' : ''}`}>
                <div className="nsop-spotlight-head">
                  <div>
                    <div className="np-kicker" style={{ color: metrics?.followUpOverdue ? 'var(--np-red)' : sop.purchaseFollowUpCompletedAt ? 'var(--np-green)' : 'var(--np-amber)' }}>
                      <Clock size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }} />
                      3-Day Purchase Follow-Up SLA (Monitored by Store &amp; Production)
                    </div>
                    <h2>
                      {sop.purchaseFollowUpCompletedAt
                        ? `Purchase Follow-Up Completed (${fmtDate(sop.purchaseFollowUpCompletedAt)})`
                        : metrics?.followUpOverdue
                          ? `Overdue — Due Date Was ${fmtDate(sop.purchaseFollowUpDueAt)}`
                          : `Follow-Up Due ${fmtDate(sop.purchaseFollowUpDueAt)} (${metrics?.followUpDaysLeft ?? 3} day(s) left)`}
                    </h2>
                    <p>
                      Indent raised on {fmtDate(sop.indentRaisedAt)}. Purchase team must confirm vendor order and delivery schedule within 3 days.
                    </p>
                  </div>
                  <div className="np-row" style={{ gap: 8 }}>
                    <Link to="/inventory/shortages" className="np-btn np-btn-secondary np-btn-sm">
                      Store Shortages <ExternalLink size={13} />
                    </Link>
                    <Link to="/purchase/orders" className="np-btn np-btn-secondary np-btn-sm">
                      Purchase Orders <ExternalLink size={13} />
                    </Link>
                  </div>
                </div>

                {!sop.purchaseFollowUpCompletedAt && (
                  <form className="nsop-inline-form" onSubmit={confirmFollowUpDone}>
                    <label className="np-field" style={{ flex: '2 1 300px' }}>
                      <span>Purchase follow-up / vendor ETA update</span>
                      <input
                        value={followUpNote}
                        onChange={e => setFollowUpNote(e.target.value)}
                        placeholder={sop.purchaseFollowUpNote || 'e.g. PO-442 placed with Jindal SS, delivery confirmed tomorrow'}
                      />
                    </label>
                    <button type="submit" className="np-btn np-btn-primary" disabled={busy}>
                      <CheckCircle2 size={15} /> Confirm 3-Day Follow-Up Done
                    </button>
                  </form>
                )}
                {sop.purchaseFollowUpNote && (
                  <small style={{ color: 'var(--np-ink)' }}>Latest Purchase note: {sop.purchaseFollowUpNote}</small>
                )}
              </section>

              <section className="nsop-gate-card">
                <div className="nsop-gate-head">
                  <h3>Shortage Procurement Trail</h3>
                  <span className="np-status np-in_progress">
                    {MATERIAL_CODES_SHORTAGE.filter(c => stepByCode.get(c)?.done).length}/{MATERIAL_CODES_SHORTAGE.length}
                  </span>
                </div>
                <div className="nsop-check-list">
                  {MATERIAL_CODES_SHORTAGE.map(code => {
                    const meta = catalogByCode.get(code) || { code, num: code, title: code, owner: '', desc: '' };
                    const state = stepByCode.get(code) || { code, done: false };
                    return (
                      <div key={code} className={`nsop-check-item${state.done ? ' is-done' : ''}`}>
                        <div className="nsop-check-body">
                          <strong>{meta.title}</strong>
                          <small>{meta.owner} · {meta.desc}</small>
                          {state.done && state.signedByName && (
                            <small style={{ color: 'var(--np-green)' }}>
                              Signed by {state.signedByName}{state.signedAt ? ` on ${fmtDate(state.signedAt)}` : ''}
                            </small>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          className={state.done ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                          onClick={() => toggleStep(code, !state.done)}
                        >
                          {state.done ? <><CheckCircle2 size={14} /> Done</> : <><Circle size={14} /> Complete</>}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          <div className="nsop-footer-nav">
            <Link to={stageLink('/sop/release', selectedId)} className="np-btn np-btn-secondary">
              <ArrowLeft size={15} /> Back: Stage 1 · Release &amp; BOM
            </Link>
            <Link to={stageLink('/sop/fabrication', selectedId)} className="np-btn np-btn-primary">
              Next: Stage 3 · Fabrication &amp; Waste <ArrowRight size={15} />
            </Link>
          </div>
        </>
      )}
    </>
  );
}
