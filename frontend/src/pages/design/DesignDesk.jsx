import { useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, PencilRuler, ArrowRight } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { useRunner, words } from "../o2c/common.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import { APPROVAL_WORD, APPROVAL_TONE } from "./designWork.jsx";

/**
 * The design desk — every sales order with Design, by step:
 * new from Sales → technical review → BOM → drawings → finalise cost → management approval →
 * freeze → hand over to Production (GET /api/design/orders?tab=). The work itself is done on the
 * design job (/design/orders/:id); the SO control tower picks it up from there.
 */
export default function DesignDesk() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") || "";
  const search = sp.get("search") || "";
  const engineer = sp.get("engineer") || "";
  const { data, meta, loading, error, reload } = useResource("/design/orders", { tab: tab || undefined, search: search || undefined, engineer: engineer || undefined }, { live: ["SalesOrder", "WorkOrder"] });
  const { busy, run } = useRunner(reload);
  const rows = data || [];
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  const tabs = meta?.tabs || [];
  const open = Object.entries(meta?.counts || {}).filter(([k]) => k !== "DONE").reduce((t, [, n]) => t + n, 0);

  return (
    <>
      <PageHeader eyebrow="Design" title={<><PencilRuler size={20} style={{ verticalAlign: -3 }} /> Design desk</>}
        subtitle="Sales orders handed to Design: review the PO and specification, attach the BOM and drawings, finalise the cost, get it approved and hand over to Production." />
      {meta?.scope && <p className="inq-scope">{meta.scope.head ? "Design Head view — every order" : meta.scope.assignedOnly ? "Your desk — the orders the Design Head assigned to you" : "Every order with Design"}{meta.scope.lines ? ` on ${meta.scope.lines.join(", ")}` : ""}{meta.scope.head && meta.counts?.UNASSIGNED ? ` · ${meta.counts.UNASSIGNED} not assigned yet` : ""}.</p>}
      <div className="o2c-toolbar">
        {meta?.scope?.head && (
          <select className="input" value={engineer} onChange={(e) => set("engineer", e.target.value)} aria-label="Whose work">
            <option value="">Everyone's</option>
            <option value="none">Not assigned</option>
            <option value="me">Assigned to me</option>
          </select>
        )}
        <input className="input" type="search" placeholder="Order number or customer PO…" defaultValue={search}
          onChange={(e) => { clearTimeout(typing.current); const v = e.target.value.trim(); typing.current = setTimeout(() => set("search", v), 350); }} aria-label="Search orders" />
      </div>
      <div className="twr-tabs" role="tablist" aria-label="Design steps">
        <button type="button" role="tab" aria-selected={!tab} className={`twr-tab${!tab ? " is-on" : ""}`} onClick={() => set("tab", "")}>Open<b>{open}</b></button>
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={`twr-tab${tab === t.key ? " is-on" : ""}`} onClick={() => set("tab", t.key)}>{t.label}<b>{meta.counts?.[t.key] ?? 0}</b></button>
        ))}
      </div>

      {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The design desk could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="Nothing here" body={tab ? "No order is at this step." : "No sales order is waiting on Design. Orders arrive here when Sales hands them over."} />
            : (
              <div className="twr-cards">
                {rows.map((r) => (
                  <article key={r.order._id} className="twr-card">
                    <div className="twr-card__head">
                      <Link className="twr-card__title" to={`/design/orders/${r.order._id}`}>{r.order.number}</Link>
                      <StatusPill value={(tabs.find((t) => t.key === r.step)?.label) || words(r.step)} tone={r.attention.length ? "alert" : r.step === "DONE" ? "ok" : "info"} />
                      {!r.enforced && <StatusPill value="Confirmed before go-live" tone="neutral" />}
                      <span className="twr-muted twr-small">{r.order.customer?.name || "—"}{r.order.customerPoNumber ? ` · PO ${r.order.customerPoNumber}` : ""}{r.order.deliveryDate ? ` · due ${fmtDate(r.order.deliveryDate)}` : ""}</span>
                    </div>
                    <div className="twr-small">
                      {r.handover ? <>From Sales {fmtDate(r.handover.at)} ({r.handover.byName || "—"}){r.handover.acknowledgedAt ? ` · received by ${r.handover.acknowledgedByName}` : " · not received yet"} · {r.handover.documents} document(s)</> : "No handover recorded"}
                    </div>
                    <div className="twr-small">
                      {r.work?.engineer ? <>Engineer: <b>{r.work.engineer.name}</b>{r.work.dueDate ? ` · due ${fmtDate(r.work.dueDate)}` : ""}</> : <StatusPill value="Not assigned" tone="warn" />}
                      {r.work?.overdue && <span className="dw-late"> · overdue</span>}
                      {r.lines?.length ? <span className="twr-muted"> · {r.lines.map((l) => l.label).join(", ")}</span> : null}
                      {r.work?.fromInquiry ? <span className="twr-muted"> · from {r.work.fromInquiry.number}</span> : null}
                      {r.directForward ? <> <StatusPill value="Forwarded by management" tone="warn" /></> : null}
                    </div>
                    <div className="twr-small twr-muted">BOM: {r.bom || "—"} · Drawings: {r.drawings || "—"} · Customer: {r.work?.waived ? "approval not needed" : <StatusPill value={APPROVAL_WORD[r.work?.approvalStatus || "NONE"]} tone={APPROVAL_TONE[r.work?.approvalStatus || "NONE"]} />}</div>
                    <div className="twr-small twr-muted">Cost: {words(r.costing.status)}{r.costing.round ? ` (round ${r.costing.round})` : ""}{r.costing.totalCost != null ? ` · ${fmtMoney(r.costing.totalCost)}` : ""}{r.costing.marginPct != null ? ` · margin ${fmtNum(r.costing.marginPct, 1)}%` : ""}{r.openClarifications ? ` · ${r.openClarifications} clarification(s) open` : ""}</div>
                    {r.attention.length > 0 && <div className="o2c-note">{r.attention.map((a) => `${a.name}${a.summary ? ` — ${a.summary}` : ""}`).join(" · ")}</div>}
                    <div className="twr-card__actions">
                      {r.step === "NEW" && can("design.update") && <button type="button" className="btn btn--primary" disabled={busy} onClick={() => run(() => post(`/design/orders/${r.order._id}/acknowledge`, {}, { notify: `${r.order.number} received in Design` }))}>Receive the order</button>}
                      <Link className="btn" to={`/design/orders/${r.order._id}`}>Open the design job <ArrowRight size={13} aria-hidden="true" /></Link>
                    </div>
                  </article>
                ))}
              </div>
            )}
      {meta?.count != null && <p className="o2c-muted o2c-small">{meta.count} order(s) shown.</p>}
    </>
  );
}
