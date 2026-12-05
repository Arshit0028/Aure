import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert, Factory } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";

/**
 * Production's work orders, by shop floor: HT Panel | LT Panel | Transformer | Medical Equipment |
 * Other (GET /api/production/floor/work-orders). A sales order's work orders appear here once Design
 * has handed the order over; each person sees the floors assigned to them on Setup › Access.
 * Rows open the work order, where material, production entries, WIP and completion are booked.
 */
const STATUS = [["open", "Open"], ["done", "Completed"], ["all", "All"]];
const PRIORITY_TONE = { URGENT: "alert", HIGH: "warn", NORMAL: "neutral", LOW: "neutral" };

export default function ShopfloorWorkOrders({ embedded = false }) {
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const floor = sp.get("floor") || "";
  const status = sp.get("status") || "open";
  const search = sp.get("search") || "";
  /* The queue is read a screenful at a time: the floor tabs above still count every work order,
     so switching floor or searching shows the same totals it always did. */
  const PAGE = 100;
  const [shown, setShown] = useState(PAGE);
  const { data, meta, loading, error, reload } = useResource("/production/floor/work-orders", { floor: floor || undefined, status, search: search || undefined, limit: shown }, { live: ["WorkOrder", "ProductionEntry"] });
  const rows = data || [];
  const total = meta?.total ?? rows.length;
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); setShown(PAGE); };
  const typing = useRef(null);
  useEffect(() => () => clearTimeout(typing.current), []);
  const floors = (meta?.shopfloors || []).filter((f) => !meta?.floors || meta.floors.includes(f.key));

  return (
    <>
      {!embedded && <PageHeader eyebrow="Production" title={<><Factory size={20} style={{ verticalAlign: -3 }} /> Shop-floor work orders</>}
        subtitle="Work orders Design has handed over, by shop floor. Open one to issue material, book production, track WIP and complete it for Quality."
        actions={<Link className="btn" to="/production/work-orders?view=incoming">Handovers from Design</Link>} />}
      <div className="twr-tabs" role="tablist" aria-label="Shop floors">
        {meta && !meta.floors && <button type="button" role="tab" aria-selected={!floor} className={`twr-tab${!floor ? " is-on" : ""}`} onClick={() => set("floor", "")}>All floors<b>{meta?.counts?.ALL ?? 0}</b></button>}
        {meta?.floors && meta.floors.length > 1 && <button type="button" role="tab" aria-selected={!floor} className={`twr-tab${!floor ? " is-on" : ""}`} onClick={() => set("floor", "")}>My floors<b>{meta?.counts?.ALL ?? 0}</b></button>}
        {floors.map((f) => (
          <button key={f.key} type="button" role="tab" aria-selected={floor === f.key} className={`twr-tab${floor === f.key ? " is-on" : ""}`} onClick={() => set("floor", f.key)}>{f.label}<b>{meta?.counts?.[f.key] ?? 0}</b></button>
        ))}
      </div>
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Work order, sales order or customer PO…" defaultValue={search}
          onChange={(e) => { clearTimeout(typing.current); const v = e.target.value.trim(); typing.current = setTimeout(() => set("search", v), 350); }} aria-label="Search work orders" />
        <select className="select" value={status} onChange={(e) => set("status", e.target.value === "open" ? "" : e.target.value)} aria-label="Status">
          {STATUS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </div>
      {Array.isArray(meta?.floors) && (meta.floors.length
        ? <p className="o2c-muted o2c-small" style={{ marginTop: 0 }}>Your assigned shop floors: {floors.map(f => f.label).join(" · ")}. Other floors are restricted.</p>
        : <div className="banner warn" role="alert"><CircleAlert size={14} /> No shop floor is assigned to your account. Ask management to assign it in Setup › Access.</div>)}
      {/* Round 113: work orders whose product has no shop-floor group sit under Other — off every named
          floor's list. Said to whoever sees every floor, with the way to fix it. */}
      {!meta?.floors && (meta?.counts?.OTHER || 0) > 0 && floor !== "OTHER" && (
        <div className="banner warn" role="status" style={{ marginBottom: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <CircleAlert size={14} /> {meta.counts.OTHER} work order{meta.counts.OTHER === 1 ? " is" : "s are"} under “Other”: the product has no shop-floor group, so no floor team sees {meta.counts.OTHER === 1 ? "it" : "them"} on their list.
          Set the product’s Group on the Product Master (e.g. Transformer, HT Panel, LT Panel).
          <button type="button" className="btn btn-sm" onClick={() => set("floor", "OTHER")}>Show them</button>
        </div>
      )}
      <Panel padded={false}>
        {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The work orders could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
          : loading && !data ? <TableSkeleton rows={8} cols={6} />
            : !rows.length ? <EmptyState title="No work orders" body={status === "open" ? "Nothing open on this floor. Orders arrive here when Design hands them over to Production." : "Nothing here."} />
              : (
                <div className="table-wrap">
                  <table className="grid-table o2c-table">
                    <thead><tr><th>Work order</th><th>Product</th><th>Floor</th><th className="num">Built</th><th>Stage</th><th>Plan</th><th>Priority</th></tr></thead>
                    <tbody>{rows.map((w) => (
                      <tr key={w._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/production/work-orders/${w._id}`)} onKeyDown={(e) => { if (e.key === "Enter") navigate(`/production/work-orders/${w._id}`); }}>
                        <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}><b>{w.number}</b></Link><div className="o2c-muted o2c-small">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div></td>
                        <td data-label="Product">{w.item?.name || "—"}<div className="o2c-muted o2c-small">{w.item?.sku}</div></td>
                        <td data-label="Floor">{w.shopfloorLabel}</td>
                        <td data-label="Built" className="num">{fmtNum(w.producedQty, 0)} / {fmtNum(w.quantity, 0)}</td>
                        <td data-label="Stage">{words(w.productionStage)}<div className="o2c-muted o2c-small">{words(w.status)} · material {words(w.materialStatus)}</div></td>
                        <td data-label="Plan" className="o2c-small">{w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "Not planned"}{w.requiredBy ? <div className="o2c-muted">due {fmtDate(w.requiredBy)}</div> : null}</td>
                        <td data-label="Priority"><StatusPill value={words(w.priority)} tone={PRIORITY_TONE[w.priority] || "neutral"} /></td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
      </Panel>
      {total > rows.length && (
        <div className="o2c-more">
          <span className="o2c-muted o2c-small">Showing {rows.length} of {total} work order(s)</span>
          <button type="button" className="btn btn--ghost" onClick={() => setShown((n) => n + PAGE)} disabled={Boolean(data) && loading}>{data && loading ? "Loading…" : `Show ${Math.min(PAGE, total - rows.length)} more`}</button>
        </div>
      )}
      {meta && (
        <p className="o2c-muted o2c-small">
          {rows.length === total ? `${total} work order(s)` : `${rows.length} of ${total} work order(s)`} shown.
          {meta.waitingOnDesign ? <> {meta.waitingOnDesign} more {meta.waitingOnDesign === 1 ? "is" : "are"} still with Design — <Link to="/production/work-orders?view=incoming">see which</Link>.</> : null}

        </p>
      )}
    </>
  );
}
