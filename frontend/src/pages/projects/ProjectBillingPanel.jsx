import { useMemo, useState } from 'react';
import { Receipt, CheckCircle2, ClipboardCheck, Sparkles, AlertTriangle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.jsx';
import { linePaise } from './annexure.js';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const money = v => inr.format(Number(v || 0) / 100);
const qty = v => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 6 });
const fmtDate = v => (v ? String(v).slice(0, 10) : '—');
const today = () => new Date().toISOString().slice(0, 10);

export default function ProjectBillingPanel({
  project: p,
  financials: fin,
  raBills = [],
  canManage = false,
  canOperate = false,
  closed = false,
  busy = false,
  run,
  AccountingHandoff,
}) {
  const { can } = useAuth();
  const canWrite = can('projects.update') || can('projects.create');
  const canDraft = canManage || canOperate;
  const [execForm, setExecForm] = useState({ point: '', quantity: '', reference: '', date: today() });
  const [execKey, setExecKey] = useState(() => crypto.randomUUID());

  const [billLines, setBillLines] = useState({});
  const [billMeta, setBillMeta] = useState({
    final: false,
    discountKind: 'FLAT',
    discountValue: '0',
    date: today(),
  });
  const [billKey, setBillKey] = useState(() => crypto.randomUUID());

  const canWork = ['IN_PROGRESS', 'TESTING'].includes(p.status);
  const canBillStage = ['IN_PROGRESS', 'TESTING', 'COMPLETED'].includes(p.status);
  const finalApproved = useMemo(
    () => (raBills || []).some(e => e.status === 'POSTED' && e.data?.final === true),
    [raBills],
  );

  const selectedExecPoint = useMemo(
    () => (p.points || []).find(x => String(x._id) === String(execForm.point)) || null,
    [p.points, execForm.point],
  );
  const execRemaining = selectedExecPoint
    ? Math.max(0, Math.max(selectedExecPoint.quantity, selectedExecPoint.executedLimit || 0) - (selectedExecPoint.executed || 0))
    : 0;

  const fillAllUnbilled = () => {
    const next = {};
    for (const pt of p.points || []) {
      const unbilled = Number(Math.max(0, (pt.executed || 0) - (pt.billed || 0)).toFixed(6));
      if (unbilled > 0) next[pt._id] = String(unbilled);
    }
    setBillLines(next);
  };

  const billPreview = useMemo(() => {
    let grossPaise = 0;
    const validLines = [];
    for (const pt of p.points || []) {
      const raw = String(billLines[pt._id] ?? '').trim();
      if (!raw) continue;
      const q = Number(raw);
      if (!Number.isFinite(q) || q <= 0) continue;
      const maxBillable = Number(Math.max(0, (pt.executed || 0) - (pt.billed || 0)).toFixed(6));
      const amt = linePaise(q, pt.rate);
      grossPaise += amt;
      validLines.push({ point: pt._id, code: pt.code, quantity: q, amt, exceeds: q > maxBillable + 1e-9 });
    }
    const dVal = Number(billMeta.discountValue || 0);
    let discountPaise = 0;
    if (Number.isFinite(dVal) && dVal > 0 && grossPaise > 0) {
      discountPaise = billMeta.discountKind === 'PERCENT'
        ? Math.round((grossPaise * Math.min(100, dVal)) / 100)
        : Math.min(grossPaise, Math.round(dVal * 100));
    }
    const netPaise = Math.max(0, grossPaise - discountPaise);
    return { validLines, grossPaise, discountPaise, netPaise, hasExceed: validLines.some(l => l.exceeds) };
  }, [p.points, billLines, billMeta]);

  async function submitExecution(e) {
    e.preventDefault();
    if (!execForm.point || !execForm.quantity) return;
    const ok = await run('/actions', {
      action: 'EXECUTION',
      requestKey: execKey,
      point: execForm.point,
      quantity: execForm.quantity,
      reference: execForm.reference,
      date: execForm.date,
    });
    if (ok) {
      setExecForm({ point: '', quantity: '', reference: '', date: today() });
      setExecKey(crypto.randomUUID());
    }
  }

  async function submitRaBill(e) {
    e.preventDefault();
    if (!billPreview.validLines.length || billPreview.hasExceed) return;
    const ok = await run('/actions', {
      action: 'RA_BILL',
      requestKey: billKey,
      final: billMeta.final,
      discountKind: billMeta.discountKind,
      discountValue: billMeta.discountValue || '0',
      date: billMeta.date,
      lines: billPreview.validLines.map(l => ({ point: l.point, quantity: String(l.quantity) })),
    });
    if (ok) {
      setBillLines({});
      setBillMeta(m => ({ ...m, final: false, discountValue: '0' }));
      setBillKey(crypto.randomUUID());
    }
  }

  return (
    <div className="np-billing-stack">
      <div className="np-panel">
        <div className="np-head-small">
          <div>
            <h2><Receipt size={19} /> Work done, RA bills &amp; final billing</h2>
            <p>Record measured site execution, raise Running Account (RA) bills or the Final Bill, and hand off approved bills to Accounts.</p>
          </div>
          {finalApproved && <span className="np-status np-completed">Final bill approved</span>}
        </div>

        <div className="np-metrics">
          <div className="np-metric">
            <span>Contract BOQ</span>
            <strong>{money(p.contractValue)}</strong>
            <small>{p.points.length} BOQ lines</small>
          </div>
          <div className="np-metric">
            <span>Work done (Executed)</span>
            <strong>{money(fin?.executedValue || 0)}</strong>
            <small>{p.contractValue ? `${(((fin?.executedValue || 0) * 100) / p.contractValue).toFixed(1)}% of BOQ` : '—'}</small>
          </div>
          <div className="np-metric">
            <span>Approved RA billed</span>
            <strong>{money(p.totalBilled)}</strong>
            <small>Discount {money(p.totalDiscount)}</small>
          </div>
          <div className="np-metric">
            <span>Ready to bill now</span>
            <strong>{money(fin?.unbilledExecutedValue || 0)}</strong>
            <small>Executed minus already billed</small>
          </div>
          <div className="np-metric">
            <span>Client receipts (IN)</span>
            <strong>{money(p.cashIn)}</strong>
            <small>Receivable {money(fin?.clientReceivable || 0)}</small>
          </div>
        </div>
      </div>

      {!closed && canWork && canWrite && (
        <div className="np-panel">
          <div className="np-head-small">
            <div>
              <h3><ClipboardCheck size={17} /> Record work done (Site measurement / MB)</h3>
              <p>Log executed quantity per BOQ point so it becomes immediately billable in your RA or Final Bill.</p>
            </div>
          </div>
          <form onSubmit={submitExecution} className="np-fields" style={{ alignItems: 'end' }}>
            <label className="np-field" style={{ gridColumn: 'span 2' }}>
              <span>BOQ point</span>
              <select
                required
                value={execForm.point}
                onChange={e => setExecForm(f => ({ ...f, point: e.target.value }))}
              >
                <option value="">Choose BOQ point…</option>
                {(p.points || []).map(x => (
                  <option key={x._id} value={x._id}>
                    {x.code} · {x.description.slice(0, 75)} (Done {qty(x.executed)} / {qty(x.quantity)} {x.uom})
                  </option>
                ))}
              </select>
            </label>
            <label className="np-field">
              <span>Executed qty {selectedExecPoint ? `(rem. ${qty(execRemaining)} ${selectedExecPoint.uom})` : ''}</span>
              <input
                type="number"
                step="any"
                min="0.000001"
                required
                placeholder="Quantity completed"
                value={execForm.quantity}
                onChange={e => setExecForm(f => ({ ...f, quantity: e.target.value }))}
              />
            </label>
            <label className="np-field">
              <span>MB / Measurement ref</span>
              <input
                placeholder="e.g. MB-04 / Site JMR"
                value={execForm.reference}
                onChange={e => setExecForm(f => ({ ...f, reference: e.target.value }))}
              />
            </label>
            <label className="np-field">
              <span>Date</span>
              <input
                type="date"
                value={execForm.date}
                onChange={e => setExecForm(f => ({ ...f, date: e.target.value }))}
              />
            </label>
            <button type="submit" className="np-btn np-btn-secondary" disabled={busy || !execForm.point || !execForm.quantity}>
              <CheckCircle2 size={15} /> Record work done
            </button>
          </form>
        </div>
      )}

      {!closed && canDraft && canWrite && !finalApproved && (
        <div className="np-panel">
          <div className="np-head-small">
            <div>
              <h3>Prepare RA Bill or Final Bill</h3>
              <p>Enter quantities from measured work done below. Approved RA bills update project billing, profit, and client receivables automatically.</p>
            </div>
            {canBillStage && (
              <button type="button" className="np-btn np-btn-secondary" disabled={busy} onClick={fillAllUnbilled}>
                <Sparkles size={15} /> Fill all unbilled work done
              </button>
            )}
          </div>

          {!canBillStage ? (
            <div className="np-notice" role="status">
              <AlertTriangle size={17} />
              <span>Project is currently in <b>{String(p.status).replaceAll('_', ' ')}</b>. Advance the project to <b>IN PROGRESS</b> (via Actions) before raising RA or Final bills.</span>
            </div>
          ) : (
            <form onSubmit={submitRaBill} style={{ display: 'grid', gap: 14 }}>
              <div className="tp-filter-pills" role="group" aria-label="Bill type">
                <button
                  type="button"
                  className={'tp-filter-pill' + (!billMeta.final ? ' is-active' : '')}
                  onClick={() => setBillMeta(m => ({ ...m, final: false }))}
                >
                  Running Account (RA) Bill
                </button>
                <button
                  type="button"
                  className={'tp-filter-pill' + (billMeta.final ? ' is-active' : '')}
                  onClick={() => {
                    setBillMeta(m => ({ ...m, final: true }));
                    fillAllUnbilled();
                  }}
                >
                  Final Bill {p.status !== 'COMPLETED' ? '(requires COMPLETED stage)' : ''}
                </button>
              </div>

              {billMeta.final && p.status !== 'COMPLETED' && (
                <div className="np-notice np-error" role="alert">
                  <AlertTriangle size={17} />
                  <span>Move the project stage to <b>COMPLETED</b> first before submitting the Final Bill. Final Bill automatically reconciles all remaining executed quantities.</span>
                </div>
              )}

              <div className="np-table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>BOQ Point</th>
                      <th>BOQ Qty</th>
                      <th>Work Done</th>
                      <th>Prev. Billed</th>
                      <th>Billable Now</th>
                      <th>Rate (₹)</th>
                      <th>Actual Cost</th>
                      <th>This Bill Qty</th>
                      <th>This Bill Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(p.points || []).map(x => {
                      const billable = Number(Math.max(0, (x.executed || 0) - (x.billed || 0)).toFixed(6));
                      const val = billLines[x._id] ?? '';
                      const num = Number(val);
                      const lineVal = Number.isFinite(num) && num > 0 ? linePaise(num, x.rate) : 0;
                      const exceeds = Number.isFinite(num) && num > billable + 1e-9;
                      return (
                        <tr key={x._id}>
                          <td>
                            <strong>{x.code}</strong>
                            <p>{x.description.slice(0, 95)}</p>
                          </td>
                          <td>{qty(x.quantity)} {x.uom}</td>
                          <td>{qty(x.executed)}</td>
                          <td>{qty(x.billed)}</td>
                          <td><b>{qty(billable)}</b></td>
                          <td>{money(x.rate * 100)}</td>
                          <td>{money((x.expenses || 0) + (x.materialCost || 0))}</td>
                          <td>
                            <input
                              type="number"
                              step="any"
                              min="0"
                              max={billable}
                              aria-label={`Bill quantity ${x.code}`}
                              placeholder={billable > 0 ? `Max ${qty(billable)}` : '0'}
                              disabled={billable <= 0}
                              value={val}
                              onChange={e => setBillLines(prev => ({ ...prev, [x._id]: e.target.value }))}
                              style={{ minWidth: 100, borderColor: exceeds ? 'var(--np-red)' : undefined }}
                            />
                            {exceeds && <small className="np-danger">Exceeds work done</small>}
                          </td>
                          <td><b>{lineVal > 0 ? money(lineVal) : '—'}</b></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="np-fields" style={{ alignItems: 'end' }}>
                <label className="np-field">
                  <span>Discount type</span>
                  <select value={billMeta.discountKind} onChange={e => setBillMeta(m => ({ ...m, discountKind: e.target.value }))}>
                    <option value="FLAT">Flat INR</option>
                    <option value="PERCENT">Percentage (%)</option>
                  </select>
                </label>
                <label className="np-field">
                  <span>Discount value</span>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={billMeta.discountValue}
                    onChange={e => setBillMeta(m => ({ ...m, discountValue: e.target.value }))}
                  />
                </label>
                <label className="np-field">
                  <span>Bill date</span>
                  <input
                    type="date"
                    value={billMeta.date}
                    onChange={e => setBillMeta(m => ({ ...m, date: e.target.value }))}
                  />
                </label>
                <div className="np-metric" style={{ padding: '10px 14px' }}>
                  <span>{billMeta.final ? 'Net Final Bill Value' : 'Net RA Bill Value'}</span>
                  <strong>{money(billPreview.netPaise)}</strong>
                  <small>Gross {money(billPreview.grossPaise)}{billPreview.discountPaise > 0 ? ` − Disc ${money(billPreview.discountPaise)}` : ''}</small>
                </div>
                <button
                  type="submit"
                  className="np-btn np-btn-primary"
                  disabled={busy || !billPreview.validLines.length || billPreview.hasExceed || (billMeta.final && p.status !== 'COMPLETED')}
                >
                  <CheckCircle2 size={16} /> {billMeta.final ? 'Submit Final Bill for approval' : 'Submit RA Bill for approval'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      <div className="np-panel">
        <div className="np-head-small">
          <div>
            <h3>RA &amp; Final Bill register ({raBills.length})</h3>
            <p>Track submitted, approved, and rejected RA / Final bills and link approved bills to statutory GST Sales Invoices in Accounts.</p>
          </div>
        </div>

        {!raBills.length ? (
          <p>No RA or Final bills raised on this project yet.</p>
        ) : (
          <div className="np-docs">
            {raBills.map(e => (
              <div className="np-event" key={e._id}>
                <div style={{ flex: 1 }}>
                  <div className="np-row" style={{ justifyContent: 'flex-start', gap: 8 }}>
                    <span className={'np-status np-' + String(e.status).toLowerCase()}>{e.status}</span>
                    <span className="tp-annex-badge">{e.data?.final ? 'FINAL BILL' : 'RA BILL'}</span>
                    <strong>{e.data?.number || 'RA Bill'}</strong>
                    <small>{fmtDate(e.date || e.createdAt)}</small>
                  </div>
                  <p style={{ marginTop: 6 }}>
                    Net <b>{money(e.data?.net ?? e.amount)}</b>
                    {e.data?.gross ? ` · Gross ${money(e.data.gross)}` : ''}
                    {e.data?.discount > 0 ? ` · Discount ${money(e.data.discount)}` : ''}
                    {' · '}{(e.data?.lines || []).length} BOQ line(s)
                  </p>
                  {(e.data?.lines || []).length > 0 && (
                    <details>
                      <summary>View bill line breakdown</summary>
                      {e.data.lines.map(l => (
                        <p key={l.point}>
                          <b>{l.code}</b>: {qty(l.quantity)} × ₹{qty(l.rate)} = {money(l.amount)}
                          {l.cumulativeBefore > 0 ? ` (prev. billed ${qty(l.cumulativeBefore)})` : ''}
                        </p>
                      ))}
                    </details>
                  )}
                  {AccountingHandoff && <AccountingHandoff event={e} project={p} run={run} busy={busy} />}
                </div>
                {!closed && e.status === 'PENDING' && can('projects.approve') && (
                  <div className="np-row">
                    <button type="button" className="np-btn np-btn-primary np-btn-sm" disabled={busy} onClick={() => run('/events/' + e._id + '/decision', { decision: 'APPROVE' })}>
                      Approve
                    </button>
                    <button type="button" className="np-btn np-btn-secondary np-btn-sm" disabled={busy} onClick={() => run('/events/' + e._id + '/decision', { decision: 'REJECT' })}>
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
