import { useState } from "react";
import { useLocation, Link } from "react-router-dom";
import { Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney, fmtDate } from "../../components/primitives.jsx";
import { CostPill } from "../../components/WorkOrderCost.jsx";
import WoCostingView from "../production/WoCostingView.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import "../../styles/costing.css";

/**
 * Work-order costing — the queue shared by purchase and costing.
 *
 * Every work order that production has given a BOM appears here. Purchase
 * fills the material rates; costing adds the other costs and finalises.
 */
const VIEWS = [
  { key: "NOT_STARTED", label: "Not started" },
  { key: "OPEN", label: "Being costed" },
  { key: "FINAL", label: "Finalised" },
  { key: "ALL", label: "All" },
];

/* The same screens live under Purchase (for buyers) and Costing; links stay in the section you came from. */
const useBase = () => (useLocation().pathname.startsWith("/purchase") ? "/purchase/wo-costing" : "/costing/work-orders");

export default function WoCosting() {
  const base = useBase();
  const [view, setView] = useState("ALL");
  const [q, setQ] = useState("");
  const { data, loading } = useResource("/wo-costing/work-orders", { status: view, search: q || undefined }, { live: ["PurchaseOrder", "Grn", "StockBalance", "WoCostSheet", "WoCostDefaults", "WorkOrder"] });
  const rows = Array.isArray(data) ? data : [];
  return (
    <>
      <PageHeader
        eyebrow="Costing & pricing"
        title="Work order costing"
        subtitle="Actual material is net Store issues at recorded batch rates. The approved estimate is a separate planning figure. Open each work order to review actual labour, overhead and variance."
      />
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {VIEWS.map((v) => (
              <button key={v.key} className={`chip${view === v.key ? " is-on" : ""}`} onClick={() => setView(v.key)} aria-pressed={view === v.key}>{v.label}</button>
            ))}
          </div>
          <div className="queue-search">
            <Search size={14} aria-hidden="true" />
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Work order or sales order" aria-label="Search work orders" />
          </div>
        </div>
        {loading && !data && <div className="stack" style={{ padding: 16 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={40} />)}</div>}
        {data && !rows.length && <EmptyState title="Nothing here" body={view === "NOT_STARTED" ? "Every work order with a BOM has been picked up." : "Try another view."} />}
        {rows.length > 0 && (
          <div className="table-wrap">
            <table className="grid-table">
              <thead><tr><th>Work order</th><th>Product</th><th className="right">Qty</th><th>Needed by</th><th className="right">Materials priced</th><th className="right">Actual issued material</th><th className="right">Estimate / approved baseline</th><th>Status</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id} className="is-clickable" onClick={e => { if (!e.target.closest("a,button,input,select")) e.currentTarget.querySelector("a[data-record]")?.click(); }}>
                    <td><Link data-record className="mono-xs" to={`${base}/${r._id}`}>{r.number}</Link>{r.salesOrderNumber && <div className="muted cr-small">{r.salesOrderNumber}</div>}</td>
                    <td><ItemCell item={r.item} /></td>
                    <td className="right cell-num">{r.quantity}</td>
                    <td className="muted">{fmtDate(r.requiredBy)}</td>
                    <td className={`right cell-num${r.priced < r.materials ? " warn-text" : ""}`}>{r.materials ? `${r.priced} / ${r.materials}` : "BOM missing"}</td>
                    <td className="right cell-num">{fmtMoney(r.actualMaterial)}</td>
                    <td className="right cell-num">
                      {fmtMoney(r.totalCost)}
                      {r.finalTotal != null && r.drift ? <div className={`cr-small ${r.drift > 0 ? "cr-late" : "ok-text"}`}>live {fmtMoney(r.liveTotal)}</div> : null}
                      {r.finalTotal == null && r.priced < r.materials ? <div className="muted cr-small">Partial estimate</div> : null}
                    </td>
                    <td><CostPill status={r.costStatus} />{r.stale && <div className="warn-text cr-small">BOM changed — reprice</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

export function WoCostingDetail() {
  const base=useBase();
  return <WoCostingView backTo={base}/>;
}
