import { api } from "./client.js";

/**
 * Sales v2 API surface.
 *
 * Thin by design — it names endpoints and nothing else, so a change to the response envelope
 * or the auth header is made once here rather than in forty call sites.
 *
 * It does one thing beyond naming endpoints: it normalises failures. A screen that catches an
 * error and shows `error.message` should get the sentence the server wrote, not "Request
 * failed with status code 409". Getting that wrong cost a long debugging session on a 409
 * whose body said exactly what was wrong the whole time.
 */

const qs = (params = {}) => {
  const search = new URLSearchParams(
    Object.entries(params).filter(
      ([, v]) => v !== undefined && v !== null && v !== "",
    ),
  ).toString();
  return search ? `?${search}` : "";
};

/* ------------------------------------------------------------------ *
 * Failures
 * ------------------------------------------------------------------ */

/**
 * A rejected sales API call, with the server's own sentence as `.message`.
 *
 * The sales API answers `{ success: false, error: { message, code, details } }` on failure,
 * and that message is written for a human — "QT/2026/00022 Rev-0 has been superseded" tells
 * someone what to do next. Whether it survives to the catch block depends on the HTTP client:
 * axios buries the body under `.response.data` and puts its own text on `.message`, fetch
 * wrappers vary, and both leave a screen showing a status code instead of an explanation.
 *
 * `status` is kept because a few screens legitimately branch on it — 409 means reload and
 * show the reason, 403 means the action should not have been offered at all.
 */
export class ApiError extends Error {
  constructor(message, { status, code, details, cause, requestId } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.cause = cause;
    this.requestId = requestId;
  }
}

const HTTP_FALLBACK = {
  400: "That request was not valid.",
  401: "Your session has expired. Sign in again.",
  403: "You do not have permission to do that.",
  404: "That record no longer exists.",
  409: "Someone or something changed this record. Reload and try again.",
  422: "Some of those values were rejected.",
  500: "Something went wrong at our end.",
};

/** Digs the server's error envelope out of whatever shape the client hands back. */
const envelopeOf = (error) =>
  error?.response?.data?.error ||
  error?.response?.data ||
  error?.data?.error ||
  error?.data ||
  error?.body?.error ||
  error?.error ||
  null;

const statusOf = (error) =>
  error?.status ?? error?.response?.status ?? error?.statusCode ?? undefined;

/**
 * Turns any thrown value into an ApiError carrying the most useful sentence available.
 *
 * The order matters: the server's message first, then a per-status fallback, and only then
 * the client's own text — which is almost always the least informative of the three.
 */
export function toApiError(error) {
  if (error instanceof ApiError) return error;

  const envelope = envelopeOf(error);
  const status = statusOf(error);

  const serverMessage =
    (typeof envelope?.message === "string" && envelope.message) ||
    (typeof envelope === "string" && envelope) ||
    null;

  const clientMessage =
    typeof error?.message === "string" ? error.message : null;
  const looksGeneric =
    clientMessage &&
    /^(request failed|network error|failed to fetch|timeout)/i.test(
      clientMessage,
    );

  const message =
    serverMessage ||
    (looksGeneric ? null : clientMessage) ||
    HTTP_FALLBACK[status] ||
    clientMessage ||
    "That did not work.";

  return new ApiError(message, {
    status,
    code: envelope?.code,
    details: envelope?.details,
    requestId: envelope?.requestId || error?.requestId || error?.response?.headers?.["x-request-id"],
    cause: error,
  });
}

/** For components holding an error from somewhere that did not normalise it. */
export const describeError = (error) => toApiError(error).message;

/* ------------------------------------------------------------------ *
 * Response normalisation
 * ------------------------------------------------------------------ */

/**
 * The sales API answers `{ success, data, meta }`, but HTTP clients disagree about how much
 * of that they hand back: axios returns the whole response with the body under `.data`, some
 * wrappers unwrap one level, others unwrap all of it. Screens should not have to know which,
 * so every call is funnelled through here and always resolves to `{ data, meta }`.
 */
const looksLikeEnvelope = (value) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  "data" in value &&
  ("success" in value ||
    "meta" in value ||
    "error" in value ||
    "status" in value ||
    "headers" in value);

export function unwrap(response) {
  let current = response;
  let meta;

  // Descend at most a few levels — enough for axios-around-envelope, and bounded so a
  // document that happens to have its own `data` field cannot send this into a loop.
  for (let depth = 0; depth < 4 && looksLikeEnvelope(current); depth += 1) {
    if (current.meta !== undefined && meta === undefined) meta = current.meta;
    current = current.data;
  }

  return { data: current, meta };
}

/**
 * Some clients resolve rather than reject on a non-2xx status. A body that says
 * `success: false` is a failure whatever the promise did, so it is caught here too —
 * otherwise a screen renders `undefined` where a document should be and reports nothing.
 */
function assertOk(response) {
  const body =
    response?.data && "success" in response.data ? response.data : response;
  if (body && typeof body === "object" && body.success === false) {
    throw toApiError({ status: statusOf(response), response: { data: body } });
  }
  return response;
}

/** Wraps a call so its result is always `{ data, meta }` and its failure is always ApiError. */
const call = (promise) =>
  promise
    .then(assertOk)
    .then(unwrap)
    .catch((error) => {
      throw toApiError(error);
    });

/* ------------------------------------------------------------------ *
 * Reference lists
 * ------------------------------------------------------------------ */

/**
 * Pinned to this repo's actual paths. The first entry is used; the rest are fallbacks kept
 * only so the module still finds these lists if the routes move.
 */
export const REFERENCE_LISTS = {
  customers: ["/masters/customers", "/customers", "/sales/customers"],
  /*
   * Sales picks from the Product Master, never the item master.
   *
   * `items` used to resolve to /masters/items — the whole collection, copper
   * strip and transformers together — so the line-item picker on a quotation
   * offered raw materials. The server refuses them, but only after the
   * salesperson has filled in quantities and rates, which is the worst place to
   * find out.
   *
   * /masters/products returns products only, saleable only, active only. There
   * is no fallback to the item master on purpose: if that endpoint is missing
   * the picker should come back empty rather than quietly widening to
   * everything, because an empty picker is a bug somebody reports and a wide
   * one is a raw material on a customer document.
   */
  products: ["/masters/products"],
  users: ["/masters/users", "/users", "/admin/users"],
};

const resolved = {};

async function tryPath(url) {
  /* A probe: a 404 here only means "try the next one", so it must not raise an error toast. */
  const res = await api.get(url, { silent: true });
  const { data } = unwrap(res);
  // A 200 that is not a list means the path exists but is not the collection we want.
  if (!Array.isArray(data)) throw new Error("not a list");
  return data;
}

/**
 * Fetches a reference list — customers, items, users — from the wider application.
 *
 * Tries the candidates in order, keeps the first that answers, and remembers it for the rest
 * of the session. Returns an array always: a picker can never be handed an object to iterate.
 */
export async function fetchReference(kind, query = "") {
  const candidates = resolved[kind]
    ? [resolved[kind]]
    : REFERENCE_LISTS[kind] || [];

  for (const base of candidates) {
    try {
      const rows = await tryPath(`${base}${query}`);
      if (!resolved[kind]) {
        resolved[kind] = base;
        console.info(
          `[sales] ${kind} resolved to ${base} — pin it in REFERENCE_LISTS to skip the probe.`,
        );
      }
      return rows;
    } catch {
      // Try the next candidate. A 404 here is expected, not an error worth surfacing.
    }
  }

  console.warn(
    `[sales] Could not find a ${kind} endpoint. Tried: ${(REFERENCE_LISTS[kind] || []).join(", ")}.\n` +
      `        Add the correct path to REFERENCE_LISTS.${kind} in api/salesApi.js.`,
  );
  return [];
}

/** Kept for callers that already know the exact path. */
export const fetchList = (url) =>
  api
    .get(url)
    .then((res) => {
      const { data } = unwrap(res);
      return Array.isArray(data) ? data : [];
    })
    .catch(() => []);

/* ------------------------------------------------------------------ *
 * Request bodies
 * ------------------------------------------------------------------ */

/**
 * Removes empty strings from fields the API expects to be an ObjectId or a date.
 *
 * An untouched `<select>` or date input submits `""`, and Mongoose refuses to cast that —
 * `Cast to ObjectId failed for value ""`. Sending nothing is what the form actually means:
 * "no lead attached", not "a lead whose id is the empty string".
 *
 * Plain text fields keep their empty string on purpose, so clearing a note while editing
 * genuinely clears it rather than silently leaving the old value in place.
 */
const OMIT_WHEN_EMPTY = new Set([
  // references
  "lead",
  "customer",
  "owner",
  "item",
  "uom",
  "warehouse",
  "termsTemplate",
  "bankAccount",
  "quotation",
  "rootQuotation",
  "proformaInvoice",
  "salesOrder",
  "customerResponse",
  "department",
  "plant",
  "contact",
  "assignedTo",
  "approver",
  "role",
  "emailLog",
  "revisionOf",
  "supersededBy",
  "invoice",
  "workOrder",
  "reservation",
  // dates
  "date",
  "validUntil",
  "deliveryDate",
  "customerPoDate",
  "poDate",
  "paidAt",
  "nextFollowUpAt",
  "scheduledAt",
  "completedAt",
  "requiredBy",
  "expectedDeliveryDate",
]);

export function stripEmptyRefs(value) {
  if (Array.isArray(value)) return value.map(stripEmptyRefs);
  if (!value || typeof value !== "object" || value instanceof Date)
    return value;

  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (OMIT_WHEN_EMPTY.has(key) && (v === "" || v === null)) continue;
    out[key] = stripEmptyRefs(v);
  }
  return out;
}

const GET = (url) => call(api.get(url));
const POST = (url, body) =>
  call(api.post(url, body === undefined ? body : stripEmptyRefs(body)));
/* A post that must not run twice: the same key on a repeated click returns the first answer. */
const POST_ONCE = (url, body, key) =>
  call(api.post(url, body === undefined ? body : stripEmptyRefs(body), key ? { headers: { "Idempotency-Key": key } } : undefined));
const PATCH = (url, body) =>
  call(api.patch(url, body === undefined ? body : stripEmptyRefs(body)));
const PUT = (url, body) =>
  call(api.put(url, body === undefined ? body : stripEmptyRefs(body)));
// Sent as a query string rather than a body: plenty of HTTP clients drop a DELETE body.
const DEL = (url, params) => call(api.delete(`${url}${qs(params || {})}`));

/* ------------------------------------------------------------------ *
 * Endpoints
 * ------------------------------------------------------------------ */

export const leadsApi = {
  list: (params) => GET(`/sales/leads${qs(params)}`),
  /* Administrators and management only (the server refuses everyone else). */
  owners: () => GET("/sales/leads/owners"),
  get: (id) => GET(`/sales/leads/${id}`),
  create: (body) => POST("/sales/leads", body),
  update: (id, body) => PATCH(`/sales/leads/${id}`, body),
  remove: (id, reason) => DEL(`/sales/leads/${id}`, { reason }),
  lead360: (id) => GET(`/sales/leads/${id}/360`),
  timeline: (id, params) => GET(`/sales/leads/${id}/timeline${qs(params)}`),
  assign: (id, body) => POST(`/sales/leads/${id}/assign`, body),
  convert: (id, body) => POST(`/sales/leads/${id}/convert`, body),
  lose: (id, body) => POST(`/sales/leads/${id}/lose`, body),
  followUps: (id) => GET(`/sales/leads/${id}/followups`),
  addFollowUp: (id, body) => POST(`/sales/leads/${id}/followups`, body),
  exportUrl: (params) => `/api/sales/leads/export${qs(params)}`,
};

export const followUpsApi = {
  list: (params) => GET(`/sales/followups${qs(params)}`),
  get: (id) => GET(`/sales/followups/${id}`),
  update: (id, body) => PATCH(`/sales/followups/${id}`, body),
  complete: (id, body) => POST(`/sales/followups/${id}/complete`, body),
  reschedule: (id, body) => POST(`/sales/followups/${id}/reschedule`, body),
  cancel: (id, reason) => POST(`/sales/followups/${id}/cancel`, { reason }),
  calendar: (params) => GET(`/sales/followups/calendar${qs(params)}`),
  summary: () => GET("/sales/followups/summary"),
  remove: (id) => DEL(`/sales/followups/${id}`),
};

export const quotationsApi = {
  list: (params) => GET(`/sales/quotations${qs(params)}`),
  get: (id) => GET(`/sales/quotations/${id}`),
  create: (body, key) => POST_ONCE("/sales/quotations", body, key),
  update: (id, body) => PATCH(`/sales/quotations/${id}`, body),
  remove: (id, reason) => DEL(`/sales/quotations/${id}`, { reason }),

  duplicate: (id, body) => POST(`/sales/quotations/${id}/duplicate`, body),
  revise: (id, body) => POST(`/sales/quotations/${id}/revise`, body),
  revisions: (id) => GET(`/sales/quotations/${id}/revisions`),

  annexures: (id) => GET(`/sales/quotations/${id}/annexures`),
  orderAnnexures: (id, order) =>
    POST(`/sales/quotations/${id}/annexures/order`, { order }),
  previewUrl: (id) => `/api/sales/quotations/${id}/preview`,

  pdfUrl: (id) => `/api/sales/quotations/${id}/pdf`,
  downloadUrl: (id) => `/api/sales/quotations/${id}/pdf?download=true`,
  /* Round 100: the pages the PDF can carry ({ format, pages: [{ key, title, required }] }); the
     download itself is fetched with the token (components/sales/PdfPagesDialog.jsx). */
  pdfPages: (id) => GET(`/sales/quotations/${id}/pdf/pages`),
  /* The costing workbook (LEH HOTEL layout) read into panel sheets — nothing is saved. */
  importPanelWorkbook: (file) => { const form = new FormData(); form.append("file", file); return call(api.post("/sales/quotations/panel-sheet/import", form)); },
  generatePdf: (id, force) => POST(`/sales/quotations/${id}/pdf`, { force }),

  send: (id, body) => POST(`/sales/quotations/${id}/send`, body),
  emails: (id) => GET(`/sales/quotations/${id}/emails`),

  respond: (id, body) => POST(`/sales/quotations/${id}/response`, body),
  toProforma: (id, body) => POST(`/sales/quotations/${id}/proforma`, body),
  punchOrder: (id, body) => POST(`/sales/quotations/${id}/punch-order`, body),
  /* Part orders: { lines: [{ quotationLine, quantity }], charges, shippingAddress, acceptance, requestKey, … } */
  placeOrder: (id, body) => POST_ONCE(`/sales/quotations/${id}/punch-order`, body, body?.requestKey),
  closeBalance: (id, reason) => POST(`/sales/quotations/${id}/close-balance`, { reason }),
  reopenBalance: (id) => POST(`/sales/quotations/${id}/reopen-balance`, {}),

  cancel: (id, reason) => POST(`/sales/quotations/${id}/cancel`, { reason }),
  exportUrl: (params) => `/api/sales/quotations/export${qs(params)}`,
};

export const proformaApi = {
  list: (params) => GET(`/sales/proforma${qs(params)}`),
  get: (id) => GET(`/sales/proforma/${id}`),
  create: (body) => POST("/sales/proforma", body),
  update: (id, body) => PATCH(`/sales/proforma/${id}`, body),
  pdfUrl: (id) => `/api/sales/proforma/${id}/pdf`,
  send: (id, body) => POST(`/sales/proforma/${id}/send`, body),
  payment: (id, body) => POST(`/sales/proforma/${id}/payment`, body),
  punchOrder: (id, body) => POST(`/sales/proforma/${id}/punch-order`, body),
  setDeliveryAddress: (id, address) => PUT(`/sales/proforma/${id}/delivery-address`, { address }),
  cancel: (id, reason) => POST(`/sales/proforma/${id}/cancel`, { reason }),
};

export const ordersApi = {
  list: (params) => GET(`/sales/orders${qs(params)}`),
  get: (id) => GET(`/sales/orders/${id}`),
  create: (body) => POST("/sales/orders", body),
  update: (id, body) => PATCH(`/sales/orders/${id}`, body),
  amendAddress: (id, body) => POST(`/sales/orders/${id}/address-amendment`, body),
  confirm: (id, body) => POST(`/sales/orders/${id}/confirm`, body),
  confirmationCheck: (id) => GET(`/sales/orders/${id}/confirmation-check`),
  submitForApproval: (id) => POST(`/sales/orders/${id}/submit`, {}),
  policy: () => GET("/sales/config/order-policy"),
  savePolicy: (body) => PUT("/sales/config/order-policy", body),
  cancel: (id, reason) => POST(`/sales/orders/${id}/cancel`, { reason }),
  remove: (id) => DEL(`/sales/orders/${id}`),

  handoffs: (id) => GET(`/sales/orders/${id}/handoffs`),
  punchToProduction: (id, body) =>
    POST(`/sales/orders/${id}/punch-production`, body),
  sendToStore: (id, body) => POST(`/sales/orders/${id}/send-to-store`, body),

  linkInvoice: (id, invoiceId) =>
    POST(`/sales/orders/${id}/link-invoice`, { invoiceId }),
  linkShipment: (id, shipmentId) =>
    POST(`/sales/orders/${id}/link-shipment`, { shipmentId }),
  exportUrl: (params) => `/api/sales/orders/export${qs(params)}`,
};

export const jobsApi = {
  list: (params) => GET(`/sales/jobs${qs(params)}`),
  get: (id) => GET(`/sales/jobs/${id}`),
  createFromOrder: (orderId) => POST(`/sales/orders/${orderId}/create-job`, {}),
  engineering: (id, body) => PATCH(`/sales/jobs/${id}/engineering`, body),
  planMaterials: (id) => POST(`/sales/jobs/${id}/material-plan`, {}),
  issueMaterial: (id, body) => POST(`/sales/jobs/${id}/material-issue`, body),
  createPR: (id, body) => POST(`/sales/jobs/${id}/create-pr`, body),
  syncMaterial: (id) => POST(`/sales/jobs/${id}/sync-material`, {}),
  releaseProduction: (id) => POST(`/sales/jobs/${id}/release-production`, {}),
  syncProduction: (id) => POST(`/sales/jobs/${id}/sync-production`, {}),
};

export const handoffsApi = {
  list: (params) => GET(`/sales/handoffs${qs(params)}`),
  get: (id) => GET(`/sales/handoffs/${id}`),
  acknowledge: (id, notes) =>
    POST(`/sales/handoffs/${id}/acknowledge`, { notes }),
  progress: (id, body) => POST(`/sales/handoffs/${id}/progress`, body),
};

export const attachmentsApi = {
  list: (entityType, entityId) =>
    GET(`/sales/attachments/${entityType}/${entityId}`),
  add: (entityType, entityId, body) =>
    POST(`/sales/attachments/${entityType}/${entityId}`, body),
  update: (entityType, entityId, attachmentId, body) =>
    PATCH(`/sales/attachments/${entityType}/${entityId}/${attachmentId}`, body),
  remove: (entityType, entityId, attachmentId) =>
    DEL(`/sales/attachments/${entityType}/${entityId}/${attachmentId}`),
  downloadUrl: (fileId) => `/api/sales/attachments/download/${fileId}`,
};

export const salesApi = {
  dashboard: (params) => GET(`/sales/dashboard${qs(params)}`),
  search: (q) => GET(`/sales/search${qs({ q })}`),
  notifications: (params) => GET(`/sales/notifications${qs(params)}`),
  markRead: (ids) => POST("/sales/notifications/read", { ids }),
  audit: (entityType, entityId) =>
    GET(`/sales/audit/${entityType}/${entityId}`),
  winLoss: (params) => GET(`/sales/reports/win-loss${qs(params)}`),
  revisionReport: () => GET("/sales/reports/revisions"),
  companyProfile: () => GET("/sales/config/company-profile"),
  saveCompanyProfile: (body) => PUT("/sales/config/company-profile", body),
  termsTemplates: () => GET("/sales/config/terms-templates"),
  permissions: () => GET("/sales/config/permissions"),
};

/* Quotation terms templates: draft → submit → approve (another person) → revise / retire. */
export const termsApi = {
  list: (params) => GET(`/sales/config/terms-templates${qs(params)}`),
  get: (id) => GET(`/sales/config/terms-templates/${id}`),
  standard: (kind) => GET(`/sales/config/terms-templates/standard${qs({ kind })}`),
  usable: (params) => GET(`/sales/config/terms-templates/usable${qs(params)}`),
  preview: (id, values) => POST(`/sales/config/terms-templates/${id}/preview`, { values }),
  create: (body) => POST("/sales/config/terms-templates", body),
  update: (id, body) => PUT(`/sales/config/terms-templates/${id}`, body),
  submit: (id) => POST(`/sales/config/terms-templates/${id}/submit`, {}),
  approve: (id, makeDefault, selfApprovalReason) => POST(`/sales/config/terms-templates/${id}/approve`, { makeDefault, selfApprovalReason }),
  reject: (id, reason) => POST(`/sales/config/terms-templates/${id}/reject`, { reason }),
  revise: (id, changeReason) => POST(`/sales/config/terms-templates/${id}/revise`, { changeReason }),
  makeDefault: (id) => POST(`/sales/config/terms-templates/${id}/default`, {}),
  retire: (id, reason) => POST(`/sales/config/terms-templates/${id}/retire`, { reason }),
};

/**
 * Public — no auth header, used by the customer decision page.
 *
 * Raw fetch rather than the shared client, because that client attaches a token this caller
 * does not have. A non-2xx is turned into the same ApiError everything else throws.
 */
const portalFetch = async (url, options) => {
  const response = await fetch(url, options);
  let body = null;
  try {
    body = await response.json();
  } catch {
    // A gateway error page is not JSON. Fall through to the status-based message.
  }

  if (!response.ok || body?.success === false) {
    throw toApiError({ status: response.status, response: { data: body } });
  }

  return unwrap(body);
};

export const portalApi = {
  quotation: (token) => portalFetch(`/api/sales/portal/quotation/${token}`),
  respond: (token, body) =>
    portalFetch(`/api/sales/portal/quotation/${token}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
};
