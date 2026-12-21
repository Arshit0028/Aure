import { Link } from 'react-router-dom';
import { downloadXlsx } from '../lib/downloadXlsx.js';
import { Fragment, useCallback, useEffect, useState, useRef } from 'react';
import { useLive } from '../api/hooks.js';
import { getWorkingPlant } from '../api/client.js';
import { useParams, useNavigate } from 'react-router-dom';
import { Send, Check, X, Factory, Calculator, Pencil } from 'lucide-react';
import { get, post, put } from '../api/client.js';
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
  const [charges, setCharges] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const { can } = useAuth();

  const seq=useRef(0),scope=String(getWorkingPlant()||'all');
  const load = useCallback(async () => {
    const n=++seq.current;
    try {
      const [b, c] = await Promise.all([get(`/production/boms/${id}`), get(`/production/boms/${id}/cost`)]);
      if(n!==seq.current)return;
      setBom(b.data);
      setCost(c.data);
      if(b.data.approval?.requestId){const a=await get(`/approvals/${b.data.approval.requestId}`);if(n===seq.current)setApproval(a.data);}else setApproval(null);
    } catch (e) { toast.error(e); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id,scope]);

  useEffect(()=>{setBom(null);setCost(null);load();return()=>{seq.current++;};},[load]);
  useLive(['Grn','Item','Bom','PurchaseOrder','StockBalance','StockLedgerEntry','WorkOrder'],()=>{if(!drawer&&!charges&&!busy)load();});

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
            <table className="data grid-table">
              <thead><tr><th>Item</th><th className="right">Qty</th><th className="right">Scrap %</th><th className="right">Gross</th><th className="right">Rate</th><th className="right">Cost</th><th>Op</th></tr></thead>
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
                    <td className="right num" title={c.rateDetail || RATE_FROM[c.rateSource] || ''}>
                      {c.rate > 0 ? fmt.money(c.rate) : '—'}
                      {c.rateSource && c.rateSource !== 'NONE' && <span className="muted" style={{ display: 'block', fontSize: 10.5 }}>{c.rateDetail || RATE_TAG[c.rateSource]}</span>}
                    </td>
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
            <div className="card__head">
              <Calculator size={15} /><h2>Rolled-up cost</h2>
              {bom.status !== 'OBSOLETE' && (can('design.update') || can('costing.update')) && (
                <button className="btn btn--ghost btn--sm" style={{ marginLeft: 'auto' }} onClick={() => setCharges(true)}><Pencil size={13} /> Other charges</button>
              )}
            </div>
            <div className="card__body">
              <dl className="kv">
                <dt>Estimated material</dt><dd className="num">{fmt.money(cost?.materialCost ?? 0)}</dd>
                <dt>Live replacement material</dt><dd className="num">{cost?.livePurchase?.material!=null?fmt.money(cost.livePurchase.material):'Incomplete estimate'}</dd>
                <dt>Operations</dt><dd className="num">{fmt.money(cost?.operationCost ?? 0)}</dd>
                {(cost?.heads || []).map((h) => (
                  <Fragment key={h.key}>
                    <dt title={h.note || ''}>{h.label}{h.basis !== 'AMOUNT' && <span className="muted"> · {fmt.number(h.value, 2)}% of {h.basis === 'PCT_OF_MATERIAL' ? 'material' : 'works cost'}</span>}</dt>
                    <dd className="num">{fmt.money(h.amount)}</dd>
                  </Fragment>
                ))}
                {!(cost?.heads || []).length && <><dt>Other charges</dt><dd className="num muted">none set</dd></>}
                <dt style={{ fontWeight: 600, color: 'var(--text)' }}>{cost?.pricing?.unpriced?.length || cost?.pricing?.unconverted?.length ? 'Partial cost per unit' : 'Total per unit'}</dt>
                <dd className="num" style={{ fontWeight: 600 }}>{fmt.money(cost?.unitCost ?? 0)}</dd>
              </dl>
              {cost?.livePurchase&&<details style={{marginTop:12}}><summary>Open orders and posted receipts · {cost.livePurchase.missing} unpriced</summary>{cost.livePurchase.lines.map((l,i)=><div key={i} className="muted" style={{fontSize:12,marginTop:5}}>{bom.components[i]?.item?.sku||'Component '+(i+1)} — {l.latest?`${fmt.money(l.latest.rate)} · ${l.latest.supplier||'Supplier unavailable'} · ${l.latest.number || l.latest.grn}`:'No comparable purchase'}{l.value!=null?` · ${fmt.money(l.value)}`:''}</div>)}<p className="muted" style={{fontSize:12}}>Live estimate only. Approved BOM rates and historical WO costs are not changed.</p></details>}
              {cost?.pricing && (
                <p style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 10 }}>
                  {cost.pricing.fromBom} line{cost.pricing.fromBom === 1 ? '' : 's'} at the BOM's own rate
                  {cost.pricing.fromItem ? `, ${cost.pricing.fromItem} from stock, purchases or standard costs` : ''}
                  {cost.pricing.unpriced?.length ? `, ${cost.pricing.unpriced.length} with no rate anywhere (${cost.pricing.unpriced.slice(0, 3).join(', ')}${cost.pricing.unpriced.length > 3 ? '…' : ''}) — excluded from this partial estimate` : ''}
                  {cost.pricing.unconverted?.length ? `; ${cost.pricing.unconverted.length} left out: unit does not convert` : ''}.
                </p>
              )}
              <p className="mono" style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 6 }}>
                Per {bom.item?.sku ? `${bom.item.sku} ` : ''}unit made. A line is costed at the BOM's own rate (from its Excel or the editor); a line without one at the item's
                average purchase cost, else its standard cost. Other charges are set by Design / costing.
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
          <table className="data grid-table">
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
      <ChargesDrawer open={charges} onClose={() => setCharges(false)} bom={bom} heads={cost?.heads || []} onSaved={(c) => { setCost(c); setCharges(false); }} />
    </>
  );
}

const RATE_TAG = { FIFO: 'FIFO stock', OPEN_PO: 'Approved PO', GRN: 'Posted receipt', BOM: 'BOM rate', MOVING_AVERAGE: 'avg purchase', STANDARD: 'standard', LAST_PURCHASE: 'last purchase' };
const RATE_FROM = {
  BOM: "The BOM's own price for this line",
  MOVING_AVERAGE: 'No BOM rate: the average purchase cost of the item',
  STANDARD: "No BOM rate: the item's standard cost",
  LAST_PURCHASE: 'No BOM rate: the last purchase rate of the item',
};

/* The heads a BOM can carry — the same as a work order's cost sheet (services/costing.js BOM_HEADS). */
const CHARGE_HEADS = [
  { key: 'labour', label: 'Labour' },
  { key: 'manufacturing', label: 'Manufacturing / machine' },
  { key: 'overhead', label: 'Factory overhead' },
  { key: 'transport', label: 'Transport / freight' },
  { key: 'packing', label: 'Packing' },
  { key: 'testing', label: 'Testing & certification' },
  { key: 'other', label: 'Other' },
];
const BASES = [
  { value: 'AMOUNT', label: '₹ per unit' },
  { value: 'PCT_OF_MATERIAL', label: '% of material' },
  { value: 'PCT_OF_WORKS_COST', label: '% of works cost' },
];

/** Design / costing: the other charges on this BOM, per unit made. Empty or zero = not charged. */
function ChargesDrawer({ open, onClose, bom, heads, onSaved }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    if (!open) return;
    const held = new Map(heads.map((h) => [h.key, h]));
    setRows(CHARGE_HEADS.map((h) => ({ ...h, basis: held.get(h.key)?.basis || 'AMOUNT', value: held.has(h.key) ? String(held.get(h.key).value) : '', note: held.get(h.key)?.note || '' })));
  }, [open, heads]);
  const set = (i, k, v) => setRows((x) => x.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <Drawer open={open} title="Other charges" subtitle={`${bom.number || bom.code} v${bom.version} · per unit made`} onClose={onClose}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn--primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            const r = await put(`/production/boms/${bom._id}/cost-heads`, { heads: rows.filter((h) => Number(h.value) > 0).map((h) => ({ key: h.key, basis: h.basis, value: Number(h.value), note: h.note })) });
            toast.success('Other charges saved');
            onSaved(r.data);
          } catch (e) { toast.error(e); } finally { setBusy(false); }
        }}>Save</button>
      </>}>
      <Banner tone="info">Added to the material and routing cost. A % of works cost is applied after the others, so the order does not matter.</Banner>
      <div style={{ height: 12 }} />
      {rows.map((h, i) => (
        <div key={h.key} style={{ display: 'grid', gridTemplateColumns: 'minmax(120px,1fr) 130px 110px', gap: 8, alignItems: 'end', marginBottom: 10 }}>
          <Field label={h.label}><input className="input" placeholder="Note (optional)" value={h.note} onChange={(e) => set(i, 'note', e.target.value)} /></Field>
          <Field label="Basis">
            <select className="select" aria-label={`${h.label} basis`} value={h.basis} onChange={(e) => set(i, 'basis', e.target.value)}>
              {BASES.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
            </select>
          </Field>
          <Field label={h.basis === 'AMOUNT' ? '₹' : '%'}><input className="input num" inputMode="decimal" aria-label={`${h.label} value`} value={h.value} onChange={(e) => set(i, 'value', e.target.value)} /></Field>
        </div>
      ))}
    </Drawer>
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
