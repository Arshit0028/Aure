import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  BadgeCheck,
  Ban,
  CheckCircle2,
  Download,
  Eye,
  FileText,
  History,
  Landmark,
  Link2,
  Paperclip,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { useAuth } from "../context/AuthContext.jsx";
import {
  businessDocumentsApi as docsApi,
  downloadDocument,
  errorOf,
  openDocument,
  takeFlash,
} from "../api/businessDocumentsApi.js";
import "../styles/document-centre.css";
import "../styles/business-documents.css";

/**
 * Customer documents on a lead or sales order.
 *
 *   <BusinessDocuments entityType="SalesOrder" entityId={id} onChanged={reload} />
 *   <BusinessDocuments entityType="Lead" entityId={id} />
 *
 * On an order it also says whether the customer's PO is on file — an order
 * cannot be confirmed without one — and offers the files already attached
 * to its lead. Every rule is enforced by the server; this screen explains it.
 */

/* Fallback only — the server sends what this user may do (`allowed`) with the list. */
const PERMS = {
  Lead: {
    write: ["sales.create", "sales.update"],
    void: ["sales.approve", "sales.delete", "admin.update"],
  },
  SalesOrder: {
    write: ["sales.create", "sales.update"],
    void: ["sales.approve", "sales.delete", "admin.update"],
  },
  CostingRequest: {
    write: ["costing.create", "costing.update"],
    void: ["costing.approve", "admin.update"],
  },
  OrderInquiry: {
    write: ["sales.create", "sales.update"],
    void: ["sales.approve", "design.approve", "admin.update"],
  },
  Plant: { write: ["admin.create", "admin.update"], void: ["admin.update"] },
};
const EMPTY = {
  SalesOrder: "Nothing attached yet. Start with the customer's purchase order.",
  Lead: "Nothing attached yet. Add the enquiry, specifications or drawings the customer sent.",
  CostingRequest:
    "Nothing attached yet. Add the customer's specification and drawings, or the costing working.",
  OrderInquiry:
    "Nothing attached yet. Sales adds the customer's enquiry and specification; Design adds the drawings and GTP for approval.",
  Plant:
    "No documents for this plant yet. Attach its GST certificate, PAN, ISO, licences and the rest — each gets a register number in this plant's own sequence and a reminder before it expires.",
};
const NEEDS_NUMBER = ["CUSTOMER_PO", "PO_AMENDMENT"];
/* Technical documents the customer approves (sales orders): a badge, nothing held back. */
const APPROVABLE = ["GTP", "DRAWING", "SPECIFICATION", "DATASHEET"];
/* Records whose drawings / GTP carry the customer's approval badge. */
const APPROVAL_ENTITIES = ["SalesOrder", "OrderInquiry"];
const APPROVAL = { REVIEWING: "Reviewing", APPROVED: "Approved", NOT_APPROVED: "Not approved", ON_HOLD: "On hold" };
/* Where a document stands between Sales and Design (document exchange). */
const EXCHANGE_WORD = { PENDING: "awaiting answer", ACCEPTED: "accepted", NOT_ACCEPTED: "not accepted", ON_HOLD: "on hold" };
const SIDE = { SALES: "Sales", DESIGN: "Design" };
export function ExchangeBadge({ exchange }) {
  if (!exchange) return null;
  const who = exchange.purpose === "CUSTOMER_APPROVAL" ? "Customer" : SIDE[exchange.to];
  return <span className={`bd-tag bd-exchange bd-exchange--${String(exchange.status).toLowerCase()}`} title={`${exchange.number}: sent ${SIDE[exchange.from]} → ${SIDE[exchange.to]}${exchange.remark ? ` — ${exchange.remark}` : ""}`}>{who}: {EXCHANGE_WORD[exchange.status] || exchange.status}</span>;
}
const SHORT_TYPE = { GTP: "GTP", DRAWING: "Drawing", SPECIFICATION: "Specification", DATASHEET: "Datasheet" };
/** One status per document type: not approved wins, then reviewing; approved only when every file is. */
function approvalOf(docs) {
  if (!docs.length) return null;
  if (docs.some((d) => d.approval?.status === "NOT_APPROVED")) return "NOT_APPROVED";
  if (docs.some((d) => d.approval?.status === "ON_HOLD")) return "ON_HOLD";
  if (docs.every((d) => d.approval?.status === "APPROVED")) return "APPROVED";
  return "REVIEWING";
}
export function ApprovalBadge({ status, prefix }) {
  if (!status) return null;
  return <span className={`bd-tag bd-approval bd-approval--${status.toLowerCase()}`}>{prefix ? `${prefix}: ` : ""}{APPROVAL[status] || status}</span>;
}
const NEEDS_DATE = ["CUSTOMER_PO", "PO_AMENDMENT", "LOI"];
const BG_TYPES = ["ABG", "PBG", "BANK_GUARANTEE"];
const BANK_FINANCE_TYPES = [
  "ABG",
  "PBG",
  "BANK_GUARANTEE",
  "CONTRACT_AGREEMENT",
  "INVOICE_COPY",
  "PAYMENT_PROOF",
  "INSURANCE",
  "FINANCIAL_APPROVAL",
];
const FINANCE_FOLDER_BY_DOC_TYPE = {
  ABG: "Bank Guarantees (ABG, PBG and Others)",
  PBG: "Bank Guarantees (ABG, PBG and Others)",
  BANK_GUARANTEE: "Bank Guarantees (ABG, PBG and Others)",
  CUSTOMER_PO: "Purchase Orders & Contracts",
  PO_AMENDMENT: "Purchase Orders & Contracts",
  LOI: "Purchase Orders & Contracts",
  CONTRACT_AGREEMENT: "Purchase Orders & Contracts",
  TENDER: "Purchase Orders & Contracts",
  ENQUIRY: "Purchase Orders & Contracts",
  INVOICE_COPY: "Invoices & Payment Records",
  PAYMENT_PROOF: "Invoices & Payment Records",
  INSURANCE: "Insurance & Securities",
  FINANCIAL_APPROVAL: "Financial Approvals",
  CORRESPONDENCE: "Correspondence",
};
const SHOWS_AMOUNT = ["CUSTOMER_PO", "PO_AMENDMENT", "LOI", ...BANK_FINANCE_TYPES];
const FLAG_TEXT = {
  "pdf-javascript": "This PDF contains scripts",
  "pdf-launch-action": "This PDF tries to launch programs",
  "pdf-encrypted": "Password-protected PDF",
  "pdf-embedded-files": "This PDF carries embedded files",
  "embedded-objects": "Contains embedded objects",
  "legacy-office": "Old Office format",
  "not-scanned": "Not virus-scanned",
};
const ACCEPT =
  ".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.docx,.xlsx,.dwg,.dxf,.eml,.csv";

const today = () => new Date().toISOString().slice(0, 10);
const fmtDate = (d) =>
  d
    ? new Date(d).toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      })
    : "";
/* Upload history needs the time as well as the day: two versions are often filed the same day. */
const fmtDateTime = (d) =>
  d
    ? new Date(d).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
const fmtSize = (n) =>
  n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round((n || 0) / 1024))} KB`;
const blankForm = (docType = "") => ({
  docType,
  reference: "",
  documentDate: "",
  validUntil: "",
  amount: "",
  title: "",
  notes: "",
  supersedes: null,
  approvalStatus: "REVIEWING",
});

export default function BusinessDocuments({
  entityType,
  entityId,
  title,
  onChanged,
}) {
  const { can } = useAuth();
  const perms = PERMS[entityType] || { write: [], void: [] };
  const fallbackWrite = perms.write.some((p) => can(p));
  const fallbackVoid = perms.void.some((p) => can(p));

  const [state, setState] = useState({
    loading: true,
    error: null,
    data: null,
  });
  const [form, setForm] = useState(null); // the upload form, when open
  const [file, setFile] = useState(null);
  const [progress, setProgress] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(() => takeFlash(entityId));
  const [notice, setNotice] = useState(null);
  const [conflict, setConflict] = useState(null); // a 409 the user can resolve
  const [voiding, setVoiding] = useState(null); // { doc, reason }
  const [editing, setEditing] = useState(null); // { doc, title, notes }
  const [approving, setApproving] = useState(null); // { doc, status, remark }
  const [showHistory, setShowHistory] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const data = await docsApi.list(entityType, entityId);
      if (seq === loadSeq.current)
        setState({ loading: false, error: null, data });
    } catch (err) {
      const e = await errorOf(err);
      if (seq === loadSeq.current)
        setState({ loading: false, error: e.message, data: null });
    }
  }, [entityType, entityId]);

  useEffect(() => {
    if (!entityId) return undefined;
    setState((s) => ({ ...s, loading: true }));
    load();
    return () => {
      loadSeq.current += 1;
    }; // ignore answers for a record we have left
  }, [entityId, load]);

  const data = state.data;
  const mayWrite = data?.allowed ? data.allowed.write : fallbackWrite;
  const mayVoid = data?.allowed ? data.allowed.void : fallbackVoid;
  /* Design may file its own kinds (drawings, GTP, …) here without Sales' write: the server says which. */
  const mayUpload = data?.allowed ? (data.allowed.upload ?? data.allowed.write) : fallbackWrite;
  const designOnly = !mayWrite && mayUpload;
  const designKinds = data?.allowed?.designTypes || [];
  const [expiryView, setExpiryView] = useState("ALL");
  const docTypes = data?.docTypes || [];
  const maxMb = data?.limits?.maxMb || 25;
  const documents = data?.documents || [];
  const activeAll = useMemo(
    () => documents.filter((d) => d.status === "ACTIVE"),
    [documents],
  );
  const expiryCounts = useMemo(
    () => ({
      EXPIRED: activeAll.filter((d) => d.expiry === "EXPIRED").length,
      EXPIRING: activeAll.filter((d) => d.expiry === "EXPIRING").length,
    }),
    [activeAll],
  );
  const active = useMemo(
    () =>
      (expiryView === "ALL"
        ? activeAll
        : activeAll.filter((d) => d.expiry === expiryView)
      )
        .slice()
        .sort((a, b) =>
          String(a.docNumber || "").localeCompare(
            String(b.docNumber || ""),
            "en",
            { numeric: true },
          ),
        ),
    [activeAll, expiryView],
  );
  const history = useMemo(
    () => documents.filter((d) => d.status !== "ACTIVE"),
    [documents],
  );
  const commitment = data?.commitment;

  const changed = async (message) => {
    setNotice(message || null);
    await load();
    onChanged?.();
  };

  /* --------------------------------------------------------- upload flow */

  const openForm = (docType, supersedes = null) => {
    setError(null);
    setNotice(null);
    setConflict(null);
    setFile(null);
    setProgress(null);
    const f = blankForm(
      docType ||
        (entityType === "SalesOrder" && !commitment?.hasCommitment
          ? "CUSTOMER_PO"
          : ""),
    );
    if (supersedes) {
      Object.assign(f, {
        docType: supersedes.docType,
        supersedes,
        reference: supersedes.reference || "",
        title: supersedes.title || "",
      });
    }
    setForm(f);
  };
  const closeForm = () => {
    setForm(null);
    setFile(null);
    setProgress(null);
    setConflict(null);
  };
  const setField = (k) => (e) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const pickFile = (picked) => {
    setError(null);
    if (!picked) return;
    if (picked.size > maxMb * 1024 * 1024) {
      setError(
        `${picked.name} is ${fmtSize(picked.size)}; the limit is ${maxMb} MB.`,
      );
      return;
    }
    const ext = (/\.([a-z0-9]+)$/i.exec(picked.name)?.[1] || "").toLowerCase();
    if (!ACCEPT.split(",").includes(`.${ext}`)) {
      setError(
        `${picked.name}: use ${data?.limits?.accept || "PDF, image, Word or Excel"}.`,
      );
      return;
    }
    setFile(picked);
  };

  const formProblem = () => {
    if (!form?.docType) return "Choose what the document is.";
    if (!file) return "Choose the file.";
    if (NEEDS_NUMBER.includes(form.docType) && !form.reference.trim())
      return form.docType === "CUSTOMER_PO"
        ? "Enter the PO number printed on the document."
        : "Enter the amendment number.";
    if (NEEDS_DATE.includes(form.docType) && !form.documentDate)
      return "Enter the date printed on the document.";
    if (form.documentDate && form.documentDate > today())
      return "The document date is in the future.";
    return null;
  };

  const submit = async (extra = {}) => {
    const problem = formProblem();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy("upload");
    setError(null);
    setConflict(null);
    setProgress(0);
    try {
      const result = await docsApi.upload(
        entityType,
        entityId,
        file,
        {
          docType: form.docType,
          reference: form.reference.trim(),
          documentDate: form.documentDate,
          validUntil: form.validUntil,
          amount: form.amount,
          title: form.title.trim(),
          notes: form.notes.trim(),
          supersedes: form.supersedes?._id,
          ...(APPROVAL_ENTITIES.includes(entityType) && mayWrite && APPROVABLE.includes(form.docType) ? { approvalStatus: form.approvalStatus } : {}),
          ...extra,
        },
        { onProgress: setProgress },
      );
      closeForm();
      const syncPath = result?.financeSync?.folderPath;
      const syncNote = syncPath ? ` Auto-filed in Finance Portal (${syncPath}).` : "";
      await changed(
        result?.warnings?.length
          ? `${result.warnings.join(" ")}${syncNote}`
          : `${result?.document?.title || "Document"} attached.${syncNote}`,
      );
    } catch (err) {
      const e = await errorOf(err);
      if (["DUPLICATE_CUSTOMER_PO", "PO_MISMATCH"].includes(e.code))
        setConflict({ ...e, retry: (more) => submit({ ...extra, ...more }) });
      else setError(e.message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const carry = async (doc, extra = {}) => {
    setBusy(`carry:${doc._id}`);
    setError(null);
    setConflict(null);
    setNotice(null);
    try {
      await docsApi.carryForward(entityType, entityId, doc._id, extra);
      await changed(`${doc.title} added to this order.`);
    } catch (err) {
      const e = await errorOf(err);
      if (["DUPLICATE_CUSTOMER_PO", "PO_MISMATCH"].includes(e.code))
        setConflict({
          ...e,
          retry: (more) => carry(doc, { ...extra, ...more }),
        });
      else setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  /* -------------------------------------------------- void, edit, files */

  const saveApproval = async () => {
    if (approving.status === "ON_HOLD" && approving.remark.trim().length < 5) {
      setError("Say why it is on hold (at least 5 characters).");
      return;
    }
    if (approving.status === "NOT_APPROVED" && approving.remark.trim().length < 5) {
      setError("Say what the customer did not approve (at least 5 characters).");
      return;
    }
    setBusy(`approval:${approving.doc._id}`);
    setError(null);
    try {
      await docsApi.setApproval(entityType, entityId, approving.doc._id, { status: approving.status, remark: approving.remark.trim() });
      const label = APPROVAL[approving.status].toLowerCase();
      setApproving(null);
      await changed(`${approving.doc.title}: customer ${label}.`);
    } catch (err) {
      setError((await errorOf(err)).message);
    } finally {
      setBusy(null);
    }
  };

  const confirmVoid = async () => {
    if (!voiding || voiding.reason.trim().length < 5) {
      setError("Give a reason of at least 5 characters; it is kept on record.");
      return;
    }
    setBusy(`void:${voiding.doc._id}`);
    setError(null);
    try {
      await docsApi.void(
        entityType,
        entityId,
        voiding.doc._id,
        voiding.reason.trim(),
      );
      setVoiding(null);
      await changed(`${voiding.doc.title} voided. It stays in the history.`);
    } catch (err) {
      setError((await errorOf(err)).message);
    } finally {
      setBusy(null);
    }
  };

  const saveEdit = async () => {
    setBusy(`edit:${editing.doc._id}`);
    setError(null);
    try {
      await docsApi.update(entityType, entityId, editing.doc._id, {
        title: editing.title,
        notes: editing.notes,
      });
      setEditing(null);
      await changed("Details saved.");
    } catch (err) {
      setError((await errorOf(err)).message);
    } finally {
      setBusy(null);
    }
  };

  const fileAction = async (doc, how) => {
    setBusy(`${how}:${doc._id}`);
    setError(null);
    try {
      if (how === "view") await openDocument(doc);
      else await downloadDocument(doc);
    } catch (err) {
      setError((await errorOf(err)).message);
    } finally {
      setBusy(null);
    }
  };

  /* ------------------------------------------------------------- render */

  const heading =
    title ||
    (entityType === "SalesOrder"
      ? "Customer documents"
      : "Documents from the customer");

  const row = (d) => (
    <li key={d._id} className={`bd-doc bd-doc--${d.status.toLowerCase()}`}>
      <FileText size={18} className="bd-doc__icon" aria-hidden="true" />
      <div className="bd-doc__body">
        <div className="bd-doc__title">
          {d.docNumber && <span className="bd-docno">{d.docNumber}</span>}
          <strong>{d.title}</strong>
          <span
            className={`bd-tag ${["CUSTOMER_PO", "PO_AMENDMENT", "LOI"].includes(d.docType) ? "bd-tag--commercial" : ""}`}
          >
            {d.docTypeLabel}
          </span>
          {d.version > 1 && (
            <span className="bd-tag bd-tag--muted">Version {d.version}</span>
          )}
          {d.approvable && d.status === "ACTIVE" && <ApprovalBadge status={d.approval?.status || "REVIEWING"} />}
          {d.status === "ACTIVE" && d.exchange && d.exchange.purpose !== "CUSTOMER_APPROVAL" && <ExchangeBadge exchange={d.exchange} />}
          {d.status !== "ACTIVE" && (
            <span className="bd-tag bd-tag--muted">
              {d.status === "VOIDED" ? "Voided" : "Replaced"}
            </span>
          )}
          {d.status === "ACTIVE" && d.expiry === "EXPIRED" && (
            <span className="bd-tag bd-tag--expired">
              Expired {fmtDate(d.validUntil)}
            </span>
          )}
          {d.status === "ACTIVE" && d.expiry === "EXPIRING" && (
            <span className="bd-tag bd-tag--expiring">
              Expires {fmtDate(d.validUntil)}
            </span>
          )}
          {d.status === "ACTIVE" && d.expiry === "VALID" && (
            <span className="bd-tag bd-tag--muted">
              Valid till {fmtDate(d.validUntil)}
            </span>
          )}
        </div>
        <div className="bd-doc__meta">
          {d.reference && <span>No. {d.reference}</span>}
          {d.documentDate && <span>dated {fmtDate(d.documentDate)}</span>}
          {d.amount != null && (
            <span>
              {d.currency || "INR"}{" "}
              {Number(d.amount).toLocaleString("en-IN", {
                maximumFractionDigits: 2,
              })}
            </span>
          )}
          <span>
            {d.file.name}, {fmtSize(d.file.size)}
          </span>
          <span>
            {d.version > 1 ? `v${d.version} · ` : ""}added {fmtDateTime(d.uploadedAt)}
            {d.uploadedByName ? ` by ${d.uploadedByName}` : ""}
          </span>
        </div>
        {d.notes && <div className="bd-doc__note">{d.notes}</div>}
        {d.approvable && d.approval?.at && (
          <div className="bd-doc__note">
            Customer {APPROVAL[d.approval.status].toLowerCase()}{d.approval.remark && d.approval.remark !== "Attached" ? `: ${d.approval.remark}` : ""} — {d.approval.byName || "—"}, {fmtDateTime(d.approval.at)}
          </div>
        )}
        {approving?.doc._id === d._id && (
          <div className="bd-inline">
            <fieldset className="bd-field bd-approval-pick">
              <legend>Customer approval</legend>
              {Object.entries(APPROVAL).map(([k, label]) => (
                <label key={k} className={approving.status === k ? "is-on" : ""}>
                  <input type="radio" name={`appr-${d._id}`} value={k} checked={approving.status === k} onChange={() => setApproving({ ...approving, status: k })} /> {label}
                </label>
              ))}
            </fieldset>
            <label className="bd-field">
              <span>{approving.status === "NOT_APPROVED" ? "What the customer did not approve" : approving.status === "ON_HOLD" ? "Why it is on hold" : "Remark (optional)"}</span>
              <textarea rows={2} maxLength={500} value={approving.remark} onChange={(e) => setApproving({ ...approving, remark: e.target.value })}
                placeholder={approving.status === "APPROVED" ? "e.g. Approved by customer letter dated …" : approving.status === "NOT_APPROVED" ? "e.g. Tap changer position to be revised" : "e.g. Sent for approval on …"} />
            </label>
            <div className="bd-actions">
              <button type="button" className="btn btn--primary btn--sm" disabled={busy === `approval:${d._id}`} onClick={saveApproval}>Save status</button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setApproving(null)}>Cancel</button>
            </div>
          </div>
        )}
        {d.duplicateAck && (
          <div className="bd-doc__note bd-doc__note--warn">
            Same PO also on{" "}
            {d.duplicateAck.orders?.join(", ") || "an order in another plant"}:{" "}
            {d.duplicateAck.reason} ({d.duplicateAck.byName})
          </div>
        )}
        {d.headerSync?.action === "REPLACED" && (
          <div className="bd-doc__note">
            Order PO changed from {d.headerSync.previousNumber || "—"} to{" "}
            {d.reference} by this document.
          </div>
        )}
        {d.status === "VOIDED" && (
          <div className="bd-doc__note">
            Voided {fmtDateTime(d.voidedAt)} by {d.voidedByName}: {d.voidReason}
          </div>
        )}
        {d.status === "SUPERSEDED" && (
          <div className="bd-doc__note">
            Replaced by a newer version{d.supersededAt ? ` on ${fmtDateTime(d.supersededAt)}` : ""}.
          </div>
        )}
        {d.file.flags
          ?.filter((f) => FLAG_TEXT[f])
          .map((f) => (
            <div key={f} className="bd-doc__note bd-doc__note--warn">
              <AlertTriangle size={12} aria-hidden="true" /> {FLAG_TEXT[f]}
            </div>
          ))}

        {editing?.doc._id === d._id && (
          <div className="bd-inline">
            <label className="bd-field">
              <span>Title</span>
              <input
                value={editing.title}
                maxLength={120}
                onChange={(e) =>
                  setEditing({ ...editing, title: e.target.value })
                }
              />
            </label>
            <label className="bd-field">
              <span>Notes</span>
              <textarea
                rows={2}
                maxLength={1000}
                value={editing.notes}
                onChange={(e) =>
                  setEditing({ ...editing, notes: e.target.value })
                }
              />
            </label>
            <div className="bd-actions">
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={busy === `edit:${d._id}`}
                onClick={saveEdit}
              >
                Save details
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setEditing(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {voiding?.doc._id === d._id && (
          <div className="bd-inline">
            <label className="bd-field">
              <span>Why is this document being voided?</span>
              <textarea
                rows={2}
                maxLength={500}
                autoFocus
                value={voiding.reason}
                onChange={(e) =>
                  setVoiding({ ...voiding, reason: e.target.value })
                }
                placeholder="e.g. Wrong customer's file attached"
              />
            </label>
            <div className="bd-actions">
              <button
                type="button"
                className="btn btn--danger btn--sm"
                disabled={busy === `void:${d._id}`}
                onClick={confirmVoid}
              >
                Void document
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setVoiding(null)}
              >
                Keep it
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="bd-doc__tools">
        {d.file.previewable && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            title="View"
            aria-label={`View ${d.title}`}
            disabled={busy === `view:${d._id}`}
            onClick={() => fileAction(d, "view")}
          >
            <Eye size={14} />
          </button>
        )}
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          title="Download"
          aria-label={`Download ${d.title}`}
          disabled={busy === `download:${d._id}`}
          onClick={() => fileAction(d, "download")}
        >
          <Download size={14} />
        </button>
        {d.status === "ACTIVE" && designOnly && designKinds.includes(d.docType) && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            title="Upload a revised version"
            aria-label={`Upload a revised version of ${d.title}`}
            onClick={() => openForm(null, d)}
          >
            <RefreshCw size={14} />
          </button>
        )}
        {d.status === "ACTIVE" && mayWrite && (
          <>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              title="Edit title and notes"
              aria-label={`Edit ${d.title}`}
              onClick={() => {
                setVoiding(null);
                setEditing({ doc: d, title: d.title, notes: d.notes || "" });
              }}
            >
              <Pencil size={14} />
            </button>
            {d.approvable && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                title="Set the customer's approval"
                aria-label={`Set the customer's approval of ${d.title}`}
                onClick={() => {
                  setEditing(null);
                  setVoiding(null);
                  setApproving({ doc: d, status: d.approval?.status || "REVIEWING", remark: "" });
                }}
              >
                <BadgeCheck size={14} />
              </button>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              title="Upload a corrected version"
              aria-label={`Upload a corrected version of ${d.title}`}
              onClick={() => openForm(null, d)}
            >
              <RefreshCw size={14} />
            </button>
          </>
        )}
        {d.status === "ACTIVE" && mayVoid && (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            title="Void"
            aria-label={`Void ${d.title}`}
            onClick={() => {
              setEditing(null);
              setVoiding({ doc: d, reason: "" });
            }}
          >
            <Ban size={14} />
          </button>
        )}
      </div>
    </li>
  );

  return (
    <section className="card bd-panel" aria-labelledby={`bd-${entityId}-h`}>
      <div className="card__head bd-head">
        <h2 id={`bd-${entityId}-h`}>
          <Paperclip size={16} aria-hidden="true" /> {heading}
        </h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {entityType === "SalesOrder" && can("finance.read") && (
            <Link className="btn btn--ghost btn--sm" to="/finance-portal/vault">
              <ShieldCheck size={14} /> Finance Portal
            </Link>
          )}
          {entityType === "SalesOrder" && mayWrite && !form && (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => openForm("ABG")}
            >
              <Landmark size={14} /> Upload Bank / Finance Doc
            </button>
          )}
          {mayUpload && !form && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => openForm()}
            >
              <Upload size={14} />{" "}
              {entityType === "Plant"
                ? "Add company document"
                : "Attach document"}
            </button>
          )}
        </div>
      </div>

      <div className="card__body">
        {entityType === "SalesOrder" &&
          commitment &&
          (commitment.hasCommitment ? (
            <div
              className={`bd-status ${commitment.headerMatchesPo === false ? "bd-status--warn" : "bd-status--ok"}`}
              role="status"
            >
              {commitment.headerMatchesPo === false ? (
                <AlertTriangle size={16} aria-hidden="true" />
              ) : (
                <CheckCircle2 size={16} aria-hidden="true" />
              )}
              <span>
                {commitment.documents
                  .map(
                    (d) =>
                      `${d.docType === "LOI" ? "Letter of intent" : `PO ${d.reference}`}${d.documentDate ? ` dated ${fmtDate(d.documentDate)}` : ""}`,
                  )
                  .join(" · ")}{" "}
                on file.
                {commitment.headerMatchesPo === false &&
                  ` The order itself says PO ${commitment.header.number || "—"}; correct whichever is wrong before confirming.`}
              </span>
            </div>
          ) : (
            <div className="bd-status bd-status--warn" role="status">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>
                No customer PO on file.{" "}
                {commitment.confirmed
                  ? "Attach it when it arrives."
                  : "The order cannot be confirmed until the PO (or a letter of intent) is attached."}
              </span>
            </div>
          ))}

        {entityType === "SalesOrder" && data && (
          <div className="bd-approvals" role="status" aria-label="Customer approval of technical documents">
            <span className="bd-approvals__label">Customer approval</span>
            {["GTP", "DRAWING", "SPECIFICATION", "DATASHEET"].map((t) => {
              const docs = activeAll.filter((d) => d.docType === t);
              const st = approvalOf(docs);
              if (!st && !["GTP", "DRAWING"].includes(t)) return null;
              return st
                ? <ApprovalBadge key={t} status={st} prefix={`${SHORT_TYPE[t]}${docs.length > 1 ? ` (${docs.length})` : ""}`} />
                : <span key={t} className="bd-tag bd-tag--muted">{SHORT_TYPE[t]}: not attached</span>;
            })}
          </div>
        )}
        {notice && (
          <div className="bd-notice" role="status">
            {notice}
          </div>
        )}
        {error && (
          <div className="dc-error" role="alert">
            {error}
          </div>
        )}

        {conflict && (
          <ConflictBox
            conflict={conflict}
            busy={busy}
            onCancel={() => setConflict(null)}
          />
        )}

        {form && (
          <div className="bd-form" aria-label="Attach a document">
            {form.supersedes && (
              <div className="bd-doc__note">
                Replacing “{form.supersedes.title}” (version{" "}
                {form.supersedes.version}). The current version stays in the
                history.
              </div>
            )}
            {entityType === "SalesOrder" && form.docType && (
              <div className="bd-doc__note" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Landmark size={14} aria-hidden="true" />
                <span>
                  Auto-organises into Finance Portal →{" "}
                  <strong>
                    Plant / Customer / Sales Order /{" "}
                    {FINANCE_FOLDER_BY_DOC_TYPE[form.docType] || "Other Documents"}
                  </strong>{" "}
                  (folder created automatically on first upload).
                </span>
              </div>
            )}
            <div className="bd-grid">
              <label className="bd-field">
                <span>What is it?</span>
                <select
                  value={form.docType}
                  disabled={Boolean(form.supersedes)}
                  onChange={setField("docType")}
                  required
                >
                  <option value="" disabled>
                    Choose…
                  </option>
                  {(designOnly ? docTypes.filter((t) => designKinds.includes(t.key)) : docTypes).map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="bd-field">
                <span>
                  {form.docType === "CUSTOMER_PO"
                    ? "PO number"
                    : BG_TYPES.includes(form.docType)
                      ? "BG / Guarantee number"
                      : "Reference no."}
                  {NEEDS_NUMBER.includes(form.docType) ? "" : " (optional)"}
                </span>
                <input
                  value={form.reference}
                  maxLength={60}
                  onChange={setField("reference")}
                  placeholder={
                    form.docType === "CUSTOMER_PO"
                      ? "As printed on the PO"
                      : BG_TYPES.includes(form.docType)
                        ? "e.g. BG/2026/00142"
                        : ""
                  }
                  required={NEEDS_NUMBER.includes(form.docType)}
                />
              </label>
              <label className="bd-field">
                <span>
                  {form.docType === "CUSTOMER_PO"
                    ? "PO date"
                    : BG_TYPES.includes(form.docType)
                      ? "Issue date"
                      : "Document date"}
                  {NEEDS_DATE.includes(form.docType) ? "" : " (optional)"}
                </span>
                <input
                  type="date"
                  value={form.documentDate}
                  max={today()}
                  onChange={setField("documentDate")}
                  required={NEEDS_DATE.includes(form.docType)}
                />
              </label>
              <label className="bd-field">
                <span>
                  {BG_TYPES.includes(form.docType) ? "Expiry date" : "Valid until"} (optional)
                </span>
                <input
                  type="date"
                  value={form.validUntil}
                  onChange={setField("validUntil")}
                />
              </label>
              {APPROVAL_ENTITIES.includes(entityType) && mayWrite && APPROVABLE.includes(form.docType) && (
                <label className="bd-field">
                  <span>Customer approval</span>
                  <select value={form.approvalStatus} onChange={setField("approvalStatus")}>
                    {Object.entries(APPROVAL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                  </select>
                </label>
              )}
              {SHOWS_AMOUNT.includes(form.docType) && (
                <label className="bd-field">
                  <span>
                    {BG_TYPES.includes(form.docType) ? "Guarantee value, INR" : "Value, INR"} (optional)
                  </span>
                  <input
                    inputMode="decimal"
                    value={form.amount}
                    onChange={setField("amount")}
                    placeholder={
                      BG_TYPES.includes(form.docType)
                        ? "Guarantee amount in INR"
                        : "Total as on the document"
                    }
                  />
                </label>
              )}
              <label className="bd-field bd-field--wide">
                <span>Title (optional)</span>
                <input
                  value={form.title}
                  maxLength={120}
                  onChange={setField("title")}
                  placeholder="Shown in the list; defaults to the type and number"
                />
              </label>
              <label className="bd-field bd-field--wide">
                <span>Notes (optional)</span>
                <textarea
                  rows={2}
                  maxLength={1000}
                  value={form.notes}
                  onChange={setField("notes")}
                />
              </label>
            </div>

            <div
              className={`bd-drop ${dragOver ? "bd-drop--over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                pickFile(e.dataTransfer.files?.[0]);
              }}
            >
              <input
                ref={fileInput}
                type="file"
                accept={ACCEPT}
                hidden
                onChange={(e) => {
                  pickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {file ? (
                <div className="bd-drop__file">
                  <FileText size={16} aria-hidden="true" />{" "}
                  <span>
                    {file.name}, {fmtSize(file.size)}
                  </span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    aria-label="Remove the chosen file"
                    onClick={() => setFile(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => fileInput.current?.click()}
                  >
                    <Upload size={14} /> Choose file
                  </button>
                  <span className="bd-drop__hint">
                    or drop it here.{" "}
                    {data?.limits?.accept || "PDF, images, Word, Excel"}; up to{" "}
                    {maxMb} MB.
                  </span>
                </>
              )}
            </div>

            {progress != null && (
              <div
                className="bd-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                aria-label="Upload progress"
              >
                <span style={{ width: `${progress}%` }} />
              </div>
            )}

            <div className="bd-actions">
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy === "upload"}
                onClick={() => submit()}
              >
                {busy === "upload"
                  ? "Attaching…"
                  : form.supersedes
                    ? "Attach corrected version"
                    : "Attach document"}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy === "upload"}
                onClick={closeForm}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {state.loading && !data && (
          <div className="dc-step__meta">Loading documents…</div>
        )}
        {state.error && !data && (
          <div className="dc-error" role="alert">
            {state.error}{" "}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={load}
            >
              Try again
            </button>
          </div>
        )}

        {entityType === "Plant" && activeAll.length > 0 && (
          <div className="bd-filter" role="group" aria-label="Show">
            <button
              type="button"
              className={`chip${expiryView === "ALL" ? " is-on" : ""}`}
              onClick={() => setExpiryView("ALL")}
            >
              All ({activeAll.length})
            </button>
            <button
              type="button"
              className={`chip${expiryView === "EXPIRING" ? " is-on" : ""}`}
              onClick={() => setExpiryView("EXPIRING")}
            >
              Expiring in 30 days ({expiryCounts.EXPIRING})
            </button>
            <button
              type="button"
              className={`chip${expiryView === "EXPIRED" ? " is-on" : ""}`}
              onClick={() => setExpiryView("EXPIRED")}
            >
              Expired ({expiryCounts.EXPIRED})
            </button>
          </div>
        )}
        {data && activeAll.length === 0 && !form && (
          <div className="bd-empty">
            {EMPTY[entityType] || "Nothing attached yet."}
          </div>
        )}
        {data && activeAll.length > 0 && active.length === 0 && (
          <div className="bd-empty">None in this view.</div>
        )}
        {active.length > 0 && <ul className="bd-list">{active.map(row)}</ul>}

        {data?.suggestions?.length > 0 && mayWrite && (
          <div className="bd-suggest">
            <h3>Already on the lead</h3>
            <ul className="bd-list">
              {data.suggestions.map((s) => (
                <li key={s._id} className="bd-doc">
                  <Link2
                    size={16}
                    className="bd-doc__icon"
                    aria-hidden="true"
                  />
                  <div className="bd-doc__body">
                    <div className="bd-doc__title">
                      <strong>{s.title}</strong>
                      <span className="bd-tag">{s.docTypeLabel}</span>
                    </div>
                    <div className="bd-doc__meta">
                      <span>
                        {s.file.name}, {fmtSize(s.file.size)}
                      </span>
                      {s.reference && <span>No. {s.reference}</span>}
                    </div>
                  </div>
                  <div className="bd-doc__tools">
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      disabled={busy === `carry:${s._id}`}
                      onClick={() => carry(s)}
                    >
                      Add to this order
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {history.length > 0 && (
          <div className="bd-history">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
            >
              <History size={14} /> {showHistory ? "Hide" : "Show"} replaced and
              voided ({history.length})
            </button>
            {showHistory && <ul className="bd-list">{history.map(row)}</ul>}
          </div>
        )}
      </div>
    </section>
  );
}

/** A refusal the user can resolve: a PO number used before, or an order whose PO differs. */
function ConflictBox({ conflict, busy, onCancel }) {
  const [reason, setReason] = useState("");
  const working = busy === "upload" || String(busy || "").startsWith("carry:");

  if (conflict.code === "DUPLICATE_CUSTOMER_PO") {
    return (
      <div
        className="bd-conflict"
        role="alertdialog"
        aria-label="PO number already used"
      >
        <p>{conflict.message}</p>
        <label className="bd-field">
          <span>Why does this PO cover more than one order?</span>
          <textarea
            rows={2}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Blanket PO for 3 transformers, delivered on separate orders"
          />
        </label>
        <div className="bd-actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={working || reason.trim().length < 5}
            onClick={() =>
              conflict.retry({
                acknowledgeDuplicate: "true",
                duplicateReason: reason.trim(),
              })
            }
          >
            Record it on this order too
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onCancel}
          >
            Check the PO number
          </button>
        </div>
      </div>
    );
  }
  const h = conflict.details?.header || {};
  const d = conflict.details?.document || {};
  return (
    <div
      className="bd-conflict"
      role="alertdialog"
      aria-label="PO does not match the order"
    >
      <p>
        The order says PO <strong>{h.number || "—"}</strong>
        {h.date ? ` dated ${fmtDate(h.date)}` : ""}; this document is PO{" "}
        <strong>{d.number}</strong> dated {fmtDate(d.date)}.
      </p>
      <div className="bd-actions">
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={working}
          onClick={() => conflict.retry({ syncHeader: "true" })}
        >
          Use the document's PO on the order
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onCancel}
        >
          Fix what I typed
        </button>
      </div>
    </div>
  );
}
