import DispatchPanel from "./DispatchPanel.jsx";
import { useState } from "react";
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

const STEP_ORDER = [
  "MATERIAL_CHECK",
  "MATERIAL_SHORTAGE",
  "MATERIAL_READY",
  "IN_PRODUCTION",
  "COMPLETED",
  "INSPECTION",
  "QC_PASSED",
  "INVOICING",
  "CLOSED",
];

const STEPS = [
  { key: "IN_PRODUCTION", label: "On the floor", icon: CheckCircle2 },
  { key: "COMPLETED", label: "Built", icon: CheckCircle2 },
  { key: "INSPECTION", label: "With quality", icon: ClipboardCheck },
  { key: "QC_PASSED", label: "Quality passed", icon: ShieldCheck },
  { key: "INVOICING", label: "With accounts", icon: Receipt },
  { key: "CLOSED", label: "Closed", icon: Truck },
];

export default function WorkOrderTail({ workOrderId, stage, onChanged }) {
  const { can } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const { data, reload: refresh } = useResource(
    `/production/work-orders/${workOrderId}/dispatch-readiness`,
  );
  /*
   * Quality reports are a nice-to-have on this panel, not a dependency.
   *
   * The endpoint is new; a backend that has not been updated yet returns 404,
   * and useResource surfaces that as a red toast over a panel that is
   * otherwise working. The reports section simply does not render when it
   * comes back empty — a missing list is better than an error about a list.
   */
  const { data: quality, error: qualityError } = useResource(
    `/quality/inspections/by-work-order/${workOrderId}/reports`,
  );

  /* The open final inspection, so the quality step can link straight to it. */
  const { data: openList } = useResource("/quality/inspections", {
    referenceId: workOrderId,
    stage: "FINAL",
    limit: 5,
  });
  const openInspection =
    (openList || []).find((i) => i.status !== "POSTED") || (openList || [])[0];
  const inspectionHref = openInspection
    ? `/quality/inspections/${openInspection._id}`
    : "/quality/queue";

  const act = async (path, label) => {
    setBusy(true);
    try {
      await post(`/production/work-orders/${workOrderId}/${path}`, {});
      toast.success(label);
      refresh();
      onChanged?.();
    } catch (err) {
      toast.error(err.message || "That did not go through");
    } finally {
      setBusy(false);
    }
  };

  if (!data)
    return (
      <Panel title="After production">
        <Skeleton height={120} />
      </Panel>
    );

  const reached = STEPS.findIndex((s) => s.key === stage);

  return (
    <Panel title="After production">
      <ol className="tail-steps">
        {STEPS.map((s, i) => {
          const Icon = s.icon;
          const done = reached >= 0 && i < reached;
          const here = s.key === stage;
          return (
            <li
              key={s.key}
              className={`tail-step${done ? " is-done" : ""}${here ? " is-here" : ""}`}
            >
              <Icon size={13} aria-hidden="true" />
              <span>{s.label}</span>
            </li>
          );
        })}
      </ol>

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
          Quality reports are unavailable — the backend may not have the
          <code className="mono-xs"> /quality/inspections/by-work-order </code>
          endpoint yet.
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

      {/*
        The ladder, always visible.
        These used to be hidden unless the stage matched exactly, so a work
        order stuck at the wrong stage showed no buttons and no reason — which
        reads as a missing feature rather than a work order that has not got
        there yet. Every step is listed; the one that is live is enabled and
        the rest say what they are waiting for.
      */}
      <div className="tail-ladder">
        {ACTIONS.map((a) => {
          const Icon = a.icon;
          const froms = [].concat(a.from);
          const live = froms.includes(stage);
          const passed =
            STEP_ORDER.indexOf(stage) >
            Math.max(...froms.map((f) => STEP_ORDER.indexOf(f)));
          const allowed = can(...a.perms);

          return (
            <div
              key={a.path}
              className={`tail-action${live ? " is-live" : ""}${passed ? " is-done" : ""}`}
            >
              <span className="tail-action__label">
                <Icon size={13} aria-hidden="true" /> {a.label}
              </span>

              {/*
                At the quality step, the live action is the inspection itself.
                "Record QC approval" used to sit here and refuse, because the
                approval reads a signed inspection and there was no route from
                this panel to the place that signs one. It now opens it.
              */}
              {live && allowed && a.path === "qc-approve" && (
                <Link className="btn btn--primary btn--sm" to={inspectionHref}>
                  {openInspection
                    ? `Open ${openInspection.number}`
                    : "Go to quality"}
                </Link>
              )}

              {live && allowed && a.path === "close" && (
                <DispatchPanel workOrderId={workOrderId} canDispatch={data.canDispatch} onDone={() => { refresh(); onChanged?.(); }} />
              )}
              {live && allowed && a.path !== "qc-approve" && a.path !== "close" && (
                /* Production starts only after the store has issued material (round 101): the
                   button waits for the first issue instead of offering a click the server refuses. */
                a.path === "start" && data.material && !data.material.anyIssued ? (
                  <span className="muted" style={{ fontSize: 11.5 }} title="Start production is possible once the store has issued material against this work order">
                    waits for the store to issue material
                  </span>
                ) : (
                  <button
                    className="btn btn--primary btn--sm"
                    disabled={busy || (a.path === "close" && !data.canDispatch)}
                    onClick={() => act(a.path, a.done)}
                  >
                    {busy ? "Working…" : a.cta}
                  </button>
                )
              )}

              {live && !allowed && (
                <span className="muted" style={{ fontSize: 11.5 }}>
                  needs {a.perms[0]}
                </span>
              )}

              {!live && (
                <span className="muted" style={{ fontSize: 11.5 }}>
                  {passed ? "done" : `after ${a.after}`}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {stage === "CLOSED" && <DispatchPanel workOrderId={workOrderId} canDispatch={false} />}
      <ProductionBookingPanel workOrderId={workOrderId} onChange={refresh} />

      <div className="design-actions">
        <Link
          className="btn btn--ghost btn--sm"
          to={`/quality/inspections?referenceNumber=${data.workOrder?.number || ""}`}
        >
          Inspections
        </Link>
      </div>
    </Panel>
  );
}
