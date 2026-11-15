import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Check, PackageCheck, Send, X, ShoppingCart } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, StatusPill, Skeleton, Modal, Field, TextArea, fmtDate, fmtDateTime } from "../../components/primitives.jsx";
import PrintButton from "../../components/PrintButton.jsx";
import ItemCell from "../../components/ItemCell.jsx";

/** One store requisition: lines with requested / issued / free now, and the actions its state allows. */
export default function StoreRequisitionDetail() {
  const { id } = useParams();
  const { can, user } = useAuth();
  const toast = useToast();
  const { data: r, loading, reload } = useResource(`/store/requisitions/${id}`, null, { live: ["StoreRequisition", "MaterialIssue", "StockLedgerEntry"] });
  const [busy, setBusy] = useState(false);
  const [issueQty, setIssueQty] = useState({});
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");

  if (loading && !r) return <Skeleton height={260} />;
  if (!r) return null;

  const act = async (fn, msg) => { setBusy(true); try { await fn(); } catch { /* toast shown */ } finally { setBusy(false); reload(); } return msg; };
  const mine = String(r.createdBy?._id || r.createdBy) === String(user?.id || user?._id);
  const openQty = (l) => Math.max(0, Number(l.requestedQty) - Number(l.issuedQty || 0));
  const canIssue = ["APPROVED", "PARTIAL"].includes(r.status) && can("inventory.post");
  /* Something open is not covered by free stock or an earlier PR from this requisition. */
  const shortBy = (l) => Math.max(0, openQty(l) - Math.max(0, Number(l.freeNow ?? 0)) - Number(l.onPrQty || 0));
  const needsPr = !["CANCELLED", "COMPLETED", "REJECTED"].includes(r.status) && r.lines.some((l) => l.freeNow != null && shortBy(l) > 0);

  return (
    <>
      <PageHeader eyebrow="Store requisition" title={r.number}
        subtitle={r.mode === "MANUAL"
          ? <>Manual · for {r.departmentName || r.chargeTo} · raised by {r.createdBy?.name || "—"} on {fmtDate(r.date)}</>
          : <>For <Link to={`/workflow/work-orders/${r.workOrder}/material`}>{r.workOrderNumber}</Link>{r.salesOrderNumber ? ` · ${r.salesOrderNumber}` : ""} · raised by {r.createdBy?.name || "—"} on {fmtDate(r.date)}</>}
        actions={<div className="btn-row">
          <StatusPill value={r.status} />
          <PrintButton path={`store-requisitions/${id}`} />
          {["DRAFT", "REJECTED"].includes(r.status) && can("production.create", "inventory.create") && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => post(`/store/requisitions/${id}/submit`, {}, { notify: "Requisition submitted" }))}><Send size={14} /> Submit</button>}
          {r.status === "PENDING_APPROVAL" && can("inventory.approve") && !mine && <>
            <button className="btn btn-primary" disabled={busy} onClick={() => act(() => post(`/store/requisitions/${id}/decision`, { action: "APPROVE" }, { notify: "Approved" }))}><Check size={14} /> Approve</button>
            <button className="btn btn--danger" disabled={busy} onClick={() => act(() => post(`/store/requisitions/${id}/decision`, { action: "REJECT" }, { notify: "Rejected" }))}><X size={14} /> Reject</button>
          </>}
          {canIssue && <button className="btn btn-primary" disabled={busy} onClick={() => act(() => post(`/store/requisitions/${id}/issue`, { lines: Object.keys(issueQty).length ? Object.entries(issueQty).map(([line, quantity]) => ({ line, quantity: Number(quantity) })) : undefined }, { notify: "Material issued" }))}><PackageCheck size={14} /> {Object.keys(issueQty).length ? "Issue entered quantities" : "Issue all open"}</button>}
          {needsPr && can("inventory.create", "inventory.update") && <button className="btn btn-signal" disabled={busy} onClick={() => act(async () => {
            /* Raised and sent to purchase in one act; the toast says what the server did. */
            const { data: out } = await post(`/store/requisitions/${id}/purchase-requisition`, { send: true }, { silent: true });
            const pr = out?.purchaseRequisition;
            if (out?.sent) toast.success(`${pr?.number || "Purchase requisition"} raised and sent to purchase`);
            else toast.warn(`${pr?.number || "The purchase requisition"} was raised as a draft`, out?.sendError || "Open it and send it to purchase.");
            return out;
          })}><ShoppingCart size={14} /> Raise PR and send to purchase</button>}
          {!["CANCELLED", "COMPLETED"].includes(r.status) && can("production.cancel", "inventory.cancel") && <button className="btn btn--ghost" disabled={busy} onClick={() => setCancelling(true)}>Cancel</button>}
        </div>} />
      {r.status === "PENDING_APPROVAL" && mine && <div className="notice notice--info">Waiting for approval by someone other than you.</div>}
      <Panel title="Lines" padded={false}>
        <div className="table-wrap"><table className="grid-table">
          <thead><tr><th>Item</th><th className="right">Requested</th><th className="right">Issued</th><th className="right">Open</th><th className="right">Free now</th><th className="right">On PR</th>{canIssue && <th className="right">Issue now</th>}</tr></thead>
          <tbody>{r.lines.map((l) => (
            <tr key={l._id}>
              <td><ItemCell name={l.description} sku={l.sku} /></td>
              <td className="right cell-num">{l.requestedQty} {l.uom}</td>
              <td className="right cell-num">{l.issuedQty || 0}</td>
              <td className="right cell-num">{openQty(l)}</td>
              <td className={`right cell-num${l.freeNow != null && l.freeNow < openQty(l) ? " cr-late" : ""}`}>{l.freeNow ?? "—"}</td>
              <td className="right cell-num">{l.onPrQty || 0}</td>
              {canIssue && <td className="right">{openQty(l) > 0 ? <input className="input input--num" type="number" min="0" max={openQty(l)} step="any" placeholder={String(openQty(l))} value={issueQty[l._id] ?? ""} onChange={(e) => setIssueQty((q) => { const n = { ...q }; if (e.target.value === "") delete n[l._id]; else n[l._id] = e.target.value; return n; })} style={{ width: 90 }} /> : "—"}</td>}
            </tr>
          ))}</tbody>
        </table></div>
      </Panel>
      <div className="ps-grid" style={{ marginTop: 12 }}>
        <div className="ps-stat"><dt>Purpose</dt><dd className="cr-small">{r.purpose || "—"}</dd></div>
        <div className="ps-stat"><dt>Needed by</dt><dd>{fmtDate(r.requiredBy)}</dd></div>
        {r.purchaseRequisitionNumbers?.length > 0 && <div className="ps-stat"><dt>Purchase requisitions</dt><dd className="mono-xs">{r.purchaseRequisitions.map((pid, i) => <Link key={pid} to={`/inventory/purchase-requisitions/${pid}`} style={{ marginRight: 6 }}>{r.purchaseRequisitionNumbers[i]}</Link>)}</dd></div>}
        <div className="ps-stat"><dt>Issue slips</dt><dd className="mono-xs">{r.issueNumbers?.length ? r.issueNumbers.join(", ") : "—"}</dd></div>
        {r.overrideReason && <div className="ps-stat"><dt>Over BOM because</dt><dd className="cr-small">{r.overrideReason}</dd></div>}
        {r.cancelReason && <div className="ps-stat"><dt>Cancelled because</dt><dd className="cr-small">{r.cancelReason}</dd></div>}
        <div className="ps-stat"><dt>Last change</dt><dd className="cr-small">{fmtDateTime(r.updatedAt)}</dd></div>
      </div>
      <Modal open={cancelling} onClose={() => setCancelling(false)} title={`Cancel ${r.number}`}
        footer={<><button className="btn btn--ghost" onClick={() => setCancelling(false)}>Keep it</button><button className="btn btn--danger" disabled={!reason.trim() || busy} onClick={() => act(() => post(`/store/requisitions/${id}/cancel`, { reason }, { notify: "Requisition cancelled" })).then(() => setCancelling(false))}>Cancel requisition</button></>}>
        <Field label="Reason"><TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </Modal>
    </>
  );
}
