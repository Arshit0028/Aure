import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Play,
  Recycle,
  Sparkles,
  Wrench,
} from 'lucide-react';
import SopStageHeader from './SopStageHeader.jsx';
import { FABRICATION_CODES, fmtDate, stageLink, useSopOrder } from './sopContext.js';

/**
 * Stage 3 — Shopfloor Fabrication & Sheet Waste (/sop/fabrication).
 * Guides floor supervisors sequentially from BOM/Drawing receipt and pre-cutting check
 * through Cutting, Punching (with Store Sheet Waste Return receipt), Bending, Welding,
 * Grinding, and track-specific Surface Treatment, handing over cleanly to Stage 4 (4-Way QC).
 */
export default function SopFabricationPage() {
  const ctx = useSopOrder();
  const { sop, catalogs, trail, selectedId, busy, loading, mutateSop, addWastage } = ctx;

  const [opNote, setOpNote] = useState('');
  const [wasteForm, setWasteForm] = useState({
    material: '',
    sheetGrade: 'SS 304',
    wasteQty: '',
    uom: 'KG',
    storeReceiptNo: '',
    remarks: '',
  });

  const catalogByCode = useMemo(
    () => new Map((catalogs?.prodSteps || []).map(c => [c.code, c])),
    [catalogs]
  );
  const stepByCode = useMemo(
    () => new Map((sop?.prodSteps || []).map(s => [s.code, s])),
    [sop]
  );
  const trackInfo = useMemo(
    () => (catalogs?.productTracks || []).find(t => t.key === sop?.productTrack),
    [catalogs, sop]
  );

  const activeOpCode = useMemo(
    () => FABRICATION_CODES.find(c => stepByCode.get(c)?.status !== 'DONE') || null,
    [stepByCode]
  );
  const activeOpMeta = activeOpCode ? catalogByCode.get(activeOpCode) : null;
  const activeOpState = activeOpCode ? stepByCode.get(activeOpCode) : null;

  const setOpStatus = async (code, status, note) => {
    const meta = catalogByCode.get(code);
    await mutateSop(
      { prodStep: { code, status, ...(note !== undefined ? { note } : {}) } },
      `${meta?.title || code} marked ${status.replace('_', ' ').toLowerCase()}.`
    );
  };

  const handleWasteSubmit = async e => {
    e.preventDefault();
    if (!wasteForm.material.trim() || !wasteForm.wasteQty || !wasteForm.storeReceiptNo.trim()) return;
    const ok = await addWastage({
      ...wasteForm,
      material: wasteForm.material.trim(),
      storeReceiptNo: wasteForm.storeReceiptNo.trim(),
      wasteQty: Number(wasteForm.wasteQty),
    });
    if (ok) {
      setWasteForm(f => ({ ...f, material: '', wasteQty: '', storeReceiptNo: '', remarks: '' }));
    }
  };

  return (
    <>
      <SopStageHeader
        currentStageKey="fabrication"
        title="Stage 3 · Shopfloor Fabrication & Sheet Waste"
        subtitle="Execute operations sequentially from Cutting & Punching through Welding, Grinding, and Surface Treatment, logging punching sheet waste returned to Store."
        ctx={ctx}
      />

      {loading && <p role="status">Loading shopfloor operations…</p>}

      {sop && trail && (
        <>
          {!trail.matComplete && (
            <div className="np-notice" role="status">
              <AlertTriangle size={16} />
              <span>
                Stage 2 (Material Issue / 3-Day Purchase SLA) is still open.{' '}
                <Link to={stageLink('/sop/materials', selectedId)} style={{ fontWeight: 650, color: 'var(--np-accent)' }}>
                  Complete Material Readiness →
                </Link>
              </span>
            </div>
          )}

          {trackInfo && (
            <div className="np-notice" style={{ background: 'var(--np-accent-soft)', borderColor: 'rgba(0,113,227,0.22)' }}>
              <Sparkles size={16} style={{ color: 'var(--np-accent)' }} />
              <span>
                <strong>{trackInfo.label} Surface Finish Standard:</strong> {trackInfo.surfaceGuide}
              </span>
            </div>
          )}

          {trail.fabComplete ? (
            <section className="nsop-spotlight is-complete" role="status">
              <div className="nsop-spotlight-head">
                <div>
                  <div className="np-kicker" style={{ color: 'var(--np-green)' }}>Stage 3 Complete ✓</div>
                  <h2>All 8 Shopfloor Fabrication Operations Completed</h2>
                  <p>
                    Cutting, punching, bending, welding, grinding, and surface treatment are signed off. Hand over to Stage 4 for mandatory 4-Stakeholder QC &amp; Payment-Gated Dispatch.
                  </p>
                </div>
                <Link to={stageLink('/sop/qc-dispatch', selectedId)} className="np-btn np-btn-primary">
                  Hand Over to Stage 4: 4-Way QC &amp; Dispatch <ArrowRight size={16} />
                </Link>
              </div>
            </section>
          ) : activeOpMeta && (
            <section className="nsop-spotlight" aria-label="Current shopfloor operation">
              <div className="nsop-spotlight-head">
                <div>
                  <div className="np-kicker">
                    Current Operation · Step {activeOpMeta.num} of 08
                    {activeOpState?.status === 'IN_PROGRESS' ? ' · IN PROGRESS' : ''}
                  </div>
                  <h2>{activeOpMeta.title}</h2>
                  <p>{activeOpMeta.desc}</p>
                </div>
                <div className="np-row" style={{ gap: 8 }}>
                  {activeOpState?.status !== 'IN_PROGRESS' && (
                    <button
                      type="button"
                      className="np-btn np-btn-secondary"
                      disabled={busy}
                      onClick={() => setOpStatus(activeOpCode, 'IN_PROGRESS', opNote.trim() || undefined)}
                    >
                      <Play size={14} /> Start Operation
                    </button>
                  )}
                  <button
                    type="button"
                    className="np-btn np-btn-primary"
                    disabled={busy}
                    onClick={async () => {
                      await setOpStatus(activeOpCode, 'DONE', opNote.trim() || undefined);
                      setOpNote('');
                    }}
                  >
                    <CheckCircle2 size={15} /> Complete &amp; Next Operation
                  </button>
                </div>
              </div>
              <label className="np-field" style={{ maxWidth: 520 }}>
                <span>Floor inspection / operator note (optional)</span>
                <input
                  value={opNote}
                  onChange={e => setOpNote(e.target.value)}
                  placeholder="Dimensions verified, weld finish OK, batch ref…"
                />
              </label>
            </section>
          )}

          {/* Full 8-Operation Sequential Shopfloor Board */}
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Wrench size={18} style={{ color: 'var(--np-accent)' }} />
                  Shopfloor Operations Trail (01 → 08)
                </h2>
                <p>Click Start or Done on each sequential operation. Every transition records operator and timestamp.</p>
              </div>
            </div>

            <div className="nsop-check-list">
              {FABRICATION_CODES.map(code => {
                const meta = catalogByCode.get(code) || { code, num: code, title: code, desc: '' };
                const state = stepByCode.get(code) || { code, status: 'PENDING' };
                const isDone = state.status === 'DONE';
                const isActive = code === activeOpCode;
                return (
                  <div
                    key={code}
                    className={`nsop-check-item${isDone ? ' is-done' : ''}${isActive ? ' is-next' : ''}`}
                  >
                    <div className="nsop-check-body">
                      <strong>{meta.num}. {meta.title}</strong>
                      <small>{meta.desc}</small>
                      {state.updatedByName && (
                        <small style={{ color: isDone ? 'var(--np-green)' : 'var(--np-accent)' }}>
                          {state.status.replace('_', ' ')} by {state.updatedByName}
                          {state.updatedAt ? ` · ${fmtDate(state.updatedAt)}` : ''}
                          {state.note ? ` · ${state.note}` : ''}
                        </small>
                      )}
                    </div>
                    <div className="np-row" style={{ gap: 6, flexShrink: 0 }}>
                      {['PENDING', 'IN_PROGRESS', 'DONE'].map(st => (
                        <button
                          key={st}
                          type="button"
                          disabled={busy || state.status === st}
                          className={state.status === st ? 'np-btn np-btn-primary np-btn-sm' : 'np-btn np-btn-secondary np-btn-sm'}
                          onClick={() => setOpStatus(code, st)}
                        >
                          {st === 'PENDING' ? 'Pending' : st === 'IN_PROGRESS' ? 'In Progress' : 'Done'}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Step 04 Punching Sheet Waste Return to Store */}
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Recycle size={18} style={{ color: 'var(--np-green)' }} />
                  Step 04 · Punching Sheet Waste Return to Store
                </h2>
                <p>Return leftover SS / MS sheet offcuts from Punching to National Store with a signed Store Receipt No. (auto-notifies Store).</p>
              </div>
              <span className="np-status np-in_progress">
                {(sop.sheetWastage || []).length} receipt{(sop.sheetWastage || []).length === 1 ? '' : 's'}
              </span>
            </div>

            <form className="nsop-inline-form" onSubmit={handleWasteSubmit}>
              <label className="np-field">
                <span>Sheet / Material</span>
                <input
                  required
                  value={wasteForm.material}
                  onChange={e => setWasteForm(f => ({ ...f, material: e.target.value }))}
                  placeholder="e.g. SS 304 1.2mm Sheet Offcut"
                />
              </label>
              <label className="np-field">
                <span>Grade</span>
                <input
                  value={wasteForm.sheetGrade}
                  onChange={e => setWasteForm(f => ({ ...f, sheetGrade: e.target.value }))}
                  placeholder="SS 304 / SS 316 / MS CRCA"
                />
              </label>
              <label className="np-field">
                <span>Waste Qty</span>
                <input
                  required
                  type="number"
                  step="0.001"
                  min="0.001"
                  value={wasteForm.wasteQty}
                  onChange={e => setWasteForm(f => ({ ...f, wasteQty: e.target.value }))}
                  placeholder="e.g. 14.5"
                />
              </label>
              <label className="np-field">
                <span>Unit</span>
                <select
                  value={wasteForm.uom}
                  onChange={e => setWasteForm(f => ({ ...f, uom: e.target.value }))}
                >
                  <option value="KG">KG</option>
                  <option value="SHEET">SHEET</option>
                  <option value="NOS">NOS</option>
                  <option value="SQM">SQM</option>
                </select>
              </label>
              <label className="np-field">
                <span>Store Receipt No.</span>
                <input
                  required
                  value={wasteForm.storeReceiptNo}
                  onChange={e => setWasteForm(f => ({ ...f, storeReceiptNo: e.target.value }))}
                  placeholder="e.g. SR-WASTE-024"
                />
              </label>
              <button type="submit" className="np-btn np-btn-primary" disabled={busy}>
                Record Waste Return
              </button>
            </form>

            {(sop.sheetWastage || []).length > 0 && (
              <div className="np-table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Store Receipt</th>
                      <th>Material &amp; Grade</th>
                      <th>Qty Returned</th>
                      <th>Returned By</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sop.sheetWastage.map(w => (
                      <tr key={w._id || w.storeReceiptNo}>
                        <td><strong>{w.storeReceiptNo}</strong></td>
                        <td>{w.material}{w.sheetGrade ? ` (${w.sheetGrade})` : ''}</td>
                        <td>{w.wasteQty} {w.uom}</td>
                        <td>{w.returnedByName || 'Supervisor'}</td>
                        <td>{fmtDate(w.returnedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="nsop-footer-nav">
            <Link to={stageLink('/sop/materials', selectedId)} className="np-btn np-btn-secondary">
              <ArrowLeft size={15} /> Back: Stage 2 · Material &amp; SLA
            </Link>
            <Link to={stageLink('/sop/qc-dispatch', selectedId)} className="np-btn np-btn-primary">
              Next: Stage 4 · 4-Way QC &amp; Dispatch <ArrowRight size={15} />
            </Link>
          </div>
        </>
      )}
    </>
  );
}
