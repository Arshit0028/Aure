import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert, Factory, ArrowRight, RefreshCw } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/easy-workspace.css";

/**
 * Production's work orders, by shop floor: HT Panel | LT Panel | Transformer | Medical Equipment |
 * Other (GET /api/production/floor/work-orders). A sales order's work orders appear here once Design
 * has handed the order over; each person sees the floors assigned to them on Setup › Access.
 * Rows open the work order, where material, production entries, WIP and completion are booked.
 */
const STATUS = [["open", "Open"], ["done", "Completed"], ["all", "All"]];
const PRIORITY_TONE = { URGENT: "alert", HIGH: "warn", NORMAL: "neutral", LOW: "neutral" };

function nextAction(w) {
  if (["COMPLETED", "CLOSED"].includes(w.status) || ["QC_PASSED", "INVOICING", "CLOSED", "INSPECTION", "COMPLETED"].includes(w.productionStage)) return "View progress";
  if (["SHORTAGE", "PARTIAL"].includes(w.materialStatus)) return "Review shortage";
  if (w.materialStatus === "NOT_CHECKED" || !w.materialStatus) return "Check materials";
  if (w.materialStatus === "AVAILABLE") return "Review material issue";
  return w.productionStage === "IN_PRODUCTION" ? "Open production" : "Open job";
}

export default function ShopfloorWorkOrders({ embedded = false }) {
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const floor = sp.get("floor") || "";
  const status = sp.get("status") || "open";
  const search = sp.get("search") || "";
  /* The queue is read a screenful at a time: the floor tabs above still count every work order,
     so switching floor or searching shows the same totals it always did. */
  const PAGE = 25;
  const [offset, setOffset] = useState(0);
  const { data, meta, loading, refreshing, error, reload } = useResource("/production/floor/work-orders", { floor: floor || undefined, status, search: search || undefined, limit: PAGE, skip: offset }, { live: ["WorkOrder", "ProductionEntry"], quiet: true });
  const rows = data || [];
  const total = meta?.total ?? rows.length;
  const set = (k, v) => { setSp((prev) => { const n = new URLSearchParams(prev); if (v) n.set(k, v); else n.delete(k); return n; }, { replace: true }); setOffset(0); };
  const [draftSearch, setDraftSearch] = useState(search);
  useEffect(() => setDraftSearch(search), [search]);
  const floors = (meta?.shopfloors || []).filter((f) => !meta?.floors || meta.floors.includes(f.key));

  return (
    <>
      {!embedded && <PageHeader eyebrow="Production" title={<><Factory size={20} style={{ verticalAlign: -3 }} /> Shop-floor work orders</>}
        subtitle="Work orders Design has handed over, by shop floor. Open one to issue material, book production, track WIP and complete it for Quality."
        actions={<Link className="btn" to="/production/work-orders?view=incoming">Handovers from Design</Link>} />}
      <section className="easy-surface">
        <div className="easy-heading">
          <div><h2>Work orders</h2><p>{meta ? `${total} matching work orders` : "Loading your work orders"}{meta?.waitingOnDesign ? ` · ${meta.waitingOnDesign} still with Design` : ""}</p></div>
          <button type="button" className="btn btn--ghost" onClick={reload} disabled={loading || refreshing}><RefreshCw size={14} /> Refresh</button>
        </div>
        <div className="easy-filters">
          <label>Shop floor
            <select className="select" value={floor} onChange={(e) => set("floor", e.target.value)} disabled={!meta || floors.length === 0 || (meta?.floors?.length === 1 && !floor)}>
              <option value="">{meta?.floors?.length === 1 ? floors[0]?.label || "My floor" : meta?.floors ? "My assigned floors" : "All floors"}</option>
              {floors.map(f => <option key={f.key} value={f.key}>{f.label} ({meta?.counts?.[f.key] ?? 0})</option>)}
            </select>
          </label>
          <label>Order status
            <select className="select" value={status} onChange={(e) => set("status", e.target.value === "open" ? "" : e.target.value)}>
              {STATUS.map(([k,l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          <form className="easy-search" onSubmit={(e) => { e.preventDefault(); set("search", draftSearch.trim()); }}>
            <label>Find a job<input className="input" type="search" value={draftSearch} onChange={(e) => setDraftSearch(e.target.value)} placeholder="WO, sales order or PO number" /></label>
            <button className="btn" type="submit">Search</button>
            {search && <button className="btn btn--ghost" type="button" onClick={() => { setDraftSearch(""); set("search", ""); }}>Clear</button>}
          </form>
        </div>
      </section>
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
        {error ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The work orders could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
          : (loading || refreshing) ? <TableSkeleton rows={4} cols={6} />
            : !rows.length ? <EmptyState title="No work orders" body={status === "open" ? "Nothing open on this floor. Orders arrive here when Design hands them over to Production." : "Nothing here."} />
              : (
                <div className="table-wrap">
                  <table className="grid-table o2c-table">
                    <thead><tr><th>Work order</th><th>Product</th><th>Floor</th><th className="num">Built</th><th>Stage</th><th>Plan</th><th>Priority</th><th>Next action</th></tr></thead>
                    <tbody>{rows.map((w) => (
                      <tr key={w._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/production/work-orders/${w._id}`)} onKeyDown={(e) => { if (e.key === "Enter") navigate(`/production/work-orders/${w._id}`); }}>
                        <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}><b>{w.number}</b></Link><div className="o2c-muted o2c-small">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div></td>
                        <td data-label="Product">{w.item?.name || "—"}<div className="o2c-muted o2c-small">{w.item?.sku}</div></td>
                        <td data-label="Floor">{w.shopfloorLabel}</td>
                        <td data-label="Built" className="num">{fmtNum(w.producedQty, 0)} / {fmtNum(w.quantity, 0)}</td>
                        <td data-label="Stage">{words(w.productionStage)}<div className="o2c-muted o2c-small">{words(w.status)} · material {words(w.materialStatus)}</div></td>
                        <td data-label="Plan" className="o2c-small">{w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "Not planned"}{w.requiredBy ? <div className="o2c-muted">due {fmtDate(w.requiredBy)}</div> : null}</td>
                        <td data-label="Priority"><StatusPill value={words(w.priority)} tone={PRIORITY_TONE[w.priority] || "neutral"} /></td>
                        <td data-label="Next action"><Link className="btn btn--sm" to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}>{nextAction(w)} <ArrowRight size={13} /></Link></td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
      </Panel>
      {(offset > 0 || total > PAGE) && (
        <div className="o2c-more">
          <button type="button" className="btn" disabled={offset === 0 || loading || refreshing} onClick={() => setOffset(n => Math.max(0,n-PAGE))}>Previous</button>
          <span className="o2c-muted o2c-small">Page {Math.floor(offset / PAGE) + 1} of {Math.max(1, Math.ceil(total / PAGE))}</span>
          <button type="button" className="btn" disabled={offset + PAGE >= total || loading || refreshing} onClick={() => setOffset(n => n+PAGE)}>Next</button>
        </div>
      )}
      {meta && (
        <p className="o2c-muted o2c-small">
          {rows.length ? `${offset + 1}–${offset + rows.length} of ${total} work order(s)` : `${total} matching work order(s)`} shown.
          {meta.waitingOnDesign ? <> {meta.waitingOnDesign} more {meta.waitingOnDesign === 1 ? "is" : "are"} still with Design — <Link to="/production/work-orders?view=incoming">see which</Link>.</> : null}

        </p>
      )}
    </>
  );
}
