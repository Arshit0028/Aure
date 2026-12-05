import DispatchPanel from "./DispatchPanel.jsx";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ShieldCheck,
  TriangleAlert,
  Truck,
  ClipboardCheck,
  Receipt,
  ArrowRight,
  FileCheck2,
  CheckCircle2,
  Play,
} from "lucide-react";
import { useResource } from "../api/hooks.js";
import { post } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton, StatusPill, fmtDate } from "./primitives.jsx";
import ProductionBookingPanel from "./ProductionBookingPanel.jsx";
import { lifecycleCardState, matchesLifecycleStage } from "../lib/woLifecyclePresentation.js";

/**
 * What happens to a work order after the floor has finished with it.
 *
 * `COMPLETED` used to be the end of the screen as well as the end of the
 * stage list, so four departments still had work to do and nowhere to see it.
 * This is the tail of the chain: inspection, quality, accounts, and the two
 * releases that have to line up before anything leaves the plant.
 *
 * ── Why the blockers are sentences ────────────────────────────────────────
 *
 * Four separate gates have to clear — quality passed, a PDI on file, an
 * invoice raised, and sales having said yes. A greyed-out button tells you
 * none of that. "Sales has SO/2026/00003 on hold — customer site not ready"
 * tells you who to ring.
 *
 * ── Why sales release is read, not offered ────────────────────────────────
 *
 * It lives on the sales order, because Sales negotiates orders rather than
 * work orders. Showing it here and letting it be set here would put the same
 * decision in two places, which is how they come to disagree.
 */

/**
 * The ladder out of production, as data.
 *
 * `from` is the stage the action is available in, `after` is what a reader
 * needs to have happened first. Holding it as a table rather than five
 * conditionals means every step is listed whatever stage the work order is
 * at — which is the difference between "this feature is missing" and "this
 * work order is not there yet".
 */
const ACTIONS = [
  {
    /* Three stages, because a work order can be started from any of them —
       part-issued on a long job, or fully issued and simply not picked up. */
    from: ["MATERIAL_READY", "MATERIAL_CHECK", "MATERIAL_SHORTAGE", "READY_FOR_PRODUCTION"],
    path: "start",
    label: "Start production",
    cta: "Start production",
    done: "Production started",
    icon: Play,
    after: "the store issues material",
    perms: ["production.update"],
  },
  {
    from: "IN_PRODUCTION",
    path: "complete",
    label: "Production complete",
    cta: "Mark complete",
    done: "Production complete",
    icon: CheckCircle2,
    after: "material is issued and the floor has built it",
    perms: ["production.update"],
  },
  {
    from: "COMPLETED",
    path: "to-inspection",
    label: "Send to quality",
    cta: "Send to quality",
    done: "Sent to quality",
    icon: ClipboardCheck,
    after: "production is complete",
    perms: ["production.update"],
  },
  {
    from: "INSPECTION",
    path: "qc-approve",
    label: "Quality approval",
    cta: "Record QC approval",
    done: "Quality passed",
    icon: ShieldCheck,
    after: "a final inspection is recorded",
    perms: ["quality.approve"],
  },
  {
    from: "QC_PASSED",
    path: "to-accounts",
    label: "Send to accounts",
    cta: "Send to accounts",
    done: "Sent to accounts",
    icon: Receipt,
    after: "quality has passed it",
    perms: ["quality.approve", "production.update"],
  },
  {
    from: "INVOICING",
    path: "close",
    label: "Dispatch and close",
    cta: "Dispatch",
    done: "Dispatched and closed",
    icon: Truck,
    after: "quality releases it to FG and sales releases the order",
    perms: ["dispatch.create", "dispatch.update", "production.approve"],
  },
];

export default function WorkOrderTail({ workOrderId, stage, status, revision, producedQty, plannedQty, onChanged, context }) {
  const { can } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const posting = useRef(false);
  const bookingRef = useRef(null);
  const readinessRevision = useRef(revision);

  const { data, error, loading, refreshing, reload: refresh } = useResource(
    `/production/work-orders/${workOrderId}/dispatch-readiness`, undefined, { quiet: true, live: ["WorkOrder", "MaterialIssue", "ProductionEntry", "Inspection", "SalesOrder", "Shipment"] },
  );
  useEffect(() => {
    if (readinessRevision.current !== revision) { readinessRevision.current = revision; refresh(); }
  }, [revision, refresh]);
  /*
   * Quality reports are a nice-to-have on this panel, not a dependency.
   *
   * The endpoint is new; a backend that has not been updated yet returns 404,
   * and useResource surfaces that as a red toast over a panel that is
   * otherwise working. The reports section simply does not render when it
   * comes back empty — a missing list is better than an error about a list.
   */
  const { data: quality, error: qualityError } = useResource(
    `/quality/inspections/by-work-order/${workOrderId}/reports`, undefined, {quiet:true, live:["Inspection","WorkOrder"]},
  );

  /* The open final inspection, so the quality step can link straight to it. */
  const { data: openList } = useResource("/quality/inspections", {
    referenceId: workOrderId,
    stage: "FINAL",
    limit: 5,
  }, {quiet:true,live:["Inspection","WorkOrder"]});
  const openInspection =
    (openList || []).find((i) => i.status !== "POSTED") || (openList || [])[0];
  const inspectionHref = openInspection
    ? `/quality/inspections/${openInspection._id}`
    : "/quality/queue";

  const act = async (path, label) => {
    const action = ACTIONS.find(a => a.path === path);
    if (!action || !can(...action.perms) || status === "CANCELLED" || posting.current || busy || loading || refreshing || error || !data || (stage && stage !== data.workOrder?.stage)) return;
    if (!lifecycleCardState({stage: data.workOrder?.stage, from: action.from, path, allowed:true, anyIssued:data.material?.anyIssued, producedQty, canDispatch:data.canDispatch}).enabled) return;
    if (path === "complete" && Number(producedQty) < Number(plannedQty) && !window.confirm(`Only ${producedQty || 0} of ${plannedQty} units are recorded. Mark this job complete with a shortfall?`)) return;
    posting.current = true;
    setBusy(true);
    try {
      await post(`/production/work-orders/${workOrderId}/${path}`, {});
      toast.success(label);
      await onChanged?.();
      await refresh();
    } catch (err) {
      toast.error(err.message || "That did not go through");
    } finally {
      posting.current = false;
      setBusy(false);
    }
  };

  const current = data?.workOrder?.stage || stage;
  const locked = status === "CANCELLED" || Boolean(stage && current !== stage);
  const checking = loading || refreshing || Boolean(error) || !data || locked;
  const active = ACTIONS.find(a => matchesLifecycleStage(current, a.from));
  const activeReason = locked ? (status === "CANCELLED" ? "This work order is cancelled." : "The work order has changed. Refresh its latest status.") : error ? "Readiness could not be checked. Retry before performing an action." : active?.path === "start" && data?.material?.anyIssued !== true ? "Store must issue material before production starts." : active?.path === "complete" && !(Number(producedQty) > 0) ? "Record production output before marking the job complete." : active && !can(...active.perms) ? "The current step requires an authorized employee." : active?.path === "close" && !data?.canDispatch ? (data?.blockers?.[0] || "Waiting for dispatch clearance.") : active ? active.label : current === "CLOSED" ? "This work order is closed." : "Complete the work-order approval, engineering and material checks first.";
  const openBooking = () => {
    if (bookingRef.current) { bookingRef.current.open = true; bookingRef.current.scrollIntoView({ block: "start", behavior: "smooth" }); }
  };
  return (
    <Panel title="Work order actions" actions={<button type="button" className="btn btn--ghost btn--sm" disabled={busy || refreshing} onClick={async () => { await onChanged?.(); await refresh(); }}>Refresh status</button>}>
      {context}
      <div className="wo-next-action" role="status">
        <span><small>Current stage</small><strong>{String(current || "Not started").replace(/_/g, " ")}</strong></span>
        <span><small>Next action / blocker</small><strong>{checking && !error && !locked ? "Checking readiness…" : activeReason}</strong></span>
      </div>
      {error && <p role="alert" className="muted">Workflow readiness is unavailable. No lifecycle action is enabled until the server responds.</p>}
      <div className="wo-action-grid" aria-label="Work order lifecycle">
        {ACTIONS.map((a, i) => {
          const Icon = a.icon;
          const allowed = can(...a.perms);
          const {live,passed,blocked,enabled} = lifecycleCardState({stage:current,from:a.from,path:a.path,allowed,checking,busy,anyIssued:data?.material?.anyIssued,producedQty,canDispatch:data?.canDispatch});
          const hint = passed ? "Completed" : !live ? `After ${a.after}` : !allowed ? "Authorized role required" : blocked ? (a.path === "start" ? "Waiting for material issue" : a.path === "close" ? "Waiting for dispatch clearance" : "Record output first") : "Current step";
          return <div key={a.path} className={`wo-action-card${live && !passed ? " is-current" : ""}${passed ? " is-complete" : ""}`}>
            <div className="wo-action-heading"><Icon size={17} aria-hidden="true"/><small>{String(i+1).padStart(2,"0")}</small></div>
            <strong>{a.label}</strong><small>{hint}</small>
            {a.path === "qc-approve" && enabled ? <Link className="btn btn--primary btn--sm" to={inspectionHref}>{openInspection ? "Open inspection" : "Go to quality"}</Link> :
              a.path === "close" ? <button type="button" className="btn btn--sm" disabled={!enabled} onClick={() => document.getElementById("wo-dispatch-action")?.scrollIntoView({block:"center",behavior:"smooth"})}>{passed ? "Completed" : "Open dispatch"}</button> :
              <button type="button" className={`btn btn--sm${live && !blocked && allowed ? " btn--primary" : ""}`} disabled={!enabled || a.path === "qc-approve"} onClick={() => act(a.path,a.done)}>{passed ? "Completed" : busy && live ? "Working…" : a.cta}</button>}
          </div>;
        })}
      </div>
      {current === "IN_PRODUCTION" && !checking && can("production.create", "production.update") && <div className="wo-inline-actions"><button type="button" className="btn btn--primary" onClick={openBooking}><ClipboardCheck size={14}/> Record production output</button></div>}
      <details ref={bookingRef} className="wo-fold wo-fold-inner" open={current === "IN_PRODUCTION"}>
        <summary>Production output, drafts &amp; short-close</summary>
        <div className="wo-fold-body"><ProductionBookingPanel workOrderId={workOrderId} stage={current} hideStartAction onChange={async () => { await onChanged?.(); await refresh(); }} /></div>
      </details>
      {current === "INVOICING" && can("dispatch.create", "dispatch.update", "production.approve") && !locked && data && <section id="wo-dispatch-action" className="wo-dispatch-action"><h3>Dispatch controls</h3><DispatchPanel workOrderId={workOrderId} canDispatch={!checking && data.canDispatch} onDone={async () => { await onChanged?.(); await refresh(); }} /></section>}
      <details className="wo-fold wo-fold-inner" open={current === "INVOICING" || current === "QC_PASSED"}>
        <summary>Quality, finished goods, sales release &amp; dispatch status</summary>
        <div className="wo-fold-body">
        {!data ? <Skeleton height={48}/> : <>
      {/* The four gates, each as a sentence naming what to do about it. */}
      {data.phase === "NOT_BUILT" ? null : data.blockers?.length > 0 ? (
        <div className="banner banner--warn" role="note">
          <TriangleAlert size={15} aria-hidden="true" />
          <div>
            {data.blockers.map((b, i) => (
              <p key={i} style={{ margin: i ? "4px 0 0" : 0 }}>
                {b}
              </p>
            ))}
          </div>
        </div>
      ) : (
        <div className="banner banner--ok">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>
            Quality, stock and sales have all cleared. This can ship — Finance raises the tax invoice from the shipment.
          </span>
        </div>
      )}

      <dl className="fact-list" style={{ marginTop: 10 }}>
        <div>
          <dt>Quality</dt>
          <dd>
            {data.quality?.passedAt
              ? fmtDate(data.quality.passedAt)
              : "not passed"}
            {data.quality?.inspections?.length > 0 && (
              <span className="muted mono-xs">
                {" "}
                · {data.quality.inspections.join(", ")}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>PDI report</dt>
          <dd>
            {data.quality?.hasPdi ? (
              <span style={{ color: "var(--color-emer-600)" }}>on file</span>
            ) : (
              <span style={{ color: "var(--color-amber-700)" }}>missing</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Released to FG</dt>
          <dd>{data.stock?.releasedToFg ?? 0}</dd>
        </div>
        <div>
          <dt>Invoice</dt>
          <dd>
            {data.accounts?.invoiceNumber || (
              <span className="muted">raised by Finance after dispatch</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Sales release</dt>
          <dd>
            {data.sales ? (
              <>
                <StatusPill value={data.sales.decision} />
                {data.sales.reason && (
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    {data.sales.reason}
                  </div>
                )}
              </>
            ) : (
              <span className="muted">no sales order</span>
            )}
          </dd>
        </div>
      </dl>

      {/* Documents that travel with the goods, so dispatch can assemble the
          pack from here rather than hunting through inspections. */}
      {qualityError && (
        <p className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>
          Quality reports could not be loaded. Refresh the page or open the Quality module.
        </p>
      )}

      {quality?.customerFacing?.length > 0 && (
        <>
          <h3 className="drawer__label" style={{ marginTop: 14 }}>
            Goes with the dispatch
          </h3>
          <ul className="report-list report-list--compact">
            {quality.customerFacing.map((r, i) => (
              <li key={i}>
                <span className="report-list__icon">
                  <FileCheck2 size={13} aria-hidden="true" />
                </span>
                <span className="report-list__body">
                  <span className="report-list__type">
                    {r.type.replace(/_/g, " ")}
                  </span>
                  <span className="report-list__name">{r.name}</span>
                </span>
                {r.url && (
                  <a
                    className="btn btn--ghost btn--sm"
                    href={r.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open
                  </a>
                )}
              </li>
            ))}
          </ul>
        </>
      )}


      {current === "CLOSED" && <DispatchPanel workOrderId={workOrderId} canDispatch={false} />}
      <div className="design-actions">
        <Link className="btn btn--ghost btn--sm" to={`/quality/inspections?referenceNumber=${encodeURIComponent(data.workOrder?.number || "")}`}>Inspections</Link>
      </div>
        </>}
        </div>
      </details>
    </Panel>
  );
}
