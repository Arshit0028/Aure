import { get, post } from "../../api/client.js";

/**
 * Shared bits for the procure-to-pay screens (Purchase › New PO, GRN from
 * gate entry, vendor bill from receipts, supplier payments, supplier 360).
 * Every figure on these screens comes from the server; nothing is computed
 * here that the server does not recompute and enforce.
 */
export const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
export const idOf = (v) => String(v?._id ?? v ?? "");

/** Silent calls: the screen shows the error itself, next to what failed. */
export const P2P = {
  requisitionLines: (params) => get("/procurement/requisition-lines", params, { silent: true }),
  taxPreview: (body) => post("/procurement/purchase-orders/tax-preview", body, { silent: true }),
  createPo: (body) => post("/procurement/purchase-orders", body, { silent: true }),
  addDraftPoLines: (poId, body) => post(`/procurement/purchase-orders/${poId}/lines`, body, { silent: true }),
  /* Round 111: the order as it would be created — for Review & Confirm; saves nothing. */
  previewPo: (body) => post("/procurement/purchase-orders/preview", body, { silent: true }),
  assignItems: (supplierId, body) => post(`/procurement/suppliers/${supplierId}/items/bulk`, body, { silent: true }),
  cancelRemaining: (poId, body) => post(`/procurement/purchase-orders/${poId}/cancel-remaining`, body, { silent: true }),
  cancelRequests: (params) => get("/procurement/cancel-requests", params, { silent: true }),
  decideCancel: (id, body) => post(`/procurement/cancel-requests/${id}/decide`, body, { silent: true }),
  gateLookup: (number) => get("/procurement/gate-entries/lookup", { number }, { silent: true }),
  grnFromGate: (body) => post("/procurement/grns/from-gate-entry", body, { silent: true }),
  closeGateEntryShort: (id, reason) => post(`/procurement/gate-entries/${id}/close-short`, { reason }, { silent: true }),
  reopenGateEntry: (id, reason) => post(`/procurement/gate-entries/${id}/reopen`, { reason }, { silent: true }),
  billable: (poId) => get(`/procurement/purchase-orders/${poId}/billable`, undefined, { silent: true }),
  billFromReceipts: (body) => post("/procurement/vendor-bills/from-receipts", body, { silent: true }),
  poPaymentTermsList: (params) => get("/procurement/po-payment-terms", params, { silent: true }),
  poPaymentSchedule: (poId) => get(`/procurement/purchase-orders/${poId}/payment-terms`, undefined, { silent: true }),
  createBillFromPoTerm: (poId, body) => post(`/procurement/purchase-orders/${poId}/payment-term-bill`, body, { silent: true }),
  updateBillRateVariance: (id, body) => post(`/procurement/vendor-bills/${id}/rate-variance`, body, { silent: true }),
  matchBill: (id) => post(`/procurement/vendor-bills/${id}/match`, {}, { silent: true }),
  overrideMatch: (id, reason, accept) => post(`/procurement/vendor-bills/${id}/override-match`, { reason, accept }, { silent: true }),
  cancelBill: (id, reason) => post(`/procurement/vendor-bills/${id}/cancel`, { reason }, { silent: true }),
  supplier360: (id) => get(`/procurement/suppliers/${id}/360`, undefined, { silent: true }),
  mapItem: (supplierId, body) => post(`/procurement/suppliers/${supplierId}/items`, body, { silent: true }),
  unmapItem: (supplierId, itemId, reason) => post(`/procurement/suppliers/${supplierId}/items/${itemId}/remove`, { reason }, { silent: true }),
  /* Service POs: the Service PO terms from Setup, the SO / WO to link, and completing the work. */
  serviceTerms: () => get("/procurement/service-terms", undefined, { silent: true }),
  serviceTargets: (q) => get("/procurement/service-targets", { q: q || undefined }, { silent: true }),
  serviceCompletions: (poId) => get(`/procurement/service-orders/${poId}/completions`, undefined, { silent: true }),
  recordCompletion: (poId, body) => post(`/procurement/service-orders/${poId}/completions`, body, { silent: true }),
  reverseCompletion: (grnId, reason) => post(`/procurement/service-completions/${grnId}/reverse`, { reason }, { silent: true }),
};

export const MATCH_TONE = { MATCHED: "ok", OVERRIDDEN: "warn", EXCEPTION: "bad", NOT_CHECKED: "muted" };
export const MATCH_LABEL = { MATCHED: "Matched", OVERRIDDEN: "Accepted (override)", EXCEPTION: "Exception", NOT_CHECKED: "Not checked" };
