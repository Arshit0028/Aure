import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  ExternalLink,
  FileCheck2,
  Layers,
  Receipt,
  ShieldCheck,
} from 'lucide-react';
import SopStageHeader from './SopStageHeader.jsx';
import { INR, RELEASE_CODES, fmtDate, stageLink, useSopOrder } from './sopContext.js';

const RELEASE_GATES = [
  {
    id: 'commercial',
    title: '1A · Order & Drawing Approval',
    icon: FileCheck2,
    codes: ['P01', 'P02', 'P03'],
    actionLink: { to: '/design/home', label: 'Open Design Desk' },
  },
  {
    id: 'pi',
    title: '1B · Proforma Invoice (PI) & Advance',
    icon: Receipt,
    codes: ['P04', 'P05', 'P06'],
    actionLink: { to: '/sales/proforma', label: 'Open Finance PI' },
  },
  {
    id: 'approvals',
    title: '1C · Accounts & Plant Head Approval',
    icon: ShieldCheck,
    codes: ['P07', 'P08'],
    actionLink: { to: '/approvals', label: 'Open Approvals' },
  },
  {
    id: 'bom',
    title: '1D · BOM & Designer Sign-Off',
    icon: Layers,
    codes: ['P09', 'P10'],
    actionLink: { to: '/production/boms', label: 'Open BOM Master' },
  },
];

/**
 * Stage 1 — Order Release, PI & BOM (/sop/release).
 * Guides Marketing, Accounts, Management, and Design through their sequential pre-production sign-offs
 * and hands off directly to Stage 2 (Material & 3-Day Purchase SLA).
 */
export default function SopReleasePage() {
  const ctx = useSopOrder();
  const { sop, catalogs, links, trail, selectedId, busy, loading, mutateSop } = ctx;

  const [refInput, setRefInput] = useState('');
  const [noteInput, setNoteInput] = useState('');

  const catalogByCode = useMemo(
    () => new Map((catalogs?.preSteps || []).map(c => [c.code, c])),
    [catalogs]
  );
  const stepByCode = useMemo(
    () => new Map((sop?.preSteps || []).map(s => [s.code, s])),
    [sop]
  );

  const nextCode = useMemo(
    () => RELEASE_CODES.find(code => !stepByCode.get(code)?.done) || null,
    [stepByCode]
  );
  const nextMeta = nextCode ? catalogByCode.get(nextCode) : null;

  const toggleStep = async (code, done, extra = {}) => {
    const meta = catalogByCode.get(code);
    await mutateSop(
      { preStep: { code, done, ...extra } },
      done ? `Completed: ${meta?.title || code}.` : `Reopened: ${meta?.title || code}.`
    );
  };

  const completeNext = async e => {
    e.preventDefault();
    if (!nextCode) return;
    await toggleStep(nextCode, true, {
      ...(refInput.trim() ? { referenceNo: refInput.trim() } : {}),
      ...(noteInput.trim() ? { note: noteInput.trim() } : {}),
    });
    setRefInput('');
    setNoteInput('');
  };

  return (
    <>
      <SopStageHeader
        currentStageKey="release"
        title="Stage 1 · Order Release & BOM"
        subtitle="Complete drawing sign-off, Proforma Invoice (PI) & advance verification, Plant Head approval, and BOM sign-off to release this order to Store."
        ctx={ctx}
      />

      {loading && <p role="status">Loading Stage 1 checks…</p>}

      {sop && trail && (
        <>
          {trail.releaseComplete ? (
            <section className="nsop-spotlight is-complete" role="status">
              <div className="nsop-spotlight-head">
                <div>
                  <div className="np-kicker" style={{ color: 'var(--np-green)' }}>Stage 1 Complete ✓</div>
                  <h2>Commercial, Payment &amp; BOM Released</h2>
                  <p>
                    All 10 pre-production release sign-offs are recorded. Hand over to Store to verify BOM raw material stock or trigger the 3-day Purchase SLA.
                  </p>
                </div>
                <Link to={stageLink('/sop/materials', selectedId)} className="np-btn np-btn-primary">
                  Hand Over to Stage 2: Material &amp; 3-Day SLA <ArrowRight size={16} />
                </Link>
              </div>
            </section>
          ) : nextMeta && (
            <section className="nsop-spotlight" aria-label="Next action in Stage 1">
              <div className="nsop-spotlight-head">
                <div>
                  <div className="np-kicker">Next Pending Step · {nextMeta.owner}</div>
                  <h2>{nextMeta.num}. {nextMeta.title}</h2>
                  <p>{nextMeta.desc}</p>
                </div>
                {nextMeta.link && (
                  <Link to={nextMeta.link} className="np-btn np-btn-secondary np-btn-sm">
                    Open {nextMeta.owner} Screen <ExternalLink size={13} />
                  </Link>
                )}
              </div>
              <form className="nsop-inline-form" onSubmit={completeNext}>
                <label className="np-field">
                  <span>Reference / PI / Drawing No. (optional)</span>
                  <input
                    value={refInput}
                    onChange={e => setRefInput(e.target.value)}
                    placeholder="e.g. PI-2026-041 or DWG-Rev2"
                  />
                </label>
                <label className="np-field">
                  <span>Sign-off note (optional)</span>
                  <input
                    value={noteInput}
                    onChange={e => setNoteInput(e.target.value)}
                    placeholder="Verification remarks…"
                  />
                </label>
                <button type="submit" className="np-btn np-btn-primary" disabled={busy}>
                  <CheckCircle2 size={15} /> Complete Step &amp; Advance
                </button>
              </form>
            </section>
          )}

          {links?.proformas?.length > 0 && (
            <section className="np-panel">
              <div className="np-head-small">
                <div>
                  <h3>Linked Proforma Invoices (PI)</h3>
                  <p>Live PIs issued in Finance for this Sales Order.</p>
                </div>
                <Link to="/sales/proforma" className="np-btn np-btn-secondary np-btn-sm">
                  View in Finance <ExternalLink size={13} />
                </Link>
              </div>
              <div className="np-row" style={{ justifyContent: 'flex-start', gap: 10 }}>
                {links.proformas.map(pi => (
                  <div key={pi._id} className="np-metric" style={{ minWidth: 210 }}>
                    <span>{pi.number} · {pi.status}</span>
                    <strong>{INR.format(Number(pi.grandTotal || 0))}</strong>
                    <small>Issued {fmtDate(pi.date)}</small>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="nsop-gate-grid">
            {RELEASE_GATES.map(gate => {
              const Icon = gate.icon;
              const doneInGate = gate.codes.filter(c => stepByCode.get(c)?.done).length;
              return (
                <section key={gate.id} className="nsop-gate-card">
                  <div className="nsop-gate-head">
                    <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <Icon size={17} style={{ color: 'var(--np-accent)' }} />
                      {gate.title}
                    </h3>
                    <span className={doneInGate === gate.codes.length ? 'np-status np-completed' : 'np-status np-in_progress'}>
                      {doneInGate}/{gate.codes.length}
                    </span>
                  </div>
                  <div className="nsop-check-list">
                    {gate.codes.map(code => {
                      const meta = catalogByCode.get(code) || { code, num: code, title: code, owner: '', desc: '' };
                      const state = stepByCode.get(code) || { code, done: false };
                      const isNext = code === nextCode;
                      return (
                        <div
                          key={code}
                          className={`nsop-check-item${state.done ? ' is-done' : ''}${isNext ? ' is-next' : ''}`}
                        >
                          <div className="nsop-check-body">
                            <strong>{meta.num}. {meta.title}</strong>
                            <small>{meta.owner}{state.referenceNo ? ` · Ref: ${state.referenceNo}` : ''}</small>
                            {state.done && state.signedByName && (
                              <small style={{ color: 'var(--np-green)' }}>
                                Signed by {state.signedByName}{state.signedAt ? ` on ${fmtDate(state.signedAt)}` : ''}
                              </small>
                            )}
                            {state.note && <small>Note: {state.note}</small>}
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            className={state.done ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                            onClick={() => toggleStep(code, !state.done)}
                          >
                            {state.done ? <><CheckCircle2 size={14} /> Done</> : <><Circle size={14} /> Mark Done</>}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ marginTop: 'auto', paddingTop: 4 }}>
                    <Link to={gate.actionLink.to} className="np-btn np-btn-secondary np-btn-sm">
                      {gate.actionLink.label} <ExternalLink size={12} />
                    </Link>
                  </div>
                </section>
              );
            })}
          </div>

          <div className="nsop-footer-nav">
            <Link to="/sop" className="np-btn np-btn-secondary">Back to Pipeline</Link>
            <Link to={stageLink('/sop/materials', selectedId)} className="np-btn np-btn-primary">
              Next: Stage 2 · Material &amp; 3-Day SLA <ArrowRight size={15} />
            </Link>
          </div>
        </>
      )}
    </>
  );
}
