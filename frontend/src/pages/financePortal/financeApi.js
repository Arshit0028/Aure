import { api, unwrap } from "../../api/client.js";

export const STATUS_META = {
  UPCOMING: { label: "Upcoming", cls: "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800" },
  ACTIVE: { label: "Active", cls: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800" },
  EXPIRING_SOON: { label: "Expiring Soon", cls: "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800" },
  EXPIRED: { label: "Expired", cls: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800" },
  EXTENDED: { label: "Extended", cls: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800" },
  RELEASED: { label: "Released", cls: "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700" },
  INVOKED: { label: "Invoked", cls: "bg-red-100 text-red-800 border-red-300 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800" },
};

export const VERIFICATION_META = {
  VERIFIED: { label: "Verified", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  UNVERIFIED_AI_DRAFT: { label: "AI Draft · Verify", cls: "bg-amber-50 text-amber-800 border-amber-300" },
  PENDING_AMENDMENT: { label: "Pending Amendment", cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
};

export const SEVERITY_META = {
  CRITICAL: "bg-rose-50 text-rose-700 border-rose-200",
  HIGH: "bg-amber-50 text-amber-800 border-amber-200",
  WARNING: "bg-amber-50 text-amber-800 border-amber-200",
  MEDIUM: "bg-sky-50 text-sky-700 border-sky-200",
  INFO: "bg-slate-100 text-slate-700 border-slate-200",
};

export const INSTRUMENT_LABELS = {
  ABG: "Advance Bank Guarantee (ABG)",
  PBG: "Performance Bank Guarantee (PBG)",
  EMD: "Earnest Money Deposit (EMD)",
  RETENTION_BG: "Retention Bank Guarantee",
  LC: "Letter of Credit (LC)",
  INSURANCE_BOND: "Insurance / Surety Bond",
  CONTRACT_OBLIGATION: "Contractual Obligation",
  OTHER_BG: "Other Bank Guarantee",
};

export function fmtMoney(decimalStr, currency = "INR") {
  if (decimalStr === null || decimalStr === undefined || decimalStr === "") return "—";
  const str = String(decimalStr).trim();
  const neg = str.startsWith("-");
  const clean = neg ? str.slice(1) : str;
  const [wholeRaw, frac] = clean.split(".");
  const whole = wholeRaw || "0";
  let formatted;
  if (currency === "INR" && whole.length > 3) {
    const last3 = whole.slice(-3);
    const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
    formatted = `${rest},${last3}`;
  } else {
    formatted = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  const symbol = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : `${currency} `;
  return `${neg ? "-" : ""}${symbol}${formatted}${frac !== undefined ? `.${frac}` : ""}`;
}

export function fmtDate(d) {
  if (!d) return "—";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return "—";
  return dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export function fmtDateTime(d) {
  if (!d) return "—";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return "—";
  return dt.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function fmtBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function errMsg(e) {
  return e?.response?.data?.error?.message || e?.message || "Something went wrong.";
}

export const financeApi = {
  dashboard: () => api.get("/finance/dashboard").then(unwrap),
  lookups: () => api.get("/finance/lookups").then(unwrap),
  folders: (params = {}) => api.get("/finance/folders", { params }).then(unwrap),
  documents: (params = {}) => api.get("/finance/documents", { params }).then(unwrap),
  documentVersions: (id) => api.get(`/finance/documents/${id}/versions`).then(unwrap),
  uploadDocument: (formData) => api.post("/finance/documents/upload", formData, { headers: { "Content-Type": "multipart/form-data" } }).then(unwrap),
  archiveDocument: (id, reason) => api.post(`/finance/documents/${id}/archive`, { reason }).then(unwrap),
  extractAi: (docId, createDraft = true) => api.post(`/finance/documents/${docId}/extract-ai`, { createDraft }).then(unwrap),
  obligations: (params = {}) => api.get("/finance/obligations", { params }).then(unwrap),
  obligation: (id) => api.get(`/finance/obligations/${id}`).then(unwrap),
  createObligation: (body) => api.post("/finance/obligations", body).then(unwrap),
  updateObligation: (id, body) => api.patch(`/finance/obligations/${id}`, body).then(unwrap),
  verifyObligation: (id, body) => api.post(`/finance/obligations/${id}/verify`, body).then(unwrap),
  requestAmendment: (id, body) => api.post(`/finance/obligations/${id}/amendments`, body).then(unwrap),
  decideAmendment: (id, amendmentId, body) => api.post(`/finance/obligations/${id}/amendments/${amendmentId}/decision`, body).then(unwrap),
  archiveObligation: (id, reason) => api.post(`/finance/obligations/${id}/archive`, { reason }).then(unwrap),
  calendar: (params = {}) => api.get("/finance/calendar", { params }).then(unwrap),
  reminders: (params = {}) => api.get("/finance/reminders", { params }).then(unwrap),
  scanReminders: () => api.post("/finance/reminders/scan").then(unwrap),
  acknowledgeReminder: (id, note) => api.post(`/finance/reminders/${id}/acknowledge`, { note }).then(unwrap),
  sendReminderEmail: (id, to) => api.post(`/finance/reminders/${id}/send-email`, { to }).then(unwrap),
  settings: () => api.get("/finance/settings").then(unwrap),
  saveSettings: (body) => api.put("/finance/settings", body).then(unwrap),
  sync: (dryRun = false) => api.post("/finance/sync", { dryRun }).then(unwrap),
  reconcile: () => api.get("/finance/reconcile").then(unwrap),
  audit: (params = {}) => api.get("/finance/audit", { params }).then(unwrap),
  verifyAudit: () => api.get("/finance/audit/verify").then(unwrap),
  createSnapshot: () => api.post("/finance/recovery/snapshot").then(unwrap),
  verifySnapshot: (snapshot) => api.post("/finance/recovery/verify-snapshot", { snapshot }).then(unwrap),
};

export async function fetchFinanceDocumentBlob(docId, { inline = true } = {}) {
  const res = await api.get(`/finance/documents/${docId}/file${inline ? "?inline=1" : ""}`, { responseType: "blob" });
  const mimeType = res.headers?.["content-type"] || res.data?.type || "application/octet-stream";
  const sha256 = res.headers?.["x-finance-sha256"] || null;
  const blob = new Blob([res.data], { type: mimeType });
  return { blob, url: URL.createObjectURL(blob), mimeType, sha256 };
}

export async function downloadFinanceDocument(docId, fileName = "document") {
  const { url } = await fetchFinanceDocumentBlob(docId, { inline: false });
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function downloadFinanceReport(kind = "xlsx") {
  const path = kind === "pdf" ? "/finance/reports/exposure.pdf" : "/finance/reports/export.xlsx";
  const res = await api.get(path, { responseType: "blob" });
  const cd = res.headers?.["content-disposition"] || "";
  const m = /filename="([^"]+)"/.exec(cd);
  const name = m ? m[1] : `Finance-Portal-Report.${kind}`;
  const url = URL.createObjectURL(new Blob([res.data], { type: res.headers?.["content-type"] || "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
