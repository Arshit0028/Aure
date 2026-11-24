import { Link } from 'react-router-dom';
import { downloadXlsx } from '../lib/downloadXlsx.js';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Send, Check, X, Factory, Calculator } from 'lucide-react';
import { get, post } from '../api/client.js';
import { StatusPill, useToast, fmt, Drawer, Field, Banner } from '../components/ui.jsx';
import ApprovalTimeline from '../components/ApprovalTimeline.jsx';
import ItemCell from '../components/ItemCell.jsx';
import WhereUsed from '../components/WhereUsed.jsx';
import { useAuth } from '../auth/AuthContext.jsx';

export default function BomDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [bom, setBom] = useState(null);
  const [cost, setCost] = useState(null);
  const [approval, setApproval] = useState(null);
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const { can } = useAuth();

  const load = useCallback(async () => {
    try {
      const [b, c] = await Promise.all([get(`/production/boms/${id}`), get(`/production/boms/${id}/cost`)]);
      setBom(b.data);
      setCost(c.data);
      if (b.data.approval?.requestId) setApproval((await get(`/approvals/${b.data.approval.requestId}`)).data);
    } catch (e) { toast.error(e); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => { load(); }, [load]);

  async function run(fn, msg) {
    setBusy(true);
    try { await fn(); toast.success(msg); await load(); } catch (e) { toast.error(e); } finally { setBusy(false); }
  }

  if (!bom) return <div className="card"><div className="card__body"><div className="skeleton" style={{ height: 160 }} /></div></div>;

  return (
    <>
      <div className="page-head">
        <div>
          <h1><span className="mono">{bom.number || bom.code}</span> v{bom.version} · {bom.item?.name}</h1>
          <p>Makes {fmt.number(bom.quantity, 2)} · {bom.components.length} components · {bom.operations.length} operations</p>
        </div>
        <div className="page-head__actions">
          <StatusPill status={bom.status} />
          {['DRAFT', 'REJECTED'].includes(bom.status) && can('production.create') && (
            <button className="btn" disabled={busy} onClick={() => run(() => post(`/production/boms/${id}/submit`), 'BOM submitted for approval')}>
              <Send size={14} /> Submit
            </button>
          )}
          {bom.status === 'PENDING_APPROVAL' && can('production.approve') && (
            <>
              <button className="btn btn--danger" disabled={busy} onClick={() => run(() => post(`/production/boms/${id}/decision`, { action: 'REJECT' }), 'BOM rejected')}><X size={14} /> Reject</button>
              <button className="btn btn--primary" disabled={busy} onClick={() => run(() => post(`/production/boms/${id}/decision`, { action: 'APPROVE' }), 'BOM approved')}><Check size={14} /> Approve</button>
            </>
          )}
          <button className="btn" onClick={() => downloadXlsx(`/bom-engineering/boms/${id}/export`, `${bom.code}.xlsx`).catch((e) => toast?.error?.(e.message))}>Export to Excel</button>
          {['DRAFT', 'REJECTED'].includes(bom.status) && can('production.create', 'design.update') && (
            <Link className="btn" to={`/production/boms/${id}/edit`}>Edit components</Link>
          )}
          {bom.status === 'APPROVED' && can('production.create') && (
            <button className="btn btn--primary" onClick={() => setDrawer(true)}><Factory size={14} /> Create work order</button>
          )}
        </div>
      </div>

      {bom.status === 'APPROVED' && (
        <div style={{ marginBottom: 14 }}>
          <Banner tone="ok">This BOM is approved and locked. Changing the recipe means raising version {bom.version + 1}.</Banner>
        </div>
      )}

      <div className="grid grid--2">
        <div className="card">
          <div className="card__head"><h2>Components</h2></div>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Item</th><th className="right">Qty</th><th className="right">Scrap %</th><th className="right">Gross</th><th className="right">Cost</th><th>Op</th></tr></thead>
              <tbody>
                {(cost?.components || bom.components).map((c, i) => (
                  <tr key={i}>
                    <td>
                      <ItemCell name={c.item?.name || bom.components[i]?.item?.name} sku={c.item?.sku || bom.components[i]?.item?.sku} />
                      {c.isCritical && <span className="pill pill--rejected" style={{ marginLeft: 6 }}>critical</span>}
                    </td>
                    <td className="right num">{fmt.number(c.quantity, 3)}</td>
                    <td className="right num">{fmt.number(c.scrapPct, 1)}</td>
                    <td className="right num">{fmt.number(c.grossQuantity ?? c.quantity, 3)}</td>
                    <td className="right num">{c.lineCost != null ? fmt.money(c.lineCost) : '—'}</td>
                    <td className="mono">{c.operationSeq ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div className="card">
            <div className="card__head"><Calculator size={15} /><h2>Rolled-up cost</h2></div>
            <div className="card__body">
              <dl className="kv">
                <dt>Material</dt><dd className="num">{fmt.money(cost?.materialCost ?? bom.estimatedMaterialCost)}</dd>
                <dt>Operations</dt><dd className="num">{fmt.money(cost?.operationCost ?? bom.estimatedOperationCost)}</dd>
                <dt>Overhead</dt><dd className="num">{fmt.money(cost?.overheadCost ?? 0)}</dd>
                <dt style={{ fontWeight: 600, color: 'var(--text)' }}>Total per unit</dt>
                <dd className="num" style={{ fontWeight: 600 }}>{fmt.money(cost?.unitCost ?? 0)}</dd>
              </dl>
              <p className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 10 }}>
                Material uses each item's current moving-average cost, so this moves as purchase prices move.
              </p>
            </div>
          </div>

          <div className="card" style={{ marginTop: 14 }}>
            <div className="card__head"><h2>Approval</h2></div>
            <div className="card__body"><ApprovalTimeline request={approval} /></div>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card__head"><h2>Routing</h2></div>
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Seq</th><th>Operation</th><th>Work centre</th><th className="right">Setup (min)</th><th className="right">Run / unit</th><th className="right">Rate / hr</th><th>QC</th></tr></thead>
            <tbody>
              {bom.operations.map((op) => (
                <tr key={op.seq}>
                  <td className="mono">{op.seq}</td>
                  <td>{op.name}</td>
                  <td>{op.workCenter?.name || '—'}</td>
                  <td className="right num">{fmt.number(op.setupMinutes, 0)}</td>
                  <td className="right num">{fmt.number(op.runMinutesPerUnit, 0)}</td>
                  <td className="right num">{fmt.money(op.costPerHour)}</td>
                  <td>{op.inspectionRequired ? <span className="pill pill--info">required</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Every work order on this product's BOM versions, now or earlier, and what stands behind it. */}
      {bom.item?._id && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card__head"><h2>Where used</h2></div>
          <div className="card__body"><WhereUsed query={{ item: bom.item._id }} highlight={bom._id} /></div>
        </div>
      )}

      <WorkOrderDrawer open={drawer} onClose={() => setDrawer(false)} bom={bom} onCreated={(wo) => navigate(`/production/work-orders/${wo._id}`)} />
    </>
  );
}

function WorkOrderDrawer({ open, onClose, bom, onCreated }) {
  const [form, setForm] = useState({ quantity: 1, priority: 'NORMAL', plannedStart: '', plannedEnd: '', designApprovalRequired: true });
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  return (
    <Drawer open={open} title="Create work order" subtitle={`${bom.code} v${bom.version}`} onClose={onClose}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !form.quantity}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await post('/production/work-orders/from-bom', {
                bomId: bom._id,
                quantity: Number(form.quantity),
                priority: form.priority,
                plannedStart: form.plannedStart || undefined,
                plannedEnd: form.plannedEnd || undefined,
                designApprovalRequired: form.designApprovalRequired
              });
              toast.success(`Work order ${r.data.number} created as a draft`);
              onClose();
              onCreated(r.data);
            } catch (e) { toast.error(e); } finally { setBusy(false); }
          }}>Create draft</button>
      </>}>
      <Banner tone="info">Components and routing are exploded from this BOM with scrap allowances applied.</Banner>
      <div style={{ height: 14 }} />
      <Field label="Quantity to make"><input className="input num" type="number" min="1" step="0.01" value={form.quantity} onChange={set('quantity')} /></Field>
      <Field label="Priority">
        <select className="select" value={form.priority} onChange={set('priority')}>
          {['LOW', 'NORMAL', 'HIGH', 'URGENT'].map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      </Field>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field label="Planned start"><input className="input" type="date" value={form.plannedStart} onChange={set('plannedStart')} /></Field>
        <Field label="Planned end"><input className="input" type="date" value={form.plannedEnd} onChange={set('plannedEnd')} /></Field>
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
        <input type="checkbox" checked={form.designApprovalRequired} onChange={set('designApprovalRequired')} />
        Require an approved design package before release
      </label>
    </Drawer>
  );
}
