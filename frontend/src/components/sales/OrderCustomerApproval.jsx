import { useResource } from "../../api/hooks.js";
import { useRunner } from "../../pages/o2c/common.jsx";
import { DesignWorkPanel } from "../../pages/design/designWork.jsx";
import "../../styles/inquiry.css";

/**
 * On the sales order: the drawings / GTP Design sent through Sales for the customer's approval —
 * the rounds, the engineer, and the button to record what the customer said
 * (GET/POST /api/sales/order-flow/:id/design-work · /customer-decision). Shown once Design has the
 * order; nothing here changes the order's own lines or prices.
 */
export default function OrderCustomerApproval({ orderId, confirmed }) {
  const { data: w, reload } = useResource(confirmed ? `/sales/order-flow/${orderId}/design-work` : null, null, { skip: !confirmed, live: ["SalesOrder"], quiet: true });
  const { busy, run } = useRunner(reload);
  if (!w || (!w.engineer && !(w.rounds || []).length && !w.approval?.required)) return null;
  return (
    <DesignWorkPanel title="Drawings for the customer's approval" kind="order" id={orderId} work={w} approval={w.approval} busy={busy} run={run}
      can={{ decide: w.can?.decide }} urls={{ decide: `/sales/order-flow/${orderId}/customer-decision` }} />
  );
}
