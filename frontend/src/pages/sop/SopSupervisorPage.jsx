import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2,
  ClipboardCheck,
  HardHat,
  ShieldCheck,
} from 'lucide-react';
import SopStageHeader from './SopStageHeader.jsx';
import { fmtDate, stageLink, useSopOrder } from './sopContext.js';

/**
 * Dedicated Supervisor Daily Production Report (DPR), Safety PPE Compliance,
 * and 8-Point Supervisor Responsibility Charter (/sop/supervisor).
 */
export default function SopSupervisorPage() {
  const ctx = useSopOrder();
  const { sop, catalogs, selectedId, busy, loading, addDpr } = ctx;

  const [form, setForm] = useState({
    date: new Date().toISOString().slice(0, 10),
    supervisorName: '',
    assignedTeam: '',
    stageSummary: '',
    materialUsed: '',
    wastageRecorded: '',
    correctiveAction: '',
    safetyChecks: {
      gloves: true,
      helmet: true,
      shoes: true,
      safePractices: true,
    },
  });

  const toggleSafety = key => {
    setForm(f => ({
      ...f,
      safetyChecks: { ...f.safetyChecks, [key]: !f.safetyChecks[key] },
    }));
  };

  const handleSubmit = async e => {
    e.preventDefault();
    if (!form.stageSummary.trim()) return;
    const ok = await addDpr({
      ...form,
      supervisorName: form.supervisorName.trim() || sop?.supervisorName || undefined,
      stageSummary: form.stageSummary.trim(),
    });
    if (ok) {
      setForm(f => ({
        ...f,
        stageSummary: '',
        materialUsed: '',
        wastageRecorded: '',
        correctiveAction: '',
      }));
    }
  };

  const duties = catalogs?.supervisorDuties || [];
  const reports = sop?.dailyReports || [];

  return (
    <>
      <SopStageHeader
        currentStageKey="supervisor"
        title="Supervisor DPR & Safety PPE"
        subtitle="Log daily shopfloor work allocation, raw material usage, sheet wastage, corrective actions, and mandatory PPE safety checks (Gloves, Helmet, Safety Shoes)."
        ctx={ctx}
      />

      {loading && <p role="status">Loading supervisor log…</p>}

      {sop && (
        <>
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <HardHat size={18} style={{ color: 'var(--np-accent)' }} />
                  Log Daily Production Report (DPR)
                </h2>
                <p>Recorded against {sop.salesOrderNumber} ({sop.customerName || 'Order'}) with audit timestamp.</p>
              </div>
              <Link to={stageLink('/sop/fabrication', selectedId)} className="np-btn np-btn-secondary np-btn-sm">
                Open Fabrication Trail
              </Link>
            </div>

            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="nsop-inline-form">
                <label className="np-field">
                  <span>Date</span>
                  <input
                    type="date"
                    required
                    value={form.date}
                    onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
                  />
                </label>
                <label className="np-field">
                  <span>Supervisor Name</span>
                  <input
                    value={form.supervisorName}
                    onChange={e => setForm(f => ({ ...f, supervisorName: e.target.value }))}
                    placeholder={sop.supervisorName || 'Assigned supervisor'}
                  />
                </label>
                <label className="np-field">
                  <span>Assigned Floor Team / Operators</span>
                  <input
                    value={form.assignedTeam}
                    onChange={e => setForm(f => ({ ...f, assignedTeam: e.target.value }))}
                    placeholder="e.g. Ramesh (TIG), Amit (CNC Bending)"
                  />
                </label>
              </div>

              <label className="np-field">
                <span>Daily Work Progress &amp; Stage Summary *</span>
                <textarea
                  required
                  rows={3}
                  value={form.stageSummary}
                  onChange={e => setForm(f => ({ ...f, stageSummary: e.target.value }))}
                  placeholder="Describe cutting, punching, welding, polishing or assembly completed today against drawings…"
                />
              </label>

              <div className="nsop-inline-form">
                <label className="np-field">
                  <span>Material Used Today</span>
                  <input
                    value={form.materialUsed}
                    onChange={e => setForm(f => ({ ...f, materialUsed: e.target.value }))}
                    placeholder="e.g. 6 SS 304 sheets, 2 boxes TIG rods"
                  />
                </label>
                <label className="np-field">
                  <span>Wastage / Offcuts Recorded</span>
                  <input
                    value={form.wastageRecorded}
                    onChange={e => setForm(f => ({ ...f, wastageRecorded: e.target.value }))}
                    placeholder="e.g. 8 kg SS offcut returned (Receipt SR-019)"
                  />
                </label>
                <label className="np-field">
                  <span>Quality / Corrective Action</span>
                  <input
                    value={form.correctiveAction}
                    onChange={e => setForm(f => ({ ...f, correctiveAction: e.target.value }))}
                    placeholder="Zero defects / rework action taken…"
                  />
                </label>
              </div>

              <div>
                <div style={{ fontSize: 12, fontWeight: 650, color: 'var(--np-muted)', marginBottom: 6 }}>
                  MANDATORY SHOPFLOOR SAFETY PPE CHECKLIST
                </div>
                <div className="nsop-ppe-grid">
                  {[
                    ['gloves', 'Safety Gloves worn'],
                    ['helmet', 'Safety Helmet worn'],
                    ['shoes', 'Safety Shoes worn'],
                    ['safePractices', 'Safe machine & welding practices verified'],
                  ].map(([k, label]) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={Boolean(form.safetyChecks[k])}
                        onChange={() => toggleSafety(k)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <button type="submit" className="np-btn np-btn-primary" disabled={busy}>
                  <ClipboardCheck size={15} /> Save Daily Production Report
                </button>
              </div>
            </form>
          </section>

          {/* DPR History */}
          <section className="np-panel">
            <div className="np-head-small">
              <div>
                <h2>Daily Production Report History ({reports.length})</h2>
                <p>Chronological record of floor supervision, wastage notes, and PPE compliance.</p>
              </div>
            </div>

            {!reports.length ? (
              <p style={{ color: 'var(--np-muted)' }}>No Daily Production Reports logged for this order yet.</p>
            ) : (
              <div className="nsop-check-list">
                {reports.map((rep, idx) => {
                  const ppe = rep.safetyChecks || {};
                  const allSafe = ppe.gloves && ppe.helmet && ppe.shoes && ppe.safePractices;
                  return (
                    <article key={rep._id || idx} className="nsop-check-item">
                      <div className="nsop-check-body">
                        <div className="np-row" style={{ justifyContent: 'flex-start', gap: 8 }}>
                          <strong>{fmtDate(rep.date)} · {rep.supervisorName}</strong>
                          <span className={allSafe ? 'np-status np-completed' : 'np-status np-error'}>
                            <ShieldCheck size={12} style={{ marginRight: 3 }} />
                            {allSafe ? 'PPE 100% Verified' : 'PPE Gap Noted'}
                          </span>
                          {rep.assignedTeam && <small>Team: {rep.assignedTeam}</small>}
                        </div>
                        <div style={{ fontSize: 13.5, marginTop: 4 }}>{rep.stageSummary}</div>
                        <div className="np-row" style={{ justifyContent: 'flex-start', gap: 14, marginTop: 4 }}>
                          {rep.materialUsed && <small><strong>Material:</strong> {rep.materialUsed}</small>}
                          {rep.wastageRecorded && <small><strong>Wastage:</strong> {rep.wastageRecorded}</small>}
                          {rep.correctiveAction && <small><strong>Corrective action:</strong> {rep.correctiveAction}</small>}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* 8-Point Supervisor Responsibility Charter */}
          {duties.length > 0 && (
            <details className="np-panel">
              <summary style={{ cursor: 'pointer', fontWeight: 680, fontSize: 15 }}>
                National Enterprises — 8-Point Supervisor Charter &amp; Responsibilities
              </summary>
              <div className="nsop-gate-grid" style={{ marginTop: 14 }}>
                {duties.map(d => (
                  <div key={d.num} className="nsop-gate-card" style={{ boxShadow: 'none' }}>
                    <div className="nsop-gate-head">
                      <h3>{d.num}. {d.title}</h3>
                      <CheckCircle2 size={15} style={{ color: 'var(--np-green)' }} />
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: 'var(--np-muted)', lineHeight: 1.55 }}>
                      {(d.points || []).map((pt, i) => <li key={i}>{pt}</li>)}
                    </ul>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </>
  );
}
