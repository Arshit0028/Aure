import { api } from "./client.js";

/**
 * Business documents — customer POs and the files a customer sends, on leads
 * and sales orders. Server: backend/src/modules/businessDocuments/routes.js.
 *
 * Files are fetched through the signed-in client and handed to the browser as
 * blobs. No token is ever put in a URL, and the file address on its own opens
 * nothing.
 */

const base = (entityType, entityId) => `/business-documents/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`;

/* The API wraps payloads as { data, meta, error }; tolerate a client that already unwrapped. */
const unwrap = (res) => {
  const body = res?.data;
  return body && typeof body === "object" && "data" in body && ("error" in body || "meta" in body) ? body.data : body;
};

/** { message, code, details, status } from any failed call — including blob responses. */
export async function errorOf(err) {
  let payload = err?.response?.data;
  if (typeof Blob !== "undefined" && payload instanceof Blob) {
    try { payload = JSON.parse(await payload.text()); } catch { payload = null; }
  }
  const e = payload?.error;
  return {
    message: e?.message || payload?.message || err?.message || "That did not work. Try again.",
    code: e?.code || null,
    details: e?.details || null,
    status: err?.response?.status || null,
  };
}

export const businessDocumentsApi = {
  list: (entityType, entityId, { signal } = {}) =>
    api.get(base(entityType, entityId), { signal }).then(unwrap),

  /** fields: docType, reference, documentDate (YYYY-MM-DD), amount, title, notes, supersedes,
      acknowledgeDuplicate, duplicateReason, syncHeader */
  upload: (entityType, entityId, file, fields = {}, { onProgress, signal } = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null && v !== "") fd.append(k, typeof v === "boolean" ? String(v) : v);
    }
    fd.append("file", file, file.name);
    return api.post(base(entityType, entityId), fd, {
      signal,
      onUploadProgress: onProgress ? (e) => e.total && onProgress(Math.round((e.loaded / e.total) * 100)) : undefined,
    }).then(unwrap);
  },

  carryForward: (entityType, entityId, sourceId, fields = {}) =>
    api.post(`${base(entityType, entityId)}/carry-forward`, { sourceId, ...fields }).then(unwrap),

  update: (entityType, entityId, docId, { title, notes }) =>
    api.patch(`${base(entityType, entityId)}/${encodeURIComponent(docId)}`, { title, notes }).then(unwrap),

  void: (entityType, entityId, docId, reason) =>
    api.post(`${base(entityType, entityId)}/${encodeURIComponent(docId)}/void`, { reason }).then(unwrap),

  /** Customer approval of a GTP / drawing / specification on a sales order: REVIEWING | APPROVED | NOT_APPROVED. */
  setApproval: (entityType, entityId, docId, { status, remark }) =>
    api.post(`${base(entityType, entityId)}/${encodeURIComponent(docId)}/approval`, { status, remark }).then(unwrap),

  commitment: (orderId) => api.get(`${base("SalesOrder", orderId)}/commitment`).then(unwrap),
};

/* ------------------------------------------------------------------------ *
 * Opening and saving files
 * ------------------------------------------------------------------------ */

const apiPath = (url) => String(url).replace(/^\/api(?=\/)/, "");

async function fetchBlob(doc, inline) {
  const res = await api.get(`${apiPath(doc.url)}${inline ? "?inline=1" : ""}`, { responseType: "blob" });
  return res.data instanceof Blob ? res.data : new Blob([res.data], { type: doc.file?.mimeType || "application/octet-stream" });
}

/** Saves the file under its recorded name. */
export async function downloadDocument(doc) {
  const blob = await fetchBlob(doc, false);
  const href = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href, download: doc.file?.name || "document" });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

/**
 * Shows a PDF or image in a new tab. The tab is opened during the click (so
 * pop-up blockers allow it) and pointed at the file when it arrives. Types a
 * browser cannot show are downloaded instead.
 */
export async function openDocument(doc) {
  if (!doc.file?.previewable) return downloadDocument(doc);
  const win = window.open("", "_blank");
  try {
    if (win) win.opener = null;
    const blob = await fetchBlob(doc, true);
    const href = URL.createObjectURL(blob);
    if (win) win.location.href = href; else window.location.assign(href);
    setTimeout(() => URL.revokeObjectURL(href), 120_000);
  } catch (err) {
    win?.close();
    throw err;
  }
}

/* A message for a record's document panel, left by a screen that navigates
   there (e.g. the order form, when the PO file could not be attached). */
const flashKey = (entityId) => `business-documents:flash:${entityId}`;
export function leaveFlash(entityId, message) {
  try { sessionStorage.setItem(flashKey(entityId), String(message)); } catch { /* storage unavailable */ }
}
export function takeFlash(entityId) {
  try {
    const m = sessionStorage.getItem(flashKey(entityId));
    if (m) sessionStorage.removeItem(flashKey(entityId));
    return m || null;
  } catch { return null; }
}

export default businessDocumentsApi;
