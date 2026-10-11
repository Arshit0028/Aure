import { useRef } from "react";
import { FileText, Upload, X } from "lucide-react";
import { businessDocumentsApi, errorOf, leaveFlash } from "../api/businessDocumentsApi.js";
import "../styles/business-documents.css";

/**
 * The customer's PO file on the "Punch a sales order" form.
 *
 * The order does not exist until it is saved, so the file is held here and
 * uploaded straight after the order is created (uploadCustomerPo below),
 * using the PO number and date typed on the form. If that upload is refused
 * (say, the PO number is already on another order), the order is still saved
 * as a draft and its page shows why, with the way to resolve it.
 */

const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.docx,.xlsx,.eml";
export const PO_MAX_MB = 25;
const fmtSize = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** null when acceptable, else the reason. */
export function poFileProblem(file) {
  if (!file) return null;
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] || "").toLowerCase();
  if (!ACCEPT.split(",").includes(`.${ext}`)) return `${file.name}: attach the PO as PDF, a scan (JPEG/PNG/TIFF), Word, Excel or the .eml it came in.`;
  if (file.size > PO_MAX_MB * 1024 * 1024) return `${file.name} is ${fmtSize(file.size)}; the limit is ${PO_MAX_MB} MB.`;
  return null;
}

export default function CustomerPoPicker({ file, onChange, poNumber, poDate }) {
  const input = useRef(null);
  const problem = poFileProblem(file);
  const missing = file && (!String(poNumber || "").trim() || !poDate);
  return (
    <div className="bd-po-picker">
      <span className="bd-po-picker__label">Customer PO document</span>
      <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { onChange(e.target.files?.[0] || null); e.target.value = ""; }} />
      {file ? (
        <div className="bd-drop__file">
          <FileText size={16} aria-hidden="true" /> <span>{file.name}, {fmtSize(file.size)}</span>
          <button type="button" className="btn btn--ghost btn--sm" aria-label="Remove the PO file" onClick={() => onChange(null)}><X size={14} /></button>
        </div>
      ) : (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => input.current?.click()}><Upload size={14} /> Attach the PO</button>
      )}
      {problem && <div className="dc-error" role="alert">{problem}</div>}
      {!problem && missing && <div className="bd-doc__note bd-doc__note--warn">Enter the PO number and PO date above; they are recorded with the file.</div>}
      {!file && <div className="bd-drop__hint">Needed before the order can be confirmed. You can also attach it later on the order.</div>}
    </div>
  );
}

/**
 * Uploads the PO to a just-created order. Resolves to null on success, or to
 * a message saying what to do on the order page.
 */
export async function uploadCustomerPo({ orderId, file, poNumber, poDate }) {
  try {
    await businessDocumentsApi.upload("SalesOrder", orderId, file, {
      docType: "CUSTOMER_PO",
      reference: String(poNumber || "").trim(),
      documentDate: String(poDate || "").slice(0, 10),
    });
    return null;
  } catch (err) {
    const e = await errorOf(err);
    const message = `The order was saved, but the PO file was not attached: ${e.message}`;
    leaveFlash(orderId, message); // shown on the order's document panel
    return message;
  }
}
