import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Package,
  Save,
  ShieldCheck,
  Truck,
  Wind,
} from 'lucide-react';
import { Reveal } from '../../components/motion.jsx';
import SopStageHeader from './SopStageHeader.jsx';
import { FINISH_PACK_CODES, fmtDate, stageLink, useSopOrder } from './sopContext.js';

const STAKEHOLDERS = [
  { key: 'marketing', label: 'Marketing Sign-Off', role: 'Commercial & order specs match' },
  { key: 'designer', label: 'Designer Sign-Off', role: 'Drawings, BOM & dimensions verified' },
  { key: 'customer', label: 'Customer Sign-Off', role: 'Client / FAT inspection approved' },
  { key: 'supervisor', label: 'Supervisor Sign-Off', role: 'Finishing, zero-defect & floor sign' },
];

/**
 * Stage 4 — ISO Clean Room FAT, 4-Way QC & Payment-Gated Dispatch (/sop/qc-dispatch).
 * Enforces Clean Room ISO/GMP FAT validation (HEPA H14, PAO/DOP, air velocity, DQ/IQ/OQ/PQ)
 * plus three crisp release gates before an order turns DISPATCH READY:
 *   Gate A: 4-Stakeholder QC Inspection (Marketing, Designer, Customer, Supervisor)
 *   Gate B: Final Finishing, Packing & Packing List
 *   Gate C: Advance + Against-PI Payment Confirmation (Accounts)
 */
export default function SopQcDispatchPage() {
  const ctx = useSopOrder();
  const { sop, metrics, catalogs, links, trail, selectedId, busy, loading, mutateSop } = ctx;

  const [qcNotes, setQcNotes] = useState({});
  const [qcNames, setQcNames] = useState({});
  const [packNo, setPackNo] = useState('');
  const [packCount, setPackCount] = useState('');
  const [crForm, setCrForm] = useState({
    isoClass: 'ISO Class 5 (Class 100 / GMP A)',
    hepaFilterGrade: 'H14 Mini-Pleat (99.995% @ 0.3µm)',
    hepaSerialNo: '',
    airVelocityMs: '',
    dopPaoLeakPct: '',
    diffPressurePa: '',
    noiseDb: '',
    luxLevel: '',
    particleCountPassed: false,
    validationPack: { dq: false, iq: false, oq: false, pq: false, calibrationCerts: false },
  });

  useEffect(() => {
    if (!sop) return;
    const c = sop.cleanRoomSpec || {};
    const vp = c.validationPack || {};
    setCrForm({
      isoClass: c.isoClass || 'ISO Class 5 (Class 100 / GMP A)',
      hepaFilterGrade: c.hepaFilterGrade || 'H14 Mini-Pleat (99.995% @ 0.3µm)',
      hepaSerialNo: c.hepaSerialNo || '',
      airVelocityMs: c.airVelocityMs || '',
      dopPaoLeakPct: c.dopPaoLeakPct || '',
      diffPressurePa: c.diffPressurePa || '',
      noiseDb: c.noiseDb || '',
      luxLevel: c.luxLevel || '',
      particleCountPassed: Boolean(c.particleCountPassed),
      validationPack: {
        dq: Boolean(vp.dq),
        iq: Boolean(vp.iq),
        oq: Boolean(vp.oq),
        pq: Boolean(vp.pq),
        calibrationCerts: Boolean(vp.calibrationCerts),
      },
    });
  }, [sop]);

  const catalogByCode = useMemo(
    () => new Map((catalogs?.prodSteps || []).map(c => [c.code, c])),
    [catalogs]
  );
  const stepByCode = useMemo(
    () => new Map((sop?.prodSteps || []).map(s => [s.code, s])),
    [sop]
  );

  const gate = sop?.dispatchGate || {};
  const blockers = useMemo(() => {
    if (!sop || !metrics) return [];
    const list = [];
    if (!metrics.qcAllSigned) list.push(`4-Way QC (${metrics.qcCount}/4 signed)`);
    const packingDone = stepByCode.get('F12')?.status === 'DONE' || Boolean(gate.packingListNo);
    if (!packingDone) list.push('Packing List (Step 12)');
    if (!gate.advancePaymentVerified) list.push('Advance Payment verification');
    if (!gate.againstPiPaymentVerified) list.push('Against-PI Balance Payment verification');
    return list;
  }, [sop, metrics, stepByCode, gate]);

  const saveCleanRoomValidation = async e => {
    e.preventDefault();
    await mutateSop(
      { cleanRoomSpec: crForm },
      'Clean Room ISO / GMP FAT & validation dossier saved.'
    );
  };

  const toggleQc = async (stakeholder, signed) => {
    await mutateSop(
      {
        qcSignoff: {
          stakeholder,
          signed,
          ...(qcNames[stakeholder]?.trim() ? { signedByName: qcNames[stakeholder].trim() } : {}),
          ...(qcNotes[stakeholder]?.trim() ? { remarks: qcNotes[stakeholder].trim() } : {}),
        },
      },
      signed ? `${stakeholder.toUpperCase()} QC sign-off recorded.` : `${stakeholder.toUpperCase()} QC sign-off revoked.`
    );
  };

  const toggleFinishStep = async (code, done) => {
    const meta = catalogByCode.get(code);
    await mutateSop(
      { prodStep: { code, status: done ? 'DONE' : 'PENDING' } },
      `${meta?.title || code} marked ${done ? 'done' : 'pending'}.`
    );
  };

  const savePacking = async e => {
    e.preventDefault();
    const nextNo = packNo.trim() || gate.packingListNo || '';
    const nextCount = packCount !== '' ? packCount : gate.packageCount;
    await mutateSop(
      {
        dispatchGate: {
          packingListNo: nextNo,
          ...(nextCount !== '' && nextCount !== undefined ? { packageCount: Number(nextCount) } : {}),
        },
        ...(nextNo ? { prodStep: { code: 'F12', status: 'DONE', note: `Packing List ${nextNo}` } } : {}),
      },
      'Packing list details saved.'
    );
    setPackNo('');
    setPackCount('');
  };

  const togglePayment = async (field, value) => {
    await mutateSop(
      { dispatchGate: { [field]: value } },
      value ? 'Payment gate verified.' : 'Payment verification unchecked.'
    );
  };

  return (
    <>
      <SopStageHeader
        currentStageKey="qc"
        title="Stage 4 · ISO Clean Room FAT, 4-Way QC & Dispatch"
        subtitle="Verify HEPA H14 PAO/DOP & DQ/IQ/OQ validation, collect mandatory sign-offs from Marketing, Designer, Customer, and Supervisor, and confirm Advance + Against-PI payments."
        ctx={ctx}
      />

      {loading && <p role="status">Loading QC &amp; Dispatch clearance…</p>}

      {sop && metrics && trail && (
        <>
          {!trail.fabComplete && (
            <div className="np-notice" role="status">
              <AlertTriangle size={16} />
              <span>
                Stage 3 (Fabrication &amp; Surface Treatment) still has pending operations.{' '}
                <Link to={stageLink('/sop/fabrication', selectedId)} style={{ fontWeight: 650, color: 'var(--np-accent)' }}>
                  Review Fabrication →
                </Link>
              </span>
            </div>
          )}

          {/* Live Dispatch Readiness Banner */}
          <section className={`nsop-spotlight${metrics.dispatchReady ? ' is-complete' : ''}`} role="status">
            <div className="nsop-spotlight-head">
              <div>
                <div className="np-kicker" style={{ color: metrics.dispatchReady ? 'var(--np-green)' : 'var(--np-accent)' }}>
                  {metrics.dispatchReady ? 'All 3 Dispatch Gates Cleared ✓' : 'Dispatch Gate Status'}
                </div>
                <h2>
                  {metrics.dispatchReady
                    ? 'DISPATCH READY — Cleared for Vehicle & Invoice'
                    : `${blockers.length} gate${blockers.length === 1 ? '' : 's'} remaining before Dispatch`}
                </h2>
                <p>
                  {metrics.dispatchReady
                    ? `4-Stakeholder QC, Packing List (${gate.packingListNo || 'complete'}), Advance Payment, and Against-PI Payment are all verified.`
                    : `Remaining: ${blockers.join(' · ')}.`}
                </p>
              </div>
              <Link
                to="/dispatch/desk"
                className={metrics.dispatchReady ? 'np-btn np-btn-primary' : 'np-btn np-btn-secondary'}
              >
                <Truck size={15} /> Open Dispatch Desk <ExternalLink size={13} />
              </Link>
            </div>
          </section>

          {/* Clean Room ISO/GMP Validation & FAT Checklist (prominent for Clean Room orders, available on all tracks) */}
          <Reveal amount="some">
            <section className="np-panel" aria-label="Clean Room ISO and GMP validation checklist">
              <div className="np-head-small">
                <div>
                  <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <Wind size={18} style={{ color: 'var(--np-accent)' }} />
                    Clean Room ISO / GMP FAT &amp; DQ/IQ/OQ Validation Pack
                  </h2>
                  <p>Record HEPA H14 serial, PAO/DOP leak test (&lt;0.01%), airflow velocity (0.45 m/s ±20%), Magnehelic pressure, noise, lux, and validation certificates.</p>
                </div>
                <span className={metrics.cleanRoomValidationPct >= 100 ? 'np-status np-completed' : 'np-status np-in_progress'}>
                  Validation {metrics.cleanRoomValidationPct ?? 0}% ({metrics.cleanRoomChecksDone ?? 0}/{metrics.cleanRoomChecksTotal ?? 8})
                </span>
              </div>

              <form onSubmit={saveCleanRoomValidation} style={{ display: 'grid', gap: 12 }}>
                <div className="np-fields">
                  <label className="np-field">
                    <span>ISO / GMP Class</span>
                    <select value={crForm.isoClass} onChange={e => setCrForm(f => ({ ...f, isoClass: e.target.value }))}>
                      {(catalogs?.cleanRoomClasses || ['ISO Class 5 (Class 100 / GMP A)', 'ISO Class 6 (Class 1,000)', 'ISO Class 7 (Class 10,000 / GMP B-C)', 'ISO Class 8 (Class 100,000 / GMP D)']).map(c => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </label>
                  <label className="np-field">
                    <span>HEPA Filter Grade</span>
                    <select value={crForm.hepaFilterGrade} onChange={e => setCrForm(f => ({ ...f, hepaFilterGrade: e.target.value }))}>
                      {(catalogs?.hepaGrades || ['H14 Mini-Pleat (99.995% @ 0.3µm)', 'H13 Mini-Pleat (99.95% @ 0.3µm)', 'ULPA U15 (99.9995% @ 0.12µm)', 'Pre-Filter G4 + Fine F7/F9']).map(h => (
                        <option key={h} value={h}>{h}</option>
                      ))}
                    </select>
                  </label>
                  <label className="np-field">
                    <span>HEPA Filter Serial No.</span>
                    <input value={crForm.hepaSerialNo} onChange={e => setCrForm(f => ({ ...f, hepaSerialNo: e.target.value }))} placeholder="e.g. HEPA-H14-2026-884" />
                  </label>
                  <label className="np-field">
                    <span>Air Velocity (Target 0.45 m/s)</span>
                    <input value={crForm.airVelocityMs} onChange={e => setCrForm(f => ({ ...f, airVelocityMs: e.target.value }))} placeholder="e.g. 0.46 m/s" />
                  </label>
                  <label className="np-field">
                    <span>PAO / DOP Leak % (Target &lt;0.01%)</span>
                    <input value={crForm.dopPaoLeakPct} onChange={e => setCrForm(f => ({ ...f, dopPaoLeakPct: e.target.value }))} placeholder="e.g. 0.002%" />
                  </label>
                  <label className="np-field">
                    <span>Diff. Pressure (Magnehelic Pa)</span>
                    <input value={crForm.diffPressurePa} onChange={e => setCrForm(f => ({ ...f, diffPressurePa: e.target.value }))} placeholder="e.g. 22 Pa" />
                  </label>
                  <label className="np-field">
                    <span>Noise Level (Target &lt;65 dB)</span>
                    <input value={crForm.noiseDb} onChange={e => setCrForm(f => ({ ...f, noiseDb: e.target.value }))} placeholder="e.g. 58 dB" />
                  </label>
                  <label className="np-field">
                    <span>Illumination (Target &gt;300 Lux)</span>
                    <input value={crForm.luxLevel} onChange={e => setCrForm(f => ({ ...f, luxLevel: e.target.value }))} placeholder="e.g. 420 Lux" />
                  </label>
                </div>

                <div className="np-row" style={{ gap: 14, justifyContent: 'space-between' }}>
                  <div className="np-row" style={{ gap: 12 }}>
                    <label className="np-check">
                      <input type="checkbox" checked={crForm.particleCountPassed} onChange={e => setCrForm(f => ({ ...f, particleCountPassed: e.target.checked }))} />
                      <span>Particle Count Passed</span>
                    </label>
                    {[
                      ['dq', 'DQ Ready'],
                      ['iq', 'IQ Ready'],
                      ['oq', 'OQ Ready'],
                      ['pq', 'PQ Ready'],
                      ['calibrationCerts', 'Calibration Certs Attached'],
                    ].map(([k, label]) => (
                      <label key={k} className="np-check">
                        <input
                          type="checkbox"
                          checked={Boolean(crForm.validationPack?.[k])}
                          onChange={e => setCrForm(f => ({ ...f, validationPack: { ...f.validationPack, [k]: e.target.checked } }))}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                  <button type="submit" className="np-btn np-btn-primary np-btn-sm" disabled={busy}>
                    <Save size={14} /> Save Validation Pack
                  </button>
                </div>
              </form>
            </section>
          </Reveal>

          {/* Gate A: 4-Stakeholder QC Sign-Off Board */}
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <ShieldCheck size={18} style={{ color: 'var(--np-accent)' }} />
                  Gate A · 4-Stakeholder Quality Inspection ({metrics.qcCount}/4)
                </h2>
                <p>Every finished National order requires joint sign-off from Marketing, Designer, Customer, and Supervisor.</p>
              </div>
              <span className={metrics.qcAllSigned ? 'np-status np-completed' : 'np-status np-in_progress'}>
                {metrics.qcAllSigned ? 'All 4 Signed ✓' : `${4 - metrics.qcCount} Pending`}
              </span>
            </div>

            <div className="nsop-qc-grid">
              {STAKEHOLDERS.map(st => {
                const rec = sop.qcSignoffs?.[st.key] || {};
                const signed = Boolean(rec.signed);
                return (
                  <div key={st.key} className={`nsop-qc-card${signed ? ' is-signed' : ''}`}>
                    <div className="nsop-gate-head">
                      <strong>{st.label}</strong>
                      <span className={signed ? 'np-status np-completed' : 'np-status np-tendering'}>
                        {signed ? 'Signed ✓' : 'Pending'}
                      </span>
                    </div>
                    <small style={{ color: 'var(--np-muted)' }}>{st.role}</small>
                    {signed ? (
                      <>
                        <div style={{ fontSize: 12.5, color: 'var(--np-green)', fontWeight: 600 }}>
                          {rec.signedByName || 'Signed'} · {fmtDate(rec.signedAt)}
                        </div>
                        {rec.remarks && <small>Remarks: {rec.remarks}</small>}
                        <button
                          type="button"
                          disabled={busy}
                          className="np-btn np-btn-secondary np-btn-sm"
                          style={{ marginTop: 'auto', alignSelf: 'flex-start' }}
                          onClick={() => toggleQc(st.key, false)}
                        >
                          Revoke Sign-Off
                        </button>
                      </>
                    ) : (
                      <>
                        <input
                          aria-label={`${st.label} signatory`}
                          placeholder="Signatory name (optional)"
                          value={qcNames[st.key] || ''}
                          onChange={e => setQcNames(prev => ({ ...prev, [st.key]: e.target.value }))}
                          style={{ padding: '7px 10px', borderRadius: 9, border: '1px solid var(--np-border-strong)', background: 'var(--np-surface)', color: 'var(--np-ink)', fontSize: 12.5 }}
                        />
                        <input
                          aria-label={`${st.label} remarks`}
                          placeholder="Inspection remarks (optional)"
                          value={qcNotes[st.key] || ''}
                          onChange={e => setQcNotes(prev => ({ ...prev, [st.key]: e.target.value }))}
                          style={{ padding: '7px 10px', borderRadius: 9, border: '1px solid var(--np-border-strong)', background: 'var(--np-surface)', color: 'var(--np-ink)', fontSize: 12.5 }}
                        />
                        <button
                          type="button"
                          disabled={busy}
                          className="np-btn np-btn-primary np-btn-sm"
                          style={{ marginTop: 'auto', alignSelf: 'flex-start' }}
                          onClick={() => toggleQc(st.key, true)}
                        >
                          <CheckCircle2 size={14} /> Record Sign-Off
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Gate B & Gate C side by side */}
          <div className="nsop-gate-grid">
            <section className="nsop-gate-card">
              <div className="nsop-gate-head">
                <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Package size={17} style={{ color: 'var(--np-accent)' }} />
                  Gate B · Final Finishing &amp; Packing List
                </h3>
              </div>
              <div className="nsop-check-list">
                {FINISH_PACK_CODES.map(code => {
                  const meta = catalogByCode.get(code) || { code, num: code, title: code, desc: '' };
                  const isDone = stepByCode.get(code)?.status === 'DONE';
                  return (
                    <div key={code} className={`nsop-check-item${isDone ? ' is-done' : ''}`}>
                      <div className="nsop-check-body">
                        <strong>{meta.num}. {meta.title}</strong>
                        <small>{meta.desc}</small>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        className={isDone ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                        onClick={() => toggleFinishStep(code, !isDone)}
                      >
                        {isDone ? 'Done ✓' : 'Mark Done'}
                      </button>
                    </div>
                  );
                })}
              </div>
              <form className="nsop-inline-form" onSubmit={savePacking} style={{ paddingTop: 6 }}>
                <label className="np-field">
                  <span>Packing List No.</span>
                  <input
                    value={packNo}
                    onChange={e => setPackNo(e.target.value)}
                    placeholder={gate.packingListNo || 'e.g. PL-2026-088'}
                  />
                </label>
                <label className="np-field">
                  <span>Packages</span>
                  <input
                    type="number"
                    min="0"
                    value={packCount}
                    onChange={e => setPackCount(e.target.value)}
                    placeholder={String(gate.packageCount ?? 0)}
                  />
                </label>
                <button type="submit" className="np-btn np-btn-secondary" disabled={busy}>
                  Save Packing List
                </button>
              </form>
            </section>

            <section className="nsop-gate-card">
              <div className="nsop-gate-head">
                <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <CreditCard size={17} style={{ color: 'var(--np-green)' }} />
                  Gate C · Accounts Payment Clearance
                </h3>
              </div>
              <p style={{ margin: 0, color: 'var(--np-muted)', fontSize: 13 }}>
                No order leaves National factory until Accounts confirms both Advance Payment and Against-PI Balance Payment.
              </p>

              <div className="nsop-check-list">
                <div className={`nsop-check-item${gate.advancePaymentVerified ? ' is-done' : ''}`}>
                  <div className="nsop-check-body">
                    <strong>Advance Payment Received</strong>
                    <small>Initial order advance verified in Accounts bank receipt.</small>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    className={gate.advancePaymentVerified ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                    onClick={() => togglePayment('advancePaymentVerified', !gate.advancePaymentVerified)}
                  >
                    {gate.advancePaymentVerified ? 'Verified ✓' : 'Verify Advance'}
                  </button>
                </div>

                <div className={`nsop-check-item${gate.againstPiPaymentVerified ? ' is-done' : ''}`}>
                  <div className="nsop-check-body">
                    <strong>Balance / Against-PI Payment Cleared</strong>
                    <small>Final payment against Proforma Invoice cleared prior to dispatch.</small>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    className={gate.againstPiPaymentVerified ? 'np-btn np-btn-secondary np-btn-sm' : 'np-btn np-btn-primary np-btn-sm'}
                    onClick={() => togglePayment('againstPiPaymentVerified', !gate.againstPiPaymentVerified)}
                  >
                    {gate.againstPiPaymentVerified ? 'Cleared ✓' : 'Verify Against PI'}
                  </button>
                </div>
              </div>

              {gate.dispatchClearedByName && (
                <small style={{ color: 'var(--np-green)' }}>
                  Payment clearance signed by {gate.dispatchClearedByName} on {fmtDate(gate.dispatchClearedAt)}
                </small>
              )}

              {(links?.invoices?.length > 0 || links?.shipments?.length > 0) && (
                <div style={{ fontSize: 12.5, color: 'var(--np-muted)', paddingTop: 6, borderTop: '1px solid var(--np-border)' }}>
                  {links.invoices?.length > 0 && <div>Invoices: {links.invoices.map(i => `${i.number} (${i.status})`).join(', ')}</div>}
                  {links.shipments?.length > 0 && <div>Shipments: {links.shipments.map(s => `${s.number} (${s.status})`).join(', ')}</div>}
                </div>
              )}

              <div className="np-row" style={{ marginTop: 'auto', paddingTop: 6, gap: 8 }}>
                <Link to="/sales/receipts" className="np-btn np-btn-secondary np-btn-sm">
                  Customer Receipts <ExternalLink size={12} />
                </Link>
                <Link to="/sales/proforma" className="np-btn np-btn-secondary np-btn-sm">
                  Proforma Invoices <ExternalLink size={12} />
                </Link>
              </div>
            </section>
          </div>

          <div className="nsop-footer-nav">
            <Link to={stageLink('/sop/fabrication', selectedId)} className="np-btn np-btn-secondary">
              <ArrowLeft size={15} /> Back: Stage 3 · Fabrication &amp; Waste
            </Link>
            <Link to={stageLink('/sop/supervisor', selectedId)} className="np-btn np-btn-secondary">
              Log Supervisor Daily Report (DPR)
            </Link>
          </div>
        </>
      )}
    </>
  );
}
