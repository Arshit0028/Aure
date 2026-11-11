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
/**
 * The desk a requisition opened at the read-only address should go to, for someone who can act on it
 * (null: stay read-only). Links from the bell, the work order, the board and the order tracker use
 * /workflow/requisitions/:id; without this the store found no "Send for approval" there and the
 * purchase desk no "Accept", so PRs stayed in draft.
 *   - store (inventory.create / update): its desk while the PR is a draft or returned, or always if it
 *     has no purchase rights;
 *   - purchase (approve / update / create): the purchase desk — accept, return, reject, RFQ, PO.
 */
export function actionDeskFor(mr, can) {
  if (!mr) return null;
  const store = can("inventory.create", "inventory.update", "admin.update");
  const purchase = can("purchase.approve", "purchase.update", "purchase.create", "admin.update");
  const draft = ["DRAFT", "REJECTED"].includes(mr.status);
  if (store && (draft || !purchase)) return "/inventory/purchase-requisitions";
  if (purchase) return "/purchase/requests";
  return null;
}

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

/* A requisition's status in plain words (round 65): it goes to the purchase desk for review, not
   through an approval chain, so "pending approval" read as if someone else had to sign it. */
export const PR_STATUS = { DRAFT: "Draft", PENDING_APPROVAL: "With purchase for review", APPROVED: "Accepted by purchase", REJECTED: "Rejected", CANCELLED: "Cancelled", CLOSED: "Closed", COMPLETED: "Completed", PARTIAL: "Partly ordered", RELEASED: "Released" };
export const PR_TONE = { DRAFT: "neutral", PENDING_APPROVAL: "signal", APPROVED: "ok", REJECTED: "alert", CANCELLED: "neutral", CLOSED: "neutral", COMPLETED: "ok" };
