import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Inbox, RadioTower } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { useRunner, words } from "../o2c/common.jsx";
import { PlanDialog, SharedPlanDialog } from "../o2c/dialogs.jsx";
import { eligibleForSharedPlan, commonPlanDates } from "../../lib/sharedProductionPlan.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";

/**
 * Production's inbox — sales orders Design has handed over with frozen drawings and BOM
 * (GET /api/production/handovers): receive the handover (O2C-309), plan and schedule the work
 * orders (O2C-401), then build them from the shop-floor queue. Each person sees the work orders on
 * their own shop floors.
 */
export default function Handovers({ embedded = false, unified=false }) {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const [includePlanned,setIncludePlanned]=useState(false);
  const tab = unified ? "ALL" : sp.get("tab") || "NEW";
  const floor = sp.get("floor") || "";
  const { data, meta, loading, error, refreshing, reload } = useResource("/production/handovers", { tab, floor: floor || undefined }, { reportLiveError: true, quiet: true, live: ["SalesOrder", "WorkOrder", "OrderLifecycle"] });
  const [dlg, setDlg] = useState(null);
  const [individual, setIndividual] = useState(null);
  const { busy, run } = useRunner(reload);
  const rows = (data||[]).filter(r=>!unified||includePlanned||r.tab!=="PLANNED");
  const set = (k, v) => { setDlg(null); setIndividual(null); const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const floors = (meta?.shopfloors || []).filter((f) => !meta?.floors || meta.floors.includes(f.key));
  const mayPlan = can("production.create");

  return (
    <>
      {!embedded && <PageHeader eyebrow="Production" title={<><Inbox size={20} style={{ verticalAlign: -3 }} /> Handovers from Design</>}
        subtitle="Orders Design has frozen and handed over. Receive each one, plan its work orders, then build them from the shop-floor queue."
        actions={<Link className="btn" to="/production/work-orders">Shop-floor work orders</Link>} />}
      {unified?<div className="focus-filter"><label><input type="checkbox" checked={includePlanned} onChange={e=>setIncludePlanned(e.target.checked)}/> Include already planned orders</label><span className="muted">{rows.length} orders in this view</span></div>:<div className="twr-tabs" role="tablist" aria-label="Handover status">
        {(meta?.tabs || []).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`twr-tab${tab === t.key ? " is-on" : ""}`} onClick={() => set("tab", t.key === "NEW" ? "" : t.key)}>{t.label}<b>{meta.counts?.[t.key] ?? 0}</b></button>
        ))}
      </div>}
      {!unified&&floors.length > 1 && (
        <div className="o2c-toolbar">
          <select className="select" value={floor} onChange={(e) => set("floor", e.target.value)} aria-label="Shop floor">
            <option value="">{meta?.floors ? "My floors" : "Every floor"}</option>
            {floors.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>
      )}

      {error ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The handovers could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="Nothing here" body={unified?"No incoming or unplanned order on your selected floors.":tab === "NEW" ? "No new handover from Design for your shop floors." : "No order in this list."} />
            : (
              <div className="twr-cards">
                {rows.map((r) => { const eligible = r.workOrders.filter(eligibleForSharedPlan); const dates=commonPlanDates(eligible); return (
                  <article key={r.order._id} className="twr-card">
                    <div className="twr-card__head">
                      <span className="twr-card__title">{r.order.number}</span>
                      <StatusPill value={r.tab === "NEW" ? "New" : r.tab === "TO_PLAN" ? "To plan" : "Planned"} tone={r.tab === "NEW" ? "signal" : r.tab === "TO_PLAN" ? "info" : "ok"} />
                      <span className="twr-muted twr-small">{r.order.customer?.name || "—"}{r.order.customerPoNumber ? ` · PO ${r.order.customerPoNumber}` : ""}{r.order.deliveryDate ? ` · delivery ${fmtDate(r.order.deliveryDate)}` : ""} · {r.shopfloors.join(", ")}</span>
                    </div>
                    <div className="twr-small">{r.parallelDesign ? "Available for planning · Design continues separately" : `From Design ${fmtDate(r.handover.at)} (${r.handover.byName || "—"})`}{r.frozen ? ` · drawings and BOM frozen ${fmtDate(r.frozen.at)}` : ""}{r.handover.acknowledgedAt ? ` · received by ${r.handover.acknowledgedByName}` : ""}</div>
                    {r.handover.note && <div className="twr-small twr-muted">“{r.handover.note}”</div>}
                    <div className="twr-plan-summary">
                      <div><small>Visible work orders</small><strong>{r.workOrders.length}</strong></div>
                      <div><small>Eligible for planning</small><strong>{eligible.length}</strong></div>
                      <div><small>Current plan for eligible jobs</small><strong>{dates.start && dates.end ? `${fmtDate(dates.start)} → ${fmtDate(dates.end)}` : eligible.some(w=>w.plannedStart||w.plannedEnd) ? "Mixed / incomplete dates" : "Not planned"}</strong></div>
                    </div>
                    <div className="twr-card__actions twr-plan-actions">
                      {mayPlan && !r.parallelDesign && !r.handover.acknowledgedAt && <button type="button" className="btn" disabled={busy || refreshing} onClick={() => run(() => post(`/production/handovers/${r.order._id}/acknowledge`, {}, { notify: `${r.order.number} received in Production` }))}>Receive the handover</button>}
                      {mayPlan && <button type="button" className="btn btn--primary" disabled={busy || refreshing || !eligible.length} onClick={() => setDlg(r)}>{eligible.some(w=>w.plannedStart) ? "Re-plan order" : "Plan order"}</button>}
                      {mayPlan && <button type="button" className="btn btn--ghost" disabled={busy || refreshing || !eligible.length} onClick={()=>setIndividual(r)}>Plan individual WOs</button>}
                      {can("sales.read", "design.read", "production.read") && <Link className="btn btn--ghost" to={`/o2c/orders/${r.order._id}`}><RadioTower size={13} /> Track the order</Link>}
                    </div>
                    <details className="twr-plan-details"><summary>View {r.workOrders.length} work orders and plan dates</summary><div className="table-wrap twr-plan-table"><table className="twr-table">
                      <thead><tr><th>Work order</th><th>Floor</th><th className="num">Built</th><th>Stage</th><th>Plan</th></tr></thead>
                      <tbody>{r.workOrders.map((w) => (
                        <tr key={w._id}>
                          <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`}><b>{w.number}</b></Link><div className="twr-muted twr-small">{w.item?.name}</div></td>
                          <td data-label="Floor">{w.shopfloorLabel}</td>
                          <td data-label="Built" className="num">{fmtNum(w.producedQty, 6)} / {fmtNum(w.quantity, 6)}</td>
                          <td data-label="Stage">{words(w.productionStage)}<div className="twr-muted twr-small">material {words(w.materialStatus)}{w.sentToQualityAt ? ` · to Quality ${fmtDate(w.sentToQualityAt)}` : ""}</div></td>
                          <td data-label="Plan" className="twr-small">{w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "Not planned"}</td>
                        </tr>
                      ))}</tbody>
                    </table></div></details>
                  </article>
                ); })}
              </div>
            )}

      {dlg && !error && <SharedPlanDialog key={dlg.order._id} order={dlg.order} workOrders={dlg.workOrders} busy={busy || refreshing || loading} onClose={()=>setDlg(null)}
        onSubmit={b=>run(()=>put(`/production/handovers/${dlg.order._id}/shared-plan`,b,{notify:"Production plan saved"}),{close:()=>setDlg(null)})}/>}
      {individual && !error && <PlanDialog workOrders={individual.workOrders.filter(eligibleForSharedPlan)} planned={individual.workOrders.map(w=>({workOrder:w._id,plannedStart:w.plannedStart,plannedEnd:w.plannedEnd,sequence:w.planSequence,workCenter:w.planWorkCenter,note:w.planNote}))} busy={busy || refreshing} onClose={()=>setIndividual(null)}
        onSubmit={b=>run(()=>put(`/production/handovers/${individual.order._id}/plan`,b,{notify:"Production plan saved"}),{close:()=>setIndividual(null)})}/>}

    </>
  );
}
