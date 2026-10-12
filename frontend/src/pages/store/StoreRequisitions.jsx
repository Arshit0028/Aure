import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, Search, X } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import ItemPicker from "../../components/ItemPicker.jsx";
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
      <PageHeader eyebrow="Store" title="Store requisitions" subtitle="Ask the store for material — from a work order's attached BOM, or by hand from the item master. Approved, then issued; anything short goes on a PR."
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
            <thead><tr><th>Number</th><th>Work order / department</th><th>Lines</th><th>Requested by</th><th>Needed by</th><th>Issued</th><th>Status</th></tr></thead>
            <tbody>{rows.map((r) => {
              const req = r.lines.reduce((s, l) => s + l.requestedQty, 0);
              const iss = r.lines.reduce((s, l) => s + (l.issuedQty || 0), 0);
              return (
                <tr key={r._id} className="row-link" onClick={() => navigate(`/inventory/requisitions/${r._id}`)}>
                  <td><Link to={`/inventory/requisitions/${r._id}`} className="mono-xs" onClick={(e) => e.stopPropagation()}>{r.number}</Link><div className="muted cr-small">{fmtDate(r.date)}</div></td>
                  <td className="mono-xs">{r.mode === "MANUAL" ? <span className="muted">Manual · {r.departmentName || r.chargeTo}</span> : r.workOrderNumber}<div className="muted cr-small">{r.salesOrderNumber || ""}</div></td>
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
  const [mode, setMode] = useState("WORK_ORDER");
  const [wo, setWo] = useState("");
  const [qty, setQty] = useState({});
  const [purpose, setPurpose] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  /* Manual */
  const [store, setStore] = useState("");
  const [dept, setDept] = useState("");
  const [lines, setLines] = useState([{ key: 1, item: null, quantity: "", free: null }]);
  const { data: wos, loading: wosLoading } = useResource("/store/requisitions/work-orders", { limit: 200 }, { skip: mode !== "WORK_ORDER" });
  const { data: check, loading } = useResource(mode === "WORK_ORDER" && wo ? `/store/requisitions/work-orders/${wo}/lines` : null);
  const { data: stores } = useResource("/masters/warehouses", null, { skip: mode !== "MANUAL" });
  const { data: depts } = useResource("/masters/departments", null, { skip: mode !== "MANUAL" });
  const rows = check?.rows || [];
  const chosen = (wos || []).find((w) => w._id === wo);
  const over = rows.some((r) => Number(qty[r.componentId] || 0) > Number(r.outstandingQty || 0));

  const setLine = (key, patch) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const pickItem = async (key, item) => {
    setLine(key, { item, free: null });
    if (item && store) {
      try { const { data } = await get(`/masters/items/${item._id}/availability`, { warehouse: store }, { silent: true }); setLine(key, { free: data?.free ?? null }); } catch { /* hint only */ }
    }
  };
  const manualReady = store && dept && purpose.trim() && lines.some((l) => l.item && Number(l.quantity) > 0) && !lines.some((l) => (l.item || l.quantity) && !(l.item && Number(l.quantity) > 0));
  const woReady = wo && rows.some((r) => Number(qty[r.componentId]) > 0) && !(over && !reason.trim());

  const save = async () => {
    setBusy(true);
    try {
      const body = mode === "WORK_ORDER"
        ? { workOrder: wo, lines: rows.filter((r) => Number(qty[r.componentId]) > 0).map((r) => ({ component: r.componentId, item: r.item._id, quantity: Number(qty[r.componentId]) })), purpose, overrideReason: reason || undefined }
        : { warehouse: store, department: dept, purpose, lines: lines.filter((l) => l.item && Number(l.quantity) > 0).map((l) => ({ item: l.item._id, quantity: Number(l.quantity) })) };
      const { data } = await post("/store/requisitions", body, { notify: "Requisition saved as draft" });
      onCreated(data);
    } catch { /* toast shown */ } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="New store requisition" width={820}
      footer={<><button className="btn btn--ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !(mode === "WORK_ORDER" ? woReady : manualReady)} onClick={save}>{busy ? "Saving…" : "Save draft"}</button></>}>
      <div className="queue-views" style={{ marginBottom: 12 }}>
        <button type="button" className={`chip${mode === "WORK_ORDER" ? " is-on" : ""}`} onClick={() => setMode("WORK_ORDER")}>From work order BOM</button>
        <button type="button" className={`chip${mode === "MANUAL" ? " is-on" : ""}`} onClick={() => setMode("MANUAL")}>Manual (not for a work order)</button>
      </div>

      {mode === "WORK_ORDER" && <>
        <Field label="Work order" hint="Every work order with a BOM attached. Material is issued once engineering has released the work order; if stock is short, raise a PR from the requisition.">
          <select className="select" value={wo} onChange={(e) => { setWo(e.target.value); setQty({}); }}>
            <option value="">{wosLoading ? "Loading…" : (wos || []).length ? "Select…" : "No work order has a BOM attached yet"}</option>
            {(wos || []).map((w) => <option key={w._id} value={w._id}>{w.number} — {w.item?.sku || w.item?.name || ""}{w.bomVersion ? ` · BOM v${w.bomVersion}` : ""}{w.issueBlocked ? " · in engineering" : ""}</option>)}
          </select>
        </Field>
        {chosen?.issueBlocked && <div className="notice notice--info">{chosen.number} is still with engineering. You can request the material now; the store issues it after release. Short items can be ordered straight away with “Raise PR for shortfall”.</div>}
        {wo && loading && <div className="muted">Reading the BOM…</div>}
        {rows.length > 0 && (
          <div className="table-wrap"><table className="grid-table compact">
            <thead><tr><th>BOM item</th><th className="right">BOM still needs</th><th className="right">Free stock</th><th className="right">Already requested</th><th className="right">Request</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.componentId}>
                <td>{r.item?.sku}<div className="muted cr-small">{r.item?.name}</div></td>
                <td className="right cell-num">{r.outstandingQty} {r.uom}</td>
                <td className={`right cell-num${r.freeQty < r.outstandingQty ? " cr-late" : ""}`}>{r.freeQty}</td>
                <td className="right cell-num">{r.onSmrQty || 0}</td>
                <td className="right"><input className="input input--num" type="number" min="0" step="any" value={qty[r.componentId] ?? ""} placeholder="0" onChange={(e) => setQty((q) => ({ ...q, [r.componentId]: e.target.value }))} style={{ width: 96 }} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {rows.length > 0 && <button type="button" className="btn btn--ghost" style={{ marginTop: 6 }} onClick={() => setQty(Object.fromEntries(rows.filter((r) => r.outstandingQty > 0).map((r) => [r.componentId, String(r.outstandingQty)])))}>Request everything the BOM still needs</button>}
        <Field label="Purpose"><TextInput value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Frame fabrication, first lot" /></Field>
        {over && <Field label="Reason for requesting more than the BOM needs" error={!reason.trim() ? "Required" : undefined}><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
      </>}

      {mode === "MANUAL" && <>
        <div className="form-grid-2">
          <Field label="Issue from store"><select className="select" value={store} onChange={(e) => setStore(e.target.value)}><option value="">Select…</option>{(stores || []).map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}</select></Field>
          <Field label="For department"><select className="select" value={dept} onChange={(e) => setDept(e.target.value)}><option value="">Select…</option>{(depts || []).map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}</select></Field>
        </div>
        <Field label="Purpose"><TextInput value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Maintenance of paint booth, shop consumables" /></Field>
        <table className="grid-table compact" style={{ marginTop: 6 }}>
          <thead><tr><th>Item (item master)</th><th className="right">Quantity</th><th /></tr></thead>
          <tbody>{lines.map((l) => (
            <tr key={l.key}>
              <td style={{ minWidth: 320 }}>
                <ItemPicker value={l.item} onChange={(item) => pickItem(l.key, item)} exclude={lines.filter((x) => x.key !== l.key && x.item).map((x) => x.item._id)} invalid={Boolean(l.quantity) && !l.item} />
                {l.item && <span className="pr-line-meta">{l.item.uom?.code ? `UOM ${l.item.uom.code}` : ""}{l.free != null ? ` · ${l.free} free in this store` : store ? "" : " · pick a store to see free stock"}</span>}
              </td>
              <td className="right"><input className="input input--num" type="number" min="0" step="any" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} style={{ width: 100 }} /></td>
              <td className="right">{lines.length > 1 && <button type="button" className="btn btn--ghost" aria-label="Remove line" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><X size={13} /></button>}</td>
            </tr>
          ))}</tbody>
        </table>
        <button type="button" className="btn btn--ghost" style={{ marginTop: 6 }} onClick={() => setLines((ls) => [...ls, { key: Date.now(), item: null, quantity: "", free: null }])}><Plus size={13} /> Add item</button>
      </>}
    </Modal>
  );
}
