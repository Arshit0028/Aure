import { Link } from "react-router-dom";
import { useResource } from "../../api/hooks.js";
import { PhaseBar, StageStatus } from "./common.jsx";

/** The order's place in the order-to-cash flow, on the sales order screen. */
export default function OrderWorkflowCard({ soId }) {
  const { data: t } = useResource(`/o2c/orders/${soId}`, null, { live: ["SalesOrder", "WorkOrder", "Shipment", "SalesInvoice"] });
  if (!t) return null;
  return (
    <section className="card">
      <div className="card__head"><h2>Order workflow</h2></div>
      <div className="card__body">
        <p style={{ margin: "0 0 6px" }}><span className="o2c-code">{t.current.code}</span> <b>{t.current.name}</b></p>
        <p style={{ margin: "0 0 8px" }}><StageStatus status={t.current.status} /> <span className="o2c-muted o2c-small">waiting on {t.current.department}</span></p>
        {t.current.summary && <p className="o2c-muted o2c-small" style={{ margin: "0 0 8px" }}>{t.current.summary}</p>}
        <PhaseBar phases={t.phases} />
        {t.attention.length > 0 && <p className="o2c-note">{t.attention.length} step(s) need attention.</p>}
        {!t.enforced && <p className="o2c-muted o2c-small">Confirmed before the workflow went live — tracked, not gated.</p>}
        <Link className="btn btn--sm" style={{ marginTop: 10 }} to={`/o2c/orders/${soId}`}>Open the order workflow</Link>
      </div>
    </section>
  );
}
