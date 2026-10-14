import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ShoppingCart, Search, FilePlus2 } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, EmptyState, TableSkeleton, fmtDate } from "../../components/primitives.jsx";

/**
 * Work-order shortage list: every open work order's approved BOM against
 * stock — required, issued, free, already on request and short. Tick work
 * orders and raise purchase requisitions for their shortfalls in one go; a
 * shortfall that is already on request is never requisitioned twice.
 */
export default function Shortages() {
  const { can } = useAuth();
  const [search, setSearch] = useState("");
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const { data, loading, reload } = useResource("/store/shortages", { search: search || undefined, all: all ? "true" : undefined }, { live: ["inventory", "purchase", "production"] });
  const wos = data?.workOrders || [];
  const chosen = useMemo(() => Object.keys(picked).filter((k) => picked[k]), [picked]);
  const mayRaise = can("inventory.create", "inventory.update"); /* PRs are the store's to raise */

  const raise = async () => {
    setBusy(true);
    try {
      const { data: out } = await post("/store/shortages/requisitions", { workOrderIds: chosen }, { silent: true });
      setResult(out);
      setPicked({});
      reload();
    } catch { /* toast shown */ } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader eyebrow="Store" title="Material shortages" subtitle="Open work orders' BOMs against free stock and what is already on request."
        actions={mayRaise && <div className="btn-row">
          <Link className="btn btn--ghost" to="/inventory/purchase-requisitions?new=1" title="Material that is not on a work order's BOM"><FilePlus2 size={14} /> Manual PR</Link>
          <button className="btn btn-primary" disabled={!chosen.length || busy} onClick={raise}><ShoppingCart size={14} /> {busy ? "Raising…" : `Raise PR${chosen.length > 1 ? "s" : ""} for ${chosen.length || ""} selected`}</button>
        </div>} />
      {result && (
        <div className="notice notice--info" role="status">
          {result.results.map((r) => <div key={r.workOrder}>{r.ok ? <>Raised <Link to={`/inventory/purchase-requisitions/${r.requisition._id}`}>{r.requisition.number}</Link> ({r.requisition.lines} line{r.requisition.lines === 1 ? "" : "s"})</> : <>Not raised: {r.reason}</>}</div>)}
        </div>
      )}
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            <button className={`chip${!all ? " is-on" : ""}`} onClick={() => setAll(false)}>Short only</button>
            <button className={`chip${all ? " is-on" : ""}`} onClick={() => setAll(true)}>All BOM lines</button>
            {data && <span className="muted cr-small">{data.totals.workOrders} work order(s), {data.totals.shortLines} short line(s)</span>}
          </div>
          <div className="queue-search"><Search size={14} /><input className="input" placeholder="Work order or sales order" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        </div>
        {loading && !data && <TableSkeleton rows={6} cols={7} />}
        {data && !wos.length && <EmptyState title={all ? "No open work orders with a BOM" : "Nothing is short"} body={all ? "" : "Every open work order is covered by free stock or an open request."} />}
        {wos.map((w) => (
          <div key={w.workOrder._id} className="sh-group">
            <div className="sh-head">
              {mayRaise && w.shortLines > 0 && <input type="checkbox" aria-label={`Select ${w.workOrder.number}`} checked={Boolean(picked[w.workOrder._id])} onChange={(e) => setPicked((p) => ({ ...p, [w.workOrder._id]: e.target.checked }))} />}
              <Link to={`/workflow/work-orders/${w.workOrder._id}/material`} className="mono-xs"><strong>{w.workOrder.number}</strong></Link>
              <span className="muted cr-small">{w.workOrder.item?.sku} · {w.workOrder.salesOrderNumber || "no order"}{w.workOrder.requiredBy ? ` · needed ${fmtDate(w.workOrder.requiredBy)}` : ""}{w.workOrder.store ? ` · draws from ${w.workOrder.store.code}` : " · draws from any store"}</span>
              {w.workOrder.priority === "URGENT" && <span className="bell__prio is-urgent">Urgent</span>}
              <span className="sh-count">{w.shortLines} short</span>
            </div>
            <div className="table-wrap"><table className="grid-table compact">
              <thead><tr><th>Item</th><th className="right">Required</th><th className="right">Issued</th><th className="right">Free stock</th><th className="right">On request</th><th className="right">Short</th><th>Lead time</th></tr></thead>
              <tbody>{w.rows.map((r) => (
                <tr key={r.componentId}>
                  <td>{r.item.sku}<div className="muted cr-small">{r.item.name}</div></td>
                  <td className="right cell-num">{r.requiredQty} {r.uom}</td>
                  <td className="right cell-num">{r.issuedQty}</td>
                  <td className="right cell-num">{r.freeQty}{r.freeElsewhere?.length > 0 && <div className="cr-small" style={{ color: "var(--amber-800, #92400e)" }} title="Free in another store — move it with a stock transfer instead of buying">{r.freeElsewhere.map((x) => `${x.free} in ${x.code}`).join(", ")}</div>}</td>
                  <td className="right cell-num">{r.onRequestQty || 0}</td>
                  <td className={`right cell-num${r.shortageQty > 0 ? " cr-late" : ""}`}><strong>{r.shortageQty}</strong></td>
                  <td className="muted cr-small">{r.leadTimeDays ? `${r.leadTimeDays} d` : "—"}{r.preferredSupplier ? ` · ${r.preferredSupplier}` : ""}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </div>
        ))}
        {data?.skipped?.length > 0 && <div className="muted cr-small" style={{ padding: 12 }}>Not checked: {data.skipped.map((s) => `${s.workOrder} (${s.reason})`).join("; ")}</div>}
      </Panel>
    </>
  );
}
