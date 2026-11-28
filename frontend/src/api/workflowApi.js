import { api, get, post, patch } from "./client.js";

/**
 * The order → production → store → purchase chain, as the client sees it.
 *
 * Thin on purpose. Every rule that matters — approved BOM, approved drawing,
 * approved requisition before a purchase order — lives on the server, and this
 * file deliberately does not restate any of them. A client-side copy of a
 * business rule is a copy that drifts, and the version that drifts is always
 * the one the user is looking at.
 *
 * What it does own is the PDF download, because turning a blob into a file the
 * browser saves is genuinely client work and has one correct implementation.
 */

/* ------------------------------- The queue ------------------------------- */

export const listOrders = (params) => get("/workflow/orders", params);

/** Production acknowledges a confirmed order. Separate from opening work on it. */
export const acceptOrder = (orderId, body) =>
  post(`/workflow/orders/${orderId}/accept`, body, {
    notify: "Order accepted",
  });

/* ------------------------------- Production ------------------------------ */

export const listWorkOrders = (params) => get("/workflow/work-orders", params);
export const getWorkOrder = (id) => get(`/workflow/work-orders/${id}`);

/*
 * Silent on purpose. The screen navigates away on success and words its own
 * message on failure; leaving the global handler on as well produced two
 * identical toasts for one click, which is how the stack of four in the
 * bug report happened.
 */
export const openWorkOrder = (orderId, body) =>
  post(`/workflow/orders/${orderId}/work-orders`, body, { silent: true });

export const engineeringOptions = (workOrderId) =>
  get(`/workflow/work-orders/${workOrderId}/engineering-options`);

export const attachEngineering = (workOrderId, body) =>
  patch(`/workflow/work-orders/${workOrderId}/engineering`, body);

/* Round 101: the BOM and the drawing together, in one step — both or neither. */
export const attachPackage = (workOrderId, body) =>
  post(`/workflow/work-orders/${workOrderId}/engineering/package`, body, {
    notify: "Package attached — the BOM and the drawing are on the work order",
  });

export const moveToProduction = (workOrderId, body) =>
  post(`/workflow/work-orders/${workOrderId}/move-to-production`, body, {
    notify: "Moved to production — the store can now check material",
  });

/* --------------------------------- Store --------------------------------- */

export const materialCheck = (workOrderId, params) =>
  get(`/workflow/work-orders/${workOrderId}/material-check`, params);

export const refreshMaterialCheck = (workOrderId) =>
  post(
    `/workflow/work-orders/${workOrderId}/material-check`,
    {},
    { notify: "Availability refreshed" },
  );

/* Silent: the caller words the toast from what came back — "sent to purchase" and "saved as a
   draft" are different outcomes, and the second one still needs someone to act. */
export const raiseRequisition = (workOrderId, body) =>
  post(`/workflow/work-orders/${workOrderId}/requisition`, body, { silent: true });

/**
 * Issues or returns material against a work order's BOM.
 *
 * Silent because the caller words the toast — "issued" and "returned" are
 * different events to a storekeeper and a generic "Saved" tells them nothing
 * about which way the stock went.
 */
export const issueMaterial = (workOrderId, body, idempotencyKey) =>
  post(`/workflow/work-orders/${workOrderId}/issue-material`, body, {
    silent: true,
    /* Same key for the same dialog: a retried or double-sent post is answered once. */
    ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
  });

export const listMaterialIssues = (workOrderId) =>
  get(`/workflow/work-orders/${workOrderId}/material-issues`);

/* ------------------------------ Requisition ------------------------------ */

export const listRequisitions = (params) =>
  get("/workflow/requisitions", params);

export const createRequisition = (body) =>
  post("/workflow/requisitions", body, { notify: "Requisition raised" });

export const updateRequisition = (id, body) =>
  patch(`/workflow/requisitions/${id}`, body);

export const cancelRequisition = (id, body) =>
  post(`/workflow/requisitions/${id}/cancel`, body, {
    notify: "Requisition cancelled",
  });
export const getRequisition = (id) => get(`/workflow/requisitions/${id}`);

export const submitRequisition = (id) =>
  post(
    `/workflow/requisitions/${id}/submit`,
    {},
    { notify: "Sent to purchase for approval" },
  );

export const decideRequisition = (id, body) =>
  post(`/workflow/requisitions/${id}/decision`, body, { silent: true });

/** Several drafts to the purchase desk in one go; each result says whether it went. */
export const sendRequisitions = (ids, body = {}) =>
  post("/workflow/requisitions/send", { ...body, ids }, { silent: true });

/** Requisitions at each step, and the two that wait on nobody (not sent · sent but unassigned). */
export const requisitionCounts = () =>
  get("/workflow/requisitions/counts", undefined, { silent: true });

export const requisitionSuppliers = (id) =>
  get(`/workflow/requisitions/${id}/suppliers`);

/* ---------------------------------- RFQ ---------------------------------- */

export const createRfq = (requisitionId, body) =>
  post(`/workflow/requisitions/${requisitionId}/rfq`, body, {
    notify: "Enquiry raised",
  });

export const listRfqs = (params) => get("/workflow/rfqs", params);
export const getRfq = (id) => get(`/workflow/rfqs/${id}`);
export const updateRfq = (id, body) => patch(`/workflow/rfqs/${id}`, body);
export const cancelRfq = (id, body) =>
  post(`/workflow/rfqs/${id}/cancel`, body, { notify: "Enquiry dropped" });
export const getComparison = (rfqId) =>
  get(`/workflow/rfqs/${rfqId}/comparison`);

export const recordQuotation = (rfqId, body) =>
  post(`/workflow/rfqs/${rfqId}/quotations`, body, {
    notify: "Quotation recorded",
  });

export const qualifyQuotation = (quotationId, body) =>
  post(`/workflow/quotations/${quotationId}/qualify`, body, { silent: true });

export const selectQuotation = (quotationId, body) =>
  post(`/workflow/quotations/${quotationId}/select`, body, {
    notify: "Supplier selected",
  });

/* ----------------------------- Purchase order ---------------------------- */

/** Award enquiry lines to their winning quotations — one PO per supplier (round 68). */
export const awardRfqLines = (rfqId, body) =>
  post(`/workflow/rfqs/${rfqId}/award`, body, { notify: "Purchase orders raised" });

/* Round 111: the order as it would be raised — for Review & Confirm; saves nothing. */
export const previewPurchaseOrder = (requisitionId, body) =>
  post(`/workflow/requisitions/${requisitionId}/purchase-order/preview`, body, { silent: true });
export const previewAward = (rfqId, body) =>
  post(`/workflow/rfqs/${rfqId}/award/preview`, body, { silent: true });
export const createPurchaseOrder = (requisitionId, body) =>
  post(`/workflow/requisitions/${requisitionId}/purchase-order`, body, {
    notify: "Purchase order raised",
  });

export const getPurchaseOrder = (id) => get(`/workflow/purchase-orders/${id}`);

export const submitPurchaseOrder = (id) =>
  post(
    `/workflow/purchase-orders/${id}/submit`,
    {},
    { notify: "Sent to admin for approval" },
  );

export const decidePurchaseOrder = (id, body) =>
  post(`/workflow/purchase-orders/${id}/decision`, body, { silent: true });

/**
 * Downloads the printed purchase order.
 *
 * The response is a blob, not the usual JSON envelope, so it bypasses `request()`
 * and goes through the axios instance directly — which still carries the auth
 * header and the refresh-on-401 interceptor.
 *
 * The object URL is revoked on the next tick rather than immediately: Safari
 * cancels the download if the URL dies before it has finished reading it, and
 * the resulting failure is silent.
 */
export async function downloadPurchaseOrderPdf(
  id,
  { filename, inline = false } = {},
) {
  const res = await api.get(`/workflow/purchase-orders/${id}/pdf`, {
    responseType: "blob",
    params: inline ? { inline: "true" } : undefined,
  });

  const disposition = res.headers?.["content-disposition"] || "";
  const suggested = /filename="?([^";]+)"?/.exec(disposition)?.[1];
  const name = filename || suggested || `purchase-order-${id}.pdf`;

  const url = URL.createObjectURL(
    new Blob([res.data], { type: "application/pdf" }),
  );

  if (inline) {
    window.open(url, "_blank", "noopener");
  } else {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return name;
}

export default {
  listOrders,
  listWorkOrders,
  getWorkOrder,
  openWorkOrder,
  engineeringOptions,
  attachEngineering,
  attachPackage,
  moveToProduction,
  materialCheck,
  refreshMaterialCheck,
  raiseRequisition,
  issueMaterial,
  listMaterialIssues,
  listRequisitions,
  getRequisition,
  createRequisition,
  updateRequisition,
  cancelRequisition,
  submitRequisition,
  sendRequisitions,
  requisitionCounts,
  decideRequisition,
  requisitionSuppliers,
  createRfq,
  listRfqs,
  getRfq,
  updateRfq,
  cancelRfq,
  getComparison,
  recordQuotation,
  qualifyQuotation,
  selectQuotation,
  createPurchaseOrder,
  getPurchaseOrder,
  submitPurchaseOrder,
  decidePurchaseOrder,
  downloadPurchaseOrderPdf,
};
