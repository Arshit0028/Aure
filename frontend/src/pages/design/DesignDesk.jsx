import { useRef, useState, lazy, Suspense } from "react";
import { designNextStep } from "../../lib/designNextStep.js";
import "../../styles/focused-workspace.css";
import "../../styles/design-workspace.css";
const InlineDesignJob = lazy(() => import("./DesignJob.jsx"));
import { useSearchParams } from "react-router-dom";
import { CircleAlert, ArrowRight, X } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, EmptyState, Skeleton, StatusPill, fmtDate, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import { cn } from "../../lib/cn.js";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
import { APPROVAL_WORD, APPROVAL_TONE } from "./designWork.jsx";
import { StepPipeline, StepTrack, stepLabel } from "./designSteps.jsx";

/**
 * The design desk — every sales order with Design, by step:
 * new from Sales → technical review → BOM → drawings → finalise cost → management approval →
 * freeze → hand over to Production (GET /api/design/orders?tab=). The work itself is done on the
 * design job (/design/orders/:id), opened here in place; the SO control tower picks it up from there.
 *
 * Round 124 (presentation only): the steps are a row of filters with their counts instead of a
 * drop-down, each order shows where it is in the eight steps, and its facts are labelled. The same
 * request, the same filters in the address (tab, search, engineer) and the same actions.
 */
const ENGINEER_WORD = { me: "Assigned to me", none: "Not assigned" };

export default function DesignDesk() {
  const [active, setActive] = useState(null);
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") || "";
  const search = sp.get("search") || "";
  const engineer = sp.get("engineer") || "";
  const { data, meta, loading, error, reload } = useResource("/design/orders", { tab: tab || undefined, search: search || undefined, engineer: engineer || undefined }, { live: ["SalesOrder", "WorkOrder"] });

  const rows = data || [];
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  const tabs = meta?.tabs || [];
  const head = Boolean(meta?.scope?.head);
  const toggle = (id) => setActive((v) => (v === id ? null : id));

  return (
    <>
      <PageHeader eyebrow="Design work desk" title="Sales orders"
        subtitle="Sales orders handed to Design: review the PO and specification, attach the BOM and drawings, finalise the cost, get it approved and hand over to Production. Open an order to do its next step here." />
      {meta?.scope && <p className="dz-scope">{meta.scope.head ? "Design Head view — every order" : meta.scope.assignedOnly ? "Your desk — the orders the Design Head assigned to you" : "Every order with Design"}{meta.scope.lines ? ` on ${meta.scope.lines.join(", ")}` : ""}{meta.scope.head && meta.counts?.UNASSIGNED ? ` · ${meta.counts.UNASSIGNED} not assigned yet` : ""}.</p>}

      <div className="dz-filters">
        {head && (
          <label>Whose work
            <select className="input" value={engineer} onChange={(e) => set("engineer", e.target.value)}>
              <option value="">Everyone's</option>
              <option value="none">Not assigned</option>
              <option value="me">Assigned to me</option>
            </select>
          </label>
        )}
        {!head && engineer && (
          <span className="dz-chip">{ENGINEER_WORD[engineer] || "One engineer's orders"}
            <button type="button" aria-label="Show every order" title="Show every order" onClick={() => set("engineer", "")}><X size={13} aria-hidden="true" /></button>
          </span>
        )}
        <input className="input" type="search" placeholder="Order number or customer PO…" defaultValue={search}
          onChange={(e) => { clearTimeout(typing.current); const v = e.target.value.trim(); typing.current = setTimeout(() => set("search", v), 350); }} aria-label="Search orders" />
      </div>

      <StepPipeline compact counts={meta?.counts || {}} tabs={tabs} value={tab} label="Filter the orders by Design step"
        onChange={(k) => { setActive(null); set("tab", k); }} />

      {error ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The design desk could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        : loading && !data ? <Skeleton height={240} />
          : !rows.length ? <EmptyState title="Nothing here" body={tab ? `No order is at “${stepLabel(tab, tabs)}”.` : "No sales order is waiting on Design. Orders arrive here when Sales hands them over."} />
            : (
              <div className="dz-orders">
                {rows.map((r) => {
                  const isOpen = active === r.order._id;
                  return (
                    <article key={r.order._id} className={cn("dz-order", isOpen && "is-open")}>
                      <div className="dz-order__head">
                        <button type="button" className="dz-order__no" aria-expanded={isOpen} onClick={() => toggle(r.order._id)}>{r.order.number}</button>
                        <StatusPill value={stepLabel(r.step, tabs) || words(r.step)} tone={r.attention.length ? "alert" : r.step === "DONE" ? "ok" : "info"} />
                        {!r.enforced && <StatusPill value="Confirmed before go-live" tone="neutral" />}
                        {r.directForward && <StatusPill value="Forwarded by management" tone="warn" />}
                        {r.work?.overdue && <StatusPill value="Overdue" tone="alert" />}
                        <span className="dz-order__who">{r.order.customer?.name || "—"}{r.order.customerPoNumber ? ` · PO ${r.order.customerPoNumber}` : ""}{r.order.deliveryDate ? ` · delivery due ${fmtDate(r.order.deliveryDate)}` : ""}</span>
                      </div>

                      <StepTrack step={r.step} tabs={tabs} attention={r.attention.length > 0} />

                      <dl className="dz-facts">
                        <div><dt>Engineer</dt><dd>{r.work?.engineer ? <>{r.work.engineer.name}{r.work.dueDate ? <span className={r.work.overdue ? "dw-late" : "muted"}> · due {fmtDate(r.work.dueDate)}</span> : null}</> : <StatusPill value="Not assigned" tone="warn" />}</dd></div>
                        <div><dt>BOM</dt><dd>{r.bom || "—"}</dd></div>
                        <div><dt>Drawings</dt><dd>{r.drawings || "—"}</dd></div>
                        <div><dt>Customer approval</dt><dd>{r.work?.waived ? "Not needed" : <StatusPill value={APPROVAL_WORD[r.work?.approvalStatus || "NONE"]} tone={APPROVAL_TONE[r.work?.approvalStatus || "NONE"]} />}</dd></div>
                        <div><dt>Cost</dt><dd>{words(r.costing.status)}{r.costing.round ? ` (round ${r.costing.round})` : ""}{r.costing.totalCost != null ? ` · ${fmtMoney(r.costing.totalCost)}` : ""}{r.costing.marginPct != null ? ` · margin ${fmtNum(r.costing.marginPct, 1)}%` : ""}</dd></div>
                        {r.lines?.length ? <div><dt>Product line</dt><dd>{r.lines.map((l) => l.label).join(", ")}</dd></div> : null}
                      </dl>

                      {r.attention.length > 0 && <div className="dz-order__note" role="note"><b>Needs attention:</b> {r.attention.map((a) => `${a.name}${a.summary ? ` — ${a.summary}` : ""}`).join(" · ")}</div>}

                      <div className="dz-order__foot">
                        <span className="dz-order__from">
                          {r.handover ? <>From Sales {fmtDate(r.handover.at)} ({r.handover.byName || "—"}){r.handover.acknowledgedAt ? ` · received by ${r.handover.acknowledgedByName}` : " · not received yet"} · {r.handover.documents} document(s)</> : "No handover recorded"}
                          {r.work?.fromInquiry ? ` · from ${r.work.fromInquiry.number}` : ""}
                          {r.openClarifications ? ` · ${r.openClarifications} clarification(s) open` : ""}
                        </span>
                        <button type="button" className="btn btn--primary" aria-expanded={isOpen} onClick={() => toggle(r.order._id)}>
                          {isOpen ? "Close work area" : `Next step · ${designNextStep(r.step).label}`} <ArrowRight size={13} aria-hidden="true" />
                        </button>
                      </div>
                      {isOpen && <div className="focus-inline"><Suspense fallback={<Skeleton height={240} />}><InlineDesignJob key={r.order._id} orderId={r.order._id} embedded /></Suspense></div>}
                    </article>
                  );
                })}
              </div>
            )}
      {meta?.count != null && <p className="o2c-muted o2c-small" aria-live="polite">{meta.count} order(s) shown{tab ? ` at “${stepLabel(tab, tabs)}”` : ""}.</p>}
    </>
  );
}
