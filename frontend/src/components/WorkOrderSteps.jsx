import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, Circle, CircleDot, CircleSlash, Clock, ListChecks, MapPin, TriangleAlert } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { Drawer, fmtDateTime } from "./primitives.jsx";
import "../styles/wo-steps.css";

/**
 * "Steps completed" on the work order (round 113): one button at the top of the page that opens
 * every step of the work order — done (when, by whom), the one to do now (who does it, and a link
 * to where), and what comes after. Read from GET /production/work-orders/:id/steps, which builds
 * it from what the work order records; nothing here changes a step or who may do it.
 *
 * Also shows which shop floor the work order is on, with a warning when its product has no
 * shop-floor group (it would sit under "Other", off its floor's list).
 */
const ICON = { done: CheckCircle2, partial: CircleDot, approval: Clock, skipped: CircleSlash, waiting: Circle };
const STATE_TEXT = { done: "Done", partial: "Part done", approval: "Waiting for approval", skipped: "Not needed", waiting: "To do" };

export default function WorkOrderSteps({ workOrderId, inline = false }) {
  const [open, setOpen] = useState(false);
  const { data, error } = useResource(workOrderId ? `/production/work-orders/${workOrderId}/steps` : null, undefined, { live: ["WorkOrder", "MaterialRequest", "ProductionEntry"] });
  if (error || !data) return null;
  const { summary, steps, shopfloor } = data;
  const floor = <span className={`wos-floor${shopfloor.named ? "" : " wos-floor--warn"}`} title={shopfloor.named ? "The shop floor this work order is built on" : "Product has no named shop-floor group"}><MapPin size={13} aria-hidden="true"/> {shopfloor.label}</span>;
  const history = (<>
        {!shopfloor.named && (
          <div className="banner warn wos-note" role="alert">
            <TriangleAlert size={14} /> This product has no shop-floor group, so the work order is listed under <b>Other</b>. Set the product's Group on the Product Master
            (e.g. “Transformer”, “HT Panel”, “LT Panel”) and it moves to its floor.
          </div>
        )}
        {summary.current ? (
          <div className="wos-now">
            <div className="wos-now__k">Do now</div>
            <div className="wos-now__t">{summary.current.label}</div>
            <div className="wos-now__o">{summary.current.owner}</div>
          </div>
        ) : <div className="wos-now wos-now--done"><div className="wos-now__t">Every step is done.</div></div>}
        <div className="wos-bar" aria-label={`${summary.done} of ${summary.total} steps done`}>
          <span style={{ width: `${summary.total ? Math.round((summary.done / summary.total) * 100) : 0}%` }} />
        </div>
        <ol className="wos-list">
          {steps.map((s) => {
            const Icon = ICON[s.state] || Circle;
            return (
              <li key={s.key} className={`wos-step wos-step--${s.state}${s.current ? " is-current" : ""}`}>
                <Icon size={17} className="wos-step__icon" aria-hidden="true" />
                <div className="wos-step__body">
                  <div className="wos-step__head">
                    <b>{s.label}</b>
                    <span className="wos-step__state">{s.current ? "Now" : STATE_TEXT[s.state] || s.state}</span>
                  </div>
                  <div className="wos-step__meta">
                    <span>{s.owner}</span>
                    {s.at && <span>{fmtDateTime(s.at)}</span>}
                    {s.by && <span>by {s.by}</span>}
                  </div>
                  {s.detail && <div className="wos-step__detail">{s.detail}</div>}
                  {s.action && s.state !== "done" && s.state !== "skipped" && (
                    <Link className={`btn btn-sm ${s.current ? "btn-signal" : "btn-ghost"} wos-step__go`} to={s.action.to} onClick={() => setOpen(false)}>{s.action.label}</Link>
                  )}
                </div>
              </li>
            );
          })}
        </ol>

  </>);
  if (inline) return <div className="wo-context">{floor}<details className="wo-history"><summary>Workflow history</summary>{history}</details></div>;
  return <>{floor}<button type="button" className="btn wos-btn" onClick={() => setOpen(true)} aria-haspopup="dialog"><ListChecks size={14}/> Steps completed <b>{summary.done}/{summary.total}</b></button><Drawer open={open} onClose={() => setOpen(false)} title={`Steps — ${data.workOrder.number}`} subtitle={[data.workOrder.salesOrderNumber,data.workOrder.packageRef,shopfloor.label].filter(Boolean).join(" · ")}>{history}</Drawer></>;
}
