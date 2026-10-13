import { useLocation } from "react-router-dom";

/**
 * Which desk a purchase-requisition / RFQ screen is open in, from its URL.
 *
 *   Store     /inventory/purchase-requisitions   raises, edits, submits and
 *                                                cancels PRs (for a work order
 *                                                or by hand) — nobody else does
 *   Purchase  /purchase/requests, /purchase/rfqs approves PRs, sends RFQs,
 *                                                records supplier quotations,
 *                                                compares them, raises the PO
 *   Plant flow /workflow/requisitions, /rfqs     read-only: the chain at a glance
 *
 * The server enforces the same split (PR writes need inventory.create/update;
 * RFQ, quotation and PO need purchase.*), so a hidden button is not the gate —
 * it only keeps each desk's screen to its own work.
 */
export function useProcurementDesk() {
  const { pathname } = useLocation();
  if (pathname.startsWith("/inventory")) {
    return { desk: "store", prBase: "/inventory/purchase-requisitions", rfqBase: "/workflow/rfqs", readOnly: false };
  }
  if (pathname.startsWith("/purchase")) {
    return { desk: "purchase", prBase: "/purchase/requests", rfqBase: "/purchase/rfqs", readOnly: false };
  }
  return { desk: "view", prBase: "/workflow/requisitions", rfqBase: "/workflow/rfqs", readOnly: true };
}
