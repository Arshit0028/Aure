import { useResource } from "../../api/hooks.js";
import { useRunner } from "../../pages/o2c/common.jsx";
import { DesignWorkPanel } from "../../pages/design/designWork.jsx";
import { fmtDate } from "../primitives.jsx";
import "../../styles/inquiry.css";
import "../../styles/exchange.css";

/**
 * On the sales order, Sales' read-only view of the way to Production, and the customer's approval:
 *
 *   Sales confirms → the order is handed to Design → Design reviews, costs, freezes the drawings and
 *   BOM → Design hands it to Production → Production plans it.
 *
 * Sales never sends work to Production or the store itself (round 64): every step after the
 * confirmation is Design's or Production's, and is shown here as it happens
 * (GET /api/sales/order-flow/:id/design-work → stages). The drawings / GTP Design sends for the
 * customer's approval come back here for Sales to record the decision (accepted, not accepted,
 * on hold). Nothing here changes the order's lines or prices.
 */
export default function OrderCustomerApproval({ orderId, confirmed }) {
  const { data: w, reload } = useResource(confirmed ? `/sales/order-flow/${orderId}/design-work` : null, null, { skip: !confirmed, live: ["SalesOrder", "OrderLifecycle"], quiet: true });
  const { busy, run } = useRunner(reload);
  const stages = w?.stages || [];
  const next = stages.find((s) => !s.done);
  const showApproval = w && (w.engineer || (w.rounds || []).length || w.approval?.required);
  return (
    <>
      <section className="card" aria-labelledby={`dp-${orderId}`}>
        <div className="card__head">
          <h2 id={`dp-${orderId}`}>Design &amp; production</h2>
          {next ? <span className="s-chip s-chip--info s-chip--sm">{confirmed ? `Next: ${next.label.toLowerCase()}` : "Not confirmed"}</span> : stages.length ? <span className="s-chip s-chip--good s-chip--sm">Planned</span> : null}
        </div>
        <div className="card__body">
          {!confirmed ? (
            <p className="s-muted" style={{ margin: 0 }}>Confirming the order hands it to Design with the documents on file. Design reviews it, settles the drawings, BOM and cost, and releases it to Production.</p>
          ) : !w ? <p className="s-muted" style={{ margin: 0 }}>Loading…</p> : (
            <ol className="ds-stages">
              {stages.map((s) => (
                <li key={s.key} className={s.done ? "is-done" : s.attention ? "is-attention" : ""}>
                  <span className="ds-dot" aria-hidden="true" />
                  <span>{s.label}{!s.done && s.attention ? <span className="s-muted"> — needs attention</span> : null}<span className="sr-only">{s.done ? " (done)" : " (pending)"}</span></span>
                  <span className="ds-when">{s.at ? `${fmtDate(s.at)}${s.byName ? ` · ${s.byName}` : ""}` : s.done ? "done" : ""}</span>
                </li>
              ))}
            </ol>
          )}
          <p className="s-muted" style={{ margin: "8px 0 0", fontSize: 12.5 }}>
            Sales does not send work to Production or the store — Design releases the order once the drawings and BOM are frozen. Documents go to Design through the Document exchange below{w?.engineer ? <> · engineer: <b>{w.engineer.name}</b></> : null}.
          </p>
        </div>
      </section>
      {showApproval ? (
        <DesignWorkPanel title="Drawings for the customer's approval" kind="order" id={orderId} work={w} approval={w.approval} busy={busy} run={run}
          can={{ decide: w.can?.decide }} urls={{ decide: `/sales/order-flow/${orderId}/customer-decision` }} />
      ) : null}
    </>
  );
}
