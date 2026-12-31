import QueueFilter from "./QueueFilter.jsx";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  CircleAlert,
  Factory,
  ArrowRight,
  RefreshCw,
  LayoutGrid,
  List,
  Calendar,
  Layers,
  AlertTriangle,
  PlayCircle,
  CheckCircle2,
  FolderOpen,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { put, getWorkingPlant } from "../../api/client.js";
import { usePlantAccess } from "../../components/PlantSwitcher.jsx";
import { isNationalCode } from "../../lib/plantCodes.js";
import { SharedPlanDialog } from "../o2c/dialogs.jsx";
import { eligibleForSharedPlan } from "../../lib/sharedProductionPlan.js";
import { useRunner } from "../o2c/common.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import { productionAction, scopeLabel } from "../../lib/productionPresentation.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/easy-workspace.css";
import "../../styles/work-order-apple.css";

/**
 * Production's work orders, by shop floor: HT Panel | LT Panel | Transformer | Medical Equipment |
 * Confirmed sales jobs are visible before handover. The server owns write access.
 */
const STATUS = [["open", "Open"], ["done", "Completed"], ["all", "All"]];
const PRIORITY_TONE = { URGENT: "alert", HIGH: "warn", NORMAL: "neutral", LOW: "neutral" };

export default function ShopfloorWorkOrders({ embedded = false }) {
  const { can } = useAuth();
  const plantAccess = usePlantAccess();
  const isNational = Boolean(plantAccess?.plants?.some(p => isNationalCode(p.code) && String(p._id) === getWorkingPlant()));
  const [planning, setPlanning] = useState(null);
  const [viewMode, setViewMode] = useState("cards");
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const floor = sp.get("floor") || "";
  const status = sp.get("status") || "open";
  const customer = sp.get("customer") || "";
  const product = sp.get("product") || "";
  const waiting = sp.get("view") === "incoming";
  const search = sp.get("search") || "";
  /* The queue is read a screenful at a time: the floor tabs above still count every work order,
     so switching floor or searching shows the same totals it always did. */
  const PAGE = 25;
  const [offset, setOffset] = useState(0);
  const { data, meta, loading, refreshing, error, reload } = useResource("/production/floor/work-orders", { includeDesign: 1, options: 1, customer: customer || undefined, product: product || undefined, view: waiting ? "waiting" : undefined, floor: floor || undefined, status, search: search || undefined, limit: PAGE, skip: offset }, { live: ["WorkOrder", "ProductionEntry"], quiet: true });
  const rows = data || [];
  const { busy, run } = useRunner(reload);
  const canPlan = w => !w.withDesign && can("production.create") && Boolean(w.salesOrder && w.planningAvailable) && eligibleForSharedPlan(w);
  const activePlan = planning && rows.find(w => String(w._id) === String(planning) && canPlan(w));
  const total = meta?.total ?? rows.length;
  function set(key, value) {
    const next = new URLSearchParams(sp);
    if (key === "customer" && value !== customer) next.delete("product");
    if (value) next.set(key, value);
    else next.delete(key);
    setSp(next, { replace: true });
    setOffset(0);
    setPlanning(null);
  }
  const [draftSearch, setDraftSearch] = useState(search);
  useEffect(() => setDraftSearch(search), [search]);
  const floors = (meta?.shopfloors || []).filter((f) => !meta?.floors || meta.floors.includes(f.key));
  const assigned = Array.isArray(meta?.floors);
  const singleFloor = assigned && meta.floors.length === 1;
  const scope = meta && !error && !loading && !refreshing ? scopeLabel(meta.floors, floors) : null;

  const inProdCount = rows.filter((w) => w.productionStage === "IN_PRODUCTION").length;
  const shortageCount = rows.filter((w) => ["SHORTAGE", "PARTIAL"].includes(w.materialStatus)).length;
  const readyCount = rows.filter((w) => ["READY_FOR_PRODUCTION", "MATERIAL_READY", "MATERIAL_CHECK"].includes(w.productionStage)).length;

  return (
    <>
      {!embedded && <PageHeader eyebrow="Production" title={<><Factory size={20} style={{ verticalAlign: -3 }} /> Shop-floor work orders</>}
        subtitle="View incoming jobs and plan work after Design handover." />}
      <section className="easy-surface woa-queue-surface">
        <div className="easy-heading">
          <div>
            <h2>{scope || "Work orders"}</h2>
            <p>
              {scope ? `${total} matching work order${total === 1 ? "" : "s"}` : error ? "Could not verify your work queue" : "Checking your access and loading jobs"}
              {scope && meta?.waitingOnDesign ? ` · ${meta.waitingOnDesign} awaiting Design across authorized floors` : ""}
            </p>
          </div>
          <button type="button" className="btn btn--ghost btn--sm" onClick={reload} disabled={loading || refreshing}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        <div className="easy-filters">
          <label>Shop floor
            {singleFloor ? <span className="easy-assigned-floor">{floors[0]?.label || "Assigned floor"}</span> :
              <select className="select" value={floor} onChange={(e) => set("floor", e.target.value)} disabled={!scope || floors.length === 0}>
                <option value="">{assigned ? "My assigned floors" : meta ? "All authorized floors" : "Checking access…"}</option>
                {floors.map(f => <option key={f.key} value={f.key}>{f.label} ({meta?.counts?.[f.key] ?? 0})</option>)}
              </select>}
            {floor && !floors.some(f => f.key === floor) && <button type="button" className="btn btn--ghost" onClick={() => set("floor", "")}>Clear floor filter</button>}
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
        <div className="queue-choices">
          <QueueFilter label="Customer" placeholder="Search customer name or code" value={customer}
            options={meta?.choices?.customers} disabled={!scope} onChange={id => set("customer", id)} />
          <QueueFilter key={customer} label="Product" placeholder={customer ? "Search this customer’s products" : "Search product name or SKU"}
            value={product} options={meta?.choices?.products} disabled={!scope} onChange={id => set("product", id)} />
        </div>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 12, fontSize: 12.5, color: "var(--text-2)", cursor: "pointer" }}>
          <input type="checkbox" checked={waiting} onChange={event => set("view", event.target.checked ? "incoming" : "")} />
          Show awaiting Design handover only
        </label>
      </section>
      {scope && assigned && meta.floors.length === 0 &&
        <div className="banner warn" role="alert"><CircleAlert size={14} /> Your account has no shop-floor assignment. Ask management to assign your floor in Setup › Assign employee access, then refresh.</div>}
      <div className="prod-queue-bar">
        <div>
          <h2>Work Order queue</h2>
          <p>Open any job to upload BOM &amp; drawings, monitor Store material issue, and record output.</p>
        </div>
        <div className="prod-view-toggle" role="group" aria-label="View layout">
          <button type="button" className={viewMode === "cards" ? "is-on" : ""} onClick={() => setViewMode("cards")}><LayoutGrid size={13} /> Cards</button>
          <button type="button" className={viewMode === "list" ? "is-on" : ""} onClick={() => setViewMode("list")}><List size={13} /> List</button>
        </div>
      </div>
      {scope && rows.length > 0 && (
        <section className="woa-queue-kpis" aria-label="Current page summary">
          <div className="woa-queue-kpi">
            <span className="woa-queue-kpi__icon"><Layers size={17} /></span>
            <div><strong>{total}</strong><small>Matching work orders</small></div>
          </div>
          <div className="woa-queue-kpi">
            <span className="woa-queue-kpi__icon"><CheckCircle2 size={17} /></span>
            <div><strong>{readyCount}</strong><small>Ready / Store check</small></div>
          </div>
          <div className="woa-queue-kpi">
            <span className="woa-queue-kpi__icon"><PlayCircle size={17} /></span>
            <div><strong>{inProdCount}</strong><small>In production</small></div>
          </div>
          <div className="woa-queue-kpi">
            <span className="woa-queue-kpi__icon"><AlertTriangle size={17} /></span>
            <div><strong>{shortageCount}</strong><small>Material shortages</small></div>
          </div>
        </section>
      )}
      {!meta?.floors && (meta?.counts?.OTHER || 0) > 0 && floor !== "OTHER" && (
        <div className="banner warn" role="status" style={{ marginBottom: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <CircleAlert size={14} /> {meta.counts.OTHER} work order{meta.counts.OTHER === 1 ? " is" : "s are"} under “Other”: the product has no shop-floor group, so no floor team sees {meta.counts.OTHER === 1 ? "it" : "them"} on their list.
          Set the product’s Group on the Product Master ({isNational ? "e.g. SS, Clean Room" : "e.g. Transformer, HT Panel, LT Panel"}).
          <button type="button" className="btn btn-sm" onClick={() => set("floor", "OTHER")}>Show them</button>
        </div>
      )}
      <Panel padded={false}>
        {error ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The work orders could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
          : (loading || refreshing) ? <TableSkeleton rows={4} cols={6} />
            : !rows.length ? <EmptyState title="No work orders" body={status === "open" ? "No matching jobs. Try clearing a filter or changing the shop floor." : "Nothing here."} />
              : viewMode === "cards" ? (
                <div className="prod-card-grid">
                  {rows.map((w) => {
                    const needsPlan = canPlan(w) && (!w.plannedStart || !w.plannedEnd);
                    const act = w.withDesign ? { stage: "Awaiting Design", action: "View work order", detail: "View only until Design handover" } : productionAction(w);
                    const builtPct = Number(w.quantity) > 0 ? Math.min(100, Math.round((Number(w.producedQty || 0) / Number(w.quantity)) * 100)) : 0;
                    const matTone = w.materialStatus === "ISSUED" || w.materialStatus === "AVAILABLE" ? "ok" : ["SHORTAGE", "PARTIAL"].includes(w.materialStatus) ? "warn" : "";
                    const matText = w.materialStatus === "ISSUED" ? "Material issued" : w.materialStatus === "AVAILABLE" ? "Material ready" : ["SHORTAGE", "PARTIAL"].includes(w.materialStatus) ? "Material shortage" : "Store check pending";
                    return (
                      <article
                        key={w._id}
                        className="prod-card prod-card--click woa-card"
                        tabIndex={0}
                        onClick={() => navigate(`/production/work-orders/${w._id}`)}
                        onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) navigate(`/production/work-orders/${w._id}`); }}
                      >
                        <div className="prod-card__head">
                          <div style={{ minWidth: 0 }}>
                            <Link className="prod-card__id" to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}>{w.number}</Link>
                            <div className="prod-card__sub">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div>
                          </div>
                          <div className="prod-card__badges">
                            {w.shopfloorLabel && <span className="prod-card__floor">{w.shopfloorLabel}</span>}
                            <StatusPill value={words(w.priority)} tone={PRIORITY_TONE[w.priority] || "neutral"} />
                          </div>
                        </div>

                        <div className="prod-card__product">
                          <strong>{w.item?.name || "—"}</strong>
                          {w.item?.sku && <span className="mono-xs">{w.item.sku}</span>}
                        </div>

                        <div className="woa-readiness-pills">
                          <span className={`woa-mini-pill${matTone ? ` woa-mini-pill--${matTone}` : ""}`}>{matText}</span>
                          {w.packageRef && (
                            <span className="woa-mini-pill">
                              <FolderOpen size={10} /> {w.packageRef}
                            </span>
                          )}
                        </div>

                        <div className="prod-card__metrics">
                          <div className="prod-card__metric">
                            <small>Built progress</small>
                            <strong>{fmtNum(w.producedQty, 6)} / {fmtNum(w.quantity, 6)}</strong>
                            <small>{builtPct}% · {fmtNum(Math.max(0, w.quantity - (w.producedQty || 0)), 6)} left</small>
                            <div className="prod-card__bar"><i style={{ width: `${builtPct}%` }} /></div>
                          </div>
                          <div className="prod-card__metric">
                            <small>Stage</small>{w.productWarning && <strong role="alert">{w.productWarning}</strong>}
                            <strong>{needsPlan ? "Awaiting planning" : act.stage}</strong>
                            <div style={{ fontSize: 11.5, color: "var(--text-2)", marginTop: 2 }}>{needsPlan ? "Set production schedule" : act.detail}</div>
                          </div>
                        </div>

                        <div className="prod-card__meta">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                            <Calendar size={12} aria-hidden="true" />
                            {w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "Not planned"}
                          </span>
                          {w.requiredBy && <span>Due <strong>{fmtDate(w.requiredBy)}</strong></span>}
                        </div>

                        <div className="prod-card__foot" onClick={(e) => e.stopPropagation()}>
                          {needsPlan ? (
                            <button type="button" className="btn btn--primary btn--sm" disabled={busy || refreshing} onClick={() => setPlanning(w._id)}>
                              Plan WO <ArrowRight size={13} />
                            </button>
                          ) : (
                            <>
                              <Link className="btn btn--primary btn--sm" to={`/production/work-orders/${w._id}`}>
                                {act.action} <ArrowRight size={13} />
                              </Link>
                              {canPlan(w) && (
                                <button type="button" className="btn btn--ghost btn--sm" disabled={busy || refreshing} onClick={() => setPlanning(w._id)}>
                                  Re-plan
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="grid-table o2c-table">
                    <thead><tr><th>Work order</th><th>Product</th><th>Floor</th><th className="num">Built</th><th>Stage</th><th>Plan</th><th>Priority</th><th>Next action</th></tr></thead>
                    <tbody>{rows.map((w) => (
                      <tr key={w._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/production/work-orders/${w._id}`)} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) navigate(`/production/work-orders/${w._id}`); }}>
                        <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}><b>{w.number}</b></Link><div className="o2c-muted o2c-small">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div></td>
                        <td data-label="Product">{w.item?.name || "—"}<div className="o2c-muted o2c-small">{w.item?.sku}</div></td>
                        <td data-label="Floor">{w.shopfloorLabel}</td>
                        <td data-label="Built" className="num">{fmtNum(w.producedQty, 6)} / {fmtNum(w.quantity, 6)}</td>
                        <td data-label="Stage">{w.productWarning && <div role="alert">{w.productWarning}</div>}<b>{w.withDesign ? "Awaiting Design" : canPlan(w) && (!w.plannedStart || !w.plannedEnd) ? "Awaiting planning" : productionAction(w).stage}</b><div className="o2c-muted o2c-small">{canPlan(w) && (!w.plannedStart || !w.plannedEnd) ? "Set the production schedule" : w.withDesign ? "View only until Design handover" : productionAction(w).detail}</div></td>
                        <td data-label="Plan" className="o2c-small">{w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "Not planned"}{w.requiredBy ? <div className="o2c-muted">due {fmtDate(w.requiredBy)}</div> : null}</td>
                        <td data-label="Priority"><StatusPill value={words(w.priority)} tone={PRIORITY_TONE[w.priority] || "neutral"} /></td>
                        <td data-label="Next action">{canPlan(w) && (!w.plannedStart || !w.plannedEnd) ? <button type="button" className="btn btn--primary btn--sm" disabled={busy || refreshing} onClick={e=>{e.stopPropagation();setPlanning(w._id);}}>Plan WO <ArrowRight size={13}/></button> : <><Link className="btn btn--sm" to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}>{w.withDesign ? "View work order" : productionAction(w).action} <ArrowRight size={13} /></Link>{canPlan(w) && <button type="button" className="btn btn--ghost btn--sm" disabled={busy || refreshing} onClick={e=>{e.stopPropagation();setPlanning(w._id);}}>Re-plan</button>}</>}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
      </Panel>
      {activePlan && !error && <SharedPlanDialog key={activePlan._id} order={{number:activePlan.number,customer:{name:activePlan.customer}}} workOrders={[activePlan]} busy={busy || loading || refreshing} onClose={()=>setPlanning(null)} onSubmit={body=>run(()=>put(`/production/handovers/${activePlan.salesOrder}/shared-plan`,body,{notify:"Production plan saved"}),{close:()=>setPlanning(null)})}/>}
      {(offset > 0 || total > PAGE) && (
        <div className="o2c-more">
          <button type="button" className="btn" disabled={offset === 0 || loading || refreshing} onClick={() => setOffset(n => Math.max(0,n-PAGE))}>Previous</button>
          <span className="o2c-muted o2c-small">Page {Math.floor(offset / PAGE) + 1} of {Math.max(1, Math.ceil(total / PAGE))}</span>
          <button type="button" className="btn" disabled={offset + PAGE >= total || loading || refreshing} onClick={() => setOffset(n => n+PAGE)}>Next</button>
        </div>
      )}
      {scope && (
        <p className="o2c-muted o2c-small">
          {rows.length ? `${offset + 1}–${offset + rows.length} of ${total} work order(s)` : `${total} matching work order(s)`} shown.
        </p>
      )}
    </>
  );
}
