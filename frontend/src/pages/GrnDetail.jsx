import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CheckCircle2, FileText, ShieldCheck } from 'lucide-react';
import { useResource } from '../api/hooks.js';
import { post } from '../api/client.js';
import { PageHeader, Panel, StatusPill, Skeleton, fmtDate, fmtNum, fmtMoney } from '../components/primitives.jsx';
import { FileUpload } from '../components/FileUpload.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import PrintButton from '../components/PrintButton.jsx';
import ItemCell from '../components/ItemCell.jsx';

export default function GrnDetail() {
  const { id } = useParams();
  const { data: grn, loading, reload } = useResource(`/purchase/grns/${id}`);
  const poId = grn?.purchaseOrder?._id || (typeof grn?.purchaseOrder === 'string' ? grn.purchaseOrder : '');
  const { data: files, reload: reloadFiles } = useResource('/files', { entityType: 'Grn', entityId: id });
  const { data: ledger, reload: reloadLedger } = useResource('/inventory/ledger', { referenceType: 'Grn', referenceId: id, limit: 50 });
  const { data: poBills } = useResource('/purchase/bills', { purchaseOrder: poId, limit: 50 }, { skip: !poId });
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const { can } = useAuth();

  if (loading || !grn) return <Skeleton height={280} />;

  const billableQty = (grn.lines || []).reduce((sum, l) => sum + Math.max(0, Number(l.acceptedQty ?? l.receivedQty ?? 0) - Number(l.billedQty || 0)), 0);
  const mayCreateBill = can('inventory.create', 'inventory.update', 'inventory.post', 'purchase.create', 'accounts.create');
  const grnBills = (poBills || []).filter((b) => String(b.grn) === String(grn._id) || (b.grns || []).some((g) => String(g?._id || g) === String(grn._id)));

  const postGrn = async () => {
    setBusy(true);
    try {
      const { data } = await post(`/purchase/grns/${id}/post`, {}, { headers: { 'Idempotency-Key': `grn-post-${id}` } });
      toast.success(`Stock updated from ${data.grn.number}`);
      reload(); reloadLedger();
    } catch (err) { toast.error(err); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Goods receipt"
        title={grn.number}
        subtitle={`${grn.supplier?.name || ''} · into ${grn.warehouse?.code || ''} · ${fmtDate(grn.date)}`}
        actions={
          <>
            <StatusPill value={grn.qcStatus} tone={grn.qcStatus === 'PENDING' ? 'signal' : undefined} />
            <StatusPill value={grn.status} />
            <PrintButton path={`grns/${grn._id}`} />
            {grn.status === 'DRAFT' && can('inventory.post') && (
              <button className="btn btn-signal" disabled={busy} onClick={postGrn}>
                <CheckCircle2 size={14} /> Post to stock
              </button>
            )}
            {grn.status === 'POSTED' && poId && billableQty > 0.0005 && mayCreateBill && (
              <Link className="btn btn-signal" to={`/purchase/bills/new?po=${poId}&grn=${grn._id}`}>
                <FileText size={14} /> Create vendor bill
              </Link>
            )}
          </>
        }
      />

      {grn.qcStatus === 'PENDING' && (
        <div className="banner" style={{ marginBottom: 14 }}>
          <ShieldCheck size={14} style={{ verticalAlign: -2 }} /> Inspection is still open on this receipt. Record the QC verdict before posting.
        </div>
      )}

      {grn.status === 'POSTED' && poId && billableQty > 0.0005 && mayCreateBill && (
        <div className="banner tone-ok" style={{ marginBottom: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span>
            <CheckCircle2 size={14} style={{ verticalAlign: -2 }} /> <strong>GRN completed.</strong> Ready to create the vendor bill for the received items and send to Accounts (auto-emails <code>accounts@nemrgroup.com</code>).
          </span>
          <Link className="btn btn-sm btn-signal" to={`/purchase/bills/new?po=${poId}&grn=${grn._id}`}>
            <FileText size={13} /> Create vendor bill &amp; send to Accounts
          </Link>
        </div>
      )}

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(300px, 1fr)', alignItems: 'start' }}>
        <div className="stack">
          <Panel title="Received lines" padded={false}>
            <div className="table-wrap">
              <table className="grid-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Batch</th>
                    <th className="right">Ordered</th>
                    <th className="right">Received</th>
                    <th className="right">Accepted</th>
                    <th className="right">Rejected</th>
                    <th className="right">Billed</th>
                    <th className="right">Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {grn.lines?.map((l, i) => (
                    <tr key={i}>
                      <td><ItemCell item={l.item} /></td>
                      <td className="cell-num">{l.batchNo || <span className="muted" title="Assigned when the GRN is posted">GRN number</span>}</td>
                      <td className="right cell-num">{fmtNum(l.orderedQty)}</td>
                      <td className="right cell-num">{fmtNum(l.receivedQty)}</td>
                      <td className="right cell-num">{fmtNum(l.acceptedQty)}</td>
                      <td className="right cell-num" style={{ color: l.rejectedQty > 0 ? 'var(--alert)' : undefined }}>{fmtNum(l.rejectedQty)}</td>
                      <td className="right cell-num">{fmtNum(l.billedQty || 0)}</td>
                      <td className="right cell-num">{fmtMoney(l.rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Stock ledger entries from this receipt" padded={false}>
            {(!ledger || ledger.length === 0) && (
              <div className="empty">Nothing posted yet. The ledger fills in the moment this receipt is posted.</div>
            )}
            {ledger?.length > 0 && (
              <div className="table-wrap">
                <table className="grid-table">
                  <thead>
                    <tr><th>Item</th><th>Warehouse</th><th className="right">Qty in</th><th className="right">Unit cost</th><th className="right">Balance after</th></tr>
                  </thead>
                  <tbody>
                    {ledger.map((e) => (
                      <tr key={e._id}>
                        <td><ItemCell item={e.item} />{e.batchNo ? <div className="muted cr-small mono-xs">batch {e.batchNo}</div> : null}</td>
                        <td className="cell-num">{e.warehouse?.code}</td>
                        <td className="right cell-num">{fmtNum(e.quantity)}</td>
                        <td className="right cell-num">{fmtMoney(e.unitCost)}</td>
                        <td className="right cell-num">{fmtNum(e.balanceAfter)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        <div className="stack">
          <Panel title="Receipt detail">
            <dl className="kv">
              <dt>Purchase order</dt>
              <dd className="cell-num">
                {poId ? <Link className="mono" to={`/purchase/orders/${poId}`}>{grn.purchaseOrder?.number || poId}</Link> : '—'}
              </dd>
              <dt>Supplier</dt><dd>{grn.supplier?.name}</dd>
              <dt>Warehouse</dt><dd>{grn.warehouse?.name}</dd>
              <dt>Supplier DC</dt><dd className="cell-num">{grn.supplierDcNumber || '—'}</dd>
              <dt>Vehicle</dt><dd className="cell-num">{grn.vehicleNumber || '—'}</dd>
              <dt>Posted</dt><dd>{grn.postedAt ? fmtDate(grn.postedAt) : 'Not posted'}</dd>
            </dl>
          </Panel>
          {grnBills.length > 0 && (
            <Panel title="Vendor bills for this receipt">
              <div className="stack" style={{ gap: 8 }}>
                {grnBills.map((b) => (
                  <div key={b._id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div>
                      <Link className="mono" to={`/purchase/bills/${b._id}`}><strong>{b.number}</strong></Link>
                      <div className="muted cr-small">{b.supplierBillNo || '—'} · {fmtMoney(b.grandTotal)}</div>
                    </div>
                    <StatusPill value={b.status} />
                  </div>
                ))}
              </div>
            </Panel>
          )}
          <Panel title="Evidence">
            <FileUpload category="grn" entityType="Grn" entityId={id} existing={files || []} onUploaded={reloadFiles} />
          </Panel>
        </div>
      </div>
    </>
  );
}
