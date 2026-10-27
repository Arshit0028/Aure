import { useState } from "react";
import { Link } from "react-router-dom";
import { Download, Eye } from "lucide-react";
import { Panel, fmtDate } from "../../components/primitives.jsx";
import { ApprovalBadge } from "../../components/BusinessDocuments.jsx";
import { downloadDocument, openDocument } from "../../api/businessDocumentsApi.js";

/** "PO", "GTP", "Drawing" … for the sales order's customer documents. */
export const DOC_SHORT = { CUSTOMER_PO: "PO", PO_AMENDMENT: "PO amendment", LOI: "Letter of intent", GTP: "GTP", DRAWING: "Drawing", SPECIFICATION: "Specification", DATASHEET: "Datasheet" };
const WORD = { REVIEWING: "reviewing", APPROVED: "approved", NOT_APPROVED: "not approved" };

/** "Goes with: GTP approved · Drawing reviewing" — what a handover to Design sends. */
export function handoverIntro(docs = []) {
  const missing = ["GTP", "DRAWING"].filter((k) => !docs.some((d) => d.docType === k)).map((k) => DOC_SHORT[k]);
  const list = docs.map((d) => `${DOC_SHORT[d.docType] || d.docType}${d.approval?.status ? ` (${WORD[d.approval.status]})` : ""}`).join(" · ");
  return `Goes to Design with: ${list || "no documents on the order yet"}.${missing.length ? ` Not attached: ${missing.join(", ")} — attach them on the sales order (Customer documents) if the customer has sent them.` : ""}`;
}

/** The order's PO and technical documents, with the customer's approval: what Design works from. */
export default function OrderDocuments({ docs = [], orderId, handedOver, title = "Customer documents" }) {
  const [busy, setBusy] = useState(null);
  const fileAction = async (d, how) => {
    setBusy(`${how}:${d._id}`);
    try { await (how === "view" ? openDocument(d) : downloadDocument(d)); } finally { setBusy(null); }
  };
  return (
    <Panel title={title}>
      {!docs.length ? <p className="o2c-muted o2c-small">No PO, GTP or drawing on the order yet. Sales attaches them on the sales order (Customer documents).</p> : (
        <ul className="o2c-list">
          {docs.map((d) => (
            <li key={d._id}>
              <div className="o2c-list__head">
                <b>{DOC_SHORT[d.docType] || d.docType}{d.version > 1 ? ` v${d.version}` : ""}</b>
                {d.approval?.status && <ApprovalBadge status={d.approval.status} />}
                <span className="o2c-doc-tools">
                  {d.file?.previewable && <button type="button" className="btn btn--ghost btn--sm" title="View" aria-label={`View ${d.title}`} disabled={busy === `view:${d._id}`} onClick={() => fileAction(d, "view")}><Eye size={14} /></button>}
                  <button type="button" className="btn btn--ghost btn--sm" title="Download" aria-label={`Download ${d.title}`} disabled={busy === `download:${d._id}`} onClick={() => fileAction(d, "download")}><Download size={14} /></button>
                </span>
              </div>
              <div className="o2c-muted o2c-small">{d.title}{d.reference ? ` · No. ${d.reference}` : ""}{d.approval?.remark && d.approval.remark !== "Attached" ? ` — ${d.approval.remark}` : ""}</div>
            </li>
          ))}
        </ul>
      )}
      {handedOver?.at && <p className="o2c-muted o2c-small">Handed to Design on {fmtDate(handedOver.at)} with {(handedOver.documents || []).length ? handedOver.documents.map((d) => `${DOC_SHORT[d.docType] || d.docType}${d.approvalStatus ? ` (${WORD[d.approvalStatus]})` : ""}`).join(", ") : "no documents recorded"}.</p>}
      {orderId && <Link className="o2c-small" to={`/sales/orders/${orderId}`}>All documents on the sales order</Link>}
    </Panel>
  );
}
