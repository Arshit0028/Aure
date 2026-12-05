import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Inbox, RadioTower } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { useRunner, words } from "../o2c/common.jsx";
import { PlanDialog } from "../o2c/dialogs.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";

/**
 * Production's inbox — sales orders Design has handed over with frozen drawings and BOM
 * (GET /api/production/handovers): receive the handover (O2C-309), plan and schedule the work
 * orders (O2C-401), then build them from the shop-floor queue. Each person sees the work orders on
 * their own shop floors.
 */
export default function Handovers({ embedded = false }) {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") || "NEW";
  const floor = sp.get("floor") || "";
  const { data, meta, loading, error, reload } = useResource("/production/handovers", { tab, floor: floor || undefined }, { live: ["SalesOrder", "WorkOrder"] });
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(reload);
  const rows = data || [];
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const floors = (meta?.shopfloors || []).filter((f) => !meta?.floors || meta.floors.includes(f.key));
  const mayPlan = can("production.create");

  return (
    <>
      {!embedded && <PageHeader eyebrow="Production" title={<><Inbox size={20} style={{ verticalAlign: -3 }} /> Handovers from Design</>}
        subtitle="Orders Design has frozen and handed over. Receive each one, plan its work orders, then build them from the shop-floor queue."
        actions={<Link className="btn" to="/production/work-orders">Shop-floor work orders</Link>} />}
      <div className="twr-tabs" role="tablist" aria-label="Handover status">
        {(meta?.tabs || []).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`twr-tab${tab === t.key ? " is-on" : ""}`} onClick={() => set("tab", t.key === "NEW" ? "" : t.key)}>{t.label}<b>{meta.counts?.[t.key] ?? 0}</b></button>
        ))}
      </div>
      {floors.length > 1 && (
        <div className="o2c-toolbar">
          <select className="select" value={floor} onChange={(e) => set("floor", e.target.value)} aria-label="Shop floor">
            <option value="">{meta?.floors ? "My floors" : "Every floor"}</option>
            {floors.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>
      )}

      {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The handovers could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="Nothing here" body={tab === "NEW" ? "No new handover from Design for your shop floors." : "No order in this list."} />
            : (
              <div className="twr-cards">
                {rows.map((r) => (
                  <article key={r.order._id} className="twr-card">
                    <div className="twr-card__head">
                      <span className="twr-card__title">{r.order.number}</span>
                      <StatusPill value={r.tab === "NEW" ? "New" : r.tab === "TO_PLAN" ? "To plan" : "Planned"} tone={r.tab === "NEW" ? "signal" : r.tab === "TO_PLAN" ? "info" : "ok"} />
                      <span className="twr-muted twr-small">{r.order.customer?.name || "—"}{r.order.customerPoNumber ? ` · PO ${r.order.customerPoNumber}` : ""}{r.order.deliveryDate ? ` · delivery ${fmtDate(r.order.deliveryDate)}` : ""} · {r.shopfloors.join(", ")}</span>
                    </div>
                    <div className="twr-small">{r.parallelDesign ? "Available for planning · Design continues separately" : `From Design ${fmtDate(r.handover.at)} (${r.handover.byName || "—"})`}{r.frozen ? ` · drawings and BOM frozen ${fmtDate(r.frozen.at)}` : ""}{r.handover.acknowledgedAt ? ` · received by ${r.handover.acknowledgedByName}` : ""}</div>
                    {r.handover.note && <div className="twr-small twr-muted">“{r.handover.note}”</div>}
                    <table className="twr-table">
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
                    </table>
                    <div className="twr-card__actions">
                      {mayPlan && !r.parallelDesign && !r.handover.acknowledgedAt && <button type="button" className="btn btn--primary" disabled={busy} onClick={() => run(() => post(`/production/handovers/${r.order._id}/acknowledge`, {}, { notify: `${r.order.number} received in Production` }))}>Receive the handover</button>}
                      {mayPlan && <button type="button" className={`btn${r.tab === "TO_PLAN" ? " btn--primary" : ""}`} disabled={busy} onClick={() => setDlg(r)}>{r.planning ? "Re-plan" : "Plan and schedule"}</button>}
                      {can("sales.read", "design.read", "production.read") && <Link className="btn btn--ghost" to={`/o2c/orders/${r.order._id}`}><RadioTower size={13} aria-hidden="true" /> Track the order</Link>}
                    </div>
                  </article>
                ))}
              </div>
            )}

      {dlg && <PlanDialog workOrders={dlg.workOrders} planned={dlg.workOrders.map((w) => ({ workOrder: w._id, plannedStart: w.plannedStart, plannedEnd: w.plannedEnd }))} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => run(() => put(`/production/handovers/${dlg.order._id}/plan`, b, { notify: "Production plan saved" }), { close: () => setDlg(null) })} />}
    </>
  );
}
