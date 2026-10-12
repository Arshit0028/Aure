import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, StatusPill, EmptyState, TableSkeleton, Modal, Field, TextInput, TextArea, fmtDate } from "../../components/primitives.jsx";

/**
 * Store Material Requisitions — production asks the store for material
 * against a work order's BOM. Lines come from the work order's BOM with what
 * it still needs and the free stock; asking for more than the BOM needs takes
 * a reason. The store issues against the approved requisition.
 */
const VIEWS = [["", "All"], ["DRAFT,PENDING_APPROVAL", "To approve"], ["APPROVED,PARTIAL", "To issue"], ["COMPLETED", "Issued"], ["CANCELLED,REJECTED", "Closed"]];

export default function StoreRequisitions() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [view, setView] = useState("");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const { data: rows, loading } = useResource("/store/requisitions", { status: view || undefined, search: search || undefined }, { live: ["StoreRequisition", "MaterialIssue"] });
  const mayCreate = can("production.create", "inventory.create");

  return (
    <>
      <PageHeader eyebrow="Store" title="Store requisitions" subtitle="Material requested against a work order's BOM, approved, then issued by the store."
        actions={mayCreate && <button className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={14} /> New requisition</button>} />
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">{VIEWS.map(([k, l]) => <button key={l} className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>{l}</button>)}</div>
          <div className="queue-search"><Search size={14} /><input className="input" placeholder="Number, work order, item" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        </div>
        {loading && !rows && <TableSkeleton rows={5} cols={6} />}
        {rows && !rows.length && <EmptyState title="No store requisitions" body={mayCreate ? "Raise one from a work order's BOM with New requisition." : "Nothing here yet."} />}
        {rows?.length > 0 && (
          <div className="table-wrap"><table className="grid-table">
            <thead><tr><th>Number</th><th>Work order</th><th>Lines</th><th>Requested by</th><th>Needed by</th><th>Issued</th><th>Status</th></tr></thead>
            <tbody>{rows.map((r) => {
              const req = r.lines.reduce((s, l) => s + l.requestedQty, 0);
              const iss = r.lines.reduce((s, l) => s + (l.issuedQty || 0), 0);
              return (
                <tr key={r._id} className="row-link" onClick={() => navigate(`/inventory/requisitions/${r._id}`)}>
                  <td><Link to={`/inventory/requisitions/${r._id}`} className="mono-xs" onClick={(e) => e.stopPropagation()}>{r.number}</Link><div className="muted cr-small">{fmtDate(r.date)}</div></td>
                  <td className="mono-xs">{r.workOrderNumber}<div className="muted cr-small">{r.salesOrderNumber || ""}</div></td>
                  <td>{r.lines.length}<div className="muted cr-small">{r.lines.slice(0, 2).map((l) => l.sku).join(", ")}{r.lines.length > 2 ? "…" : ""}</div></td>
                  <td>{r.createdBy?.name || "—"}</td>
                  <td>{fmtDate(r.requiredBy)}</td>
                  <td className="cell-num">{req ? `${Math.round((iss / req) * 100)}%` : "—"}</td>
                  <td><StatusPill value={r.status} /></td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </Panel>
      {creating && <NewRequisition onClose={() => setCreating(false)} onCreated={(doc) => navigate(`/inventory/requisitions/${doc._id}`)} />}
    </>
  );
}

function NewRequisition({ onClose, onCreated }) {
  const [wo, setWo] = useState("");
  const [qty, setQty] = useState({});
  const [purpose, setPurpose] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: wos } = useResource("/workflow/work-orders", { limit: 100 });
  const open = useMemo(() => (wos || []).filter((w) => w.bom && !["ORDER_RECEIVED", "ENGINEERING", "COMPLETED", "CLOSED", "CANCELLED"].includes(w.productionStage)), [wos]);
  const { data: check, loading } = useResource(wo ? `/workflow/work-orders/${wo}/material-check` : null);
  const rows = check?.rows || [];
  const over = rows.some((r) => Number(qty[r.componentId] || 0) > Number(r.outstandingQty || 0));

  const save = async () => {
    setBusy(true);
    try {
      const lines = rows.filter((r) => Number(qty[r.componentId]) > 0).map((r) => ({ component: r.componentId, item: r.item._id, quantity: Number(qty[r.componentId]) }));
      const { data } = await post("/store/requisitions", { workOrder: wo, lines, purpose, overrideReason: reason || undefined }, { notify: "Requisition saved as draft" });
      onCreated(data);
    } catch { /* toast shown */ } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="New store requisition"
      footer={<><button className="btn btn--ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !wo || !rows.some((r) => Number(qty[r.componentId]) > 0) || (over && !reason.trim())} onClick={save}>{busy ? "Saving…" : "Save draft"}</button></>}>
      <Field label="Work order" hint="Only work orders past engineering, with an approved BOM.">
        <select className="select" value={wo} onChange={(e) => { setWo(e.target.value); setQty({}); }}>
          <option value="">Select…</option>
          {open.map((w) => <option key={w._id} value={w._id}>{w.number} — {w.item?.sku || w.item?.name || ""} ({String(w.productionStage || "").toLowerCase().replace(/_/g, " ")})</option>)}
        </select>
      </Field>
      {wos && !open.length && (
        <div className="notice notice--info">
          No work order is ready for material yet — a work order appears here once engineering has released it with an approved BOM.
          {" "}For material that is not on a BOM, raise a <Link to="/workflow/requisitions?new=1">manual purchase requisition</Link> from the item master.
        </div>
      )}
      {wo && loading && <div className="muted">Reading the BOM…</div>}
      {rows.length > 0 && (
        <div className="table-wrap"><table className="grid-table compact">
          <thead><tr><th>Item</th><th className="right">BOM still needs</th><th className="right">Free stock</th><th className="right">Request</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.componentId}>
              <td>{r.item?.sku}<div className="muted cr-small">{r.item?.name}</div></td>
              <td className="right cell-num">{r.outstandingQty} {r.uom}</td>
              <td className={`right cell-num${r.freeQty < r.outstandingQty ? " cr-late" : ""}`}>{r.freeQty}</td>
              <td className="right"><input className="input input--num" type="number" min="0" step="any" value={qty[r.componentId] ?? ""} placeholder="0" onChange={(e) => setQty((q) => ({ ...q, [r.componentId]: e.target.value }))} style={{ width: 96 }} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <Field label="Purpose"><TextInput value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Frame fabrication, first lot" /></Field>
      {over && <Field label="Reason for requesting more than the BOM needs" error={!reason.trim() ? "Required" : undefined}><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
    </Modal>
  );
}
