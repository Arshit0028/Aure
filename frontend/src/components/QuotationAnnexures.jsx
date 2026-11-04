import { useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Paperclip, FileText, Sheet, ArrowUp, ArrowDown, Trash2, Lock, Download, Eye } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { deliver } from "../lib/secureDownloads.js";
import "../styles/document-centre.css";

/**
 * Annexures attached to a quotation — PDF or Excel files printed into the
 * quotation PDF after Annexure C (Excel as tables in the quotation's style,
 * PDF pages merged in and numbered with the rest).
 *
 * Order here is the order in the document. Once the quotation has been sent
 * the list is frozen; a revision is the way to change it.
 */

const ACCEPT = ".pdf,.xlsx,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round((n || 0) / 1024)} KB`);
const errorText = (err) => err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || "That did not work.";
const LETTERS = "DEFGHIJKLMNOPQRSTUVWXYZ";

export default function QuotationAnnexures({ quotationId: idProp }) {
  const params = useParams();
  const id = idProp || params.id;
  const { can } = useAuth();
  const mayEdit = can("sales.update", "sales.create");
  const { data, reload } = useResource(id ? `/sales/quotations/${id}/annexures` : null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState({});
  const input = useRef(null);

  if (!id) return null;
  const locked = Boolean(data?.quotation?.locked);
  const list = data?.annexures || [];

  const run = async (key, fn) => {
    setBusy(key); setError(null);
    try { await fn(); reload(); } catch (err) { setError(errorText(err)); } finally { setBusy(null); }
  };

  const upload = (file) => run("upload", async () => {
    if (!file) return;
    if (!/\.(pdf|xlsx)$/i.test(file.name)) throw new Error("Attach a PDF or an Excel .xlsx file. Save older .xls files as .xlsx first.");
    if (file.size > 15 * 1024 * 1024) throw new Error("Annexures are limited to 15 MB.");
    const fd = new FormData();
    fd.append("file", file);
    fd.append("title", title.trim() || file.name.replace(/\.(pdf|xlsx)$/i, ""));
    await api.post(`/sales/quotations/${id}/annexures`, fd, { headers: { "Content-Type": "multipart/form-data" } });
    setTitle("");
  }).finally(() => { if (input.current) input.current.value = ""; });

  const pdfUrl = (download) => new URL(`/api/sales/quotations/${id}/pdf${download ? "?download=true" : ""}`, window.location.origin);

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card__head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong><Paperclip size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />Annexures in the quotation PDF</strong>
        <span style={{ display: "flex", gap: 6 }}>
          <button className="btn btn--ghost btn--sm" onClick={() => deliver(pdfUrl(false), { win: window.open("", "_blank") })}><Eye size={13} /> Preview PDF</button>
          <button className="btn btn--ghost btn--sm" onClick={() => deliver(pdfUrl(true), { download: true })}><Download size={13} /> Download PDF</button>
        </span>
      </div>
      <div className="card__body dc-panel">
        <div className="dc-step__meta">
          A, B and C are built from the quotation (commercials, terms, specifications). Files attached here follow as D, E, … —
          Excel sheets are drawn as tables in the quotation's style; PDF pages are merged in, labelled and page-numbered.
        </div>

        {locked && (
          <div className="dc-note"><Lock size={13} style={{ verticalAlign: "-2px" }} /> {data.quotation.number} {data.quotation.status === "PARTIALLY_ORDERED" ? "is partly ordered" : `has been ${String(data.quotation.status).toLowerCase().replace(/_/g, " ")}`} — its annexures are frozen{data.quotation.status === "PARTIALLY_ORDERED" ? " (the orders carry them)" : ". Create a revision to change them"}.</div>
        )}

        {list.length > 0 && (
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
            {list.map((a, i) => (
              <li key={a._id} className="dc-step" style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px" }}>
                <span className="dc-badge" title="Annexure letter in the PDF">{LETTERS[i] || i + 4}</span>
                {a.kind === "pdf" ? <FileText size={15} /> : <Sheet size={15} />}
                <div style={{ flex: 1, minWidth: 0 }}>
                  {editing[a._id] !== undefined ? (
                    <input autoFocus value={editing[a._id]} style={{ width: "100%" }}
                      onChange={(e) => setEditing((x) => ({ ...x, [a._id]: e.target.value }))}
                      onBlur={() => run(a._id, async () => {
                        const t = editing[a._id];
                        setEditing((x) => { const n = { ...x }; delete n[a._id]; return n; });
                        if (t.trim() && t.trim() !== a.title) await api.patch(`/sales/quotations/${id}/annexures/${a._id}`, { title: t });
                      })}
                      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                  ) : (
                    <strong style={{ cursor: !locked && mayEdit ? "text" : "default" }} title={!locked && mayEdit ? "Click to rename" : undefined}
                      onClick={() => !locked && mayEdit && setEditing((x) => ({ ...x, [a._id]: a.title }))}>{a.title}</strong>
                  )}
                  <div className="dc-step__meta">
                    {a.fileName} · {kb(a.size)}{a.pageCount ? ` · ${a.pageCount} page${a.pageCount === 1 ? "" : "s"}` : ""}{a.sheetNames?.length ? ` · ${a.sheetNames.join(", ")}` : ""}
                  </div>
                </div>
                <button className="btn btn--ghost btn--sm" title="Download the attached file"
                  onClick={() => deliver(new URL(`/api/sales/quotations/${id}/annexures/${a._id}/file`, window.location.origin), { download: true })}>
                  <Download size={12} />
                </button>
                {!locked && mayEdit && (
                  <>
                    <button className="btn btn--ghost btn--sm" disabled={i === 0 || busy === a._id} aria-label="Move up"
                      onClick={() => run(a._id, () => api.patch(`/sales/quotations/${id}/annexures/${a._id}`, { order: i - 1 }))}><ArrowUp size={12} /></button>
                    <button className="btn btn--ghost btn--sm" disabled={i === list.length - 1 || busy === a._id} aria-label="Move down"
                      onClick={() => run(a._id, () => api.patch(`/sales/quotations/${id}/annexures/${a._id}`, { order: i + 1 }))}><ArrowDown size={12} /></button>
                    <button className="btn btn--ghost btn--sm" disabled={busy === a._id} aria-label="Remove"
                      onClick={() => run(a._id, () => api.delete(`/sales/quotations/${id}/annexures/${a._id}`))}><Trash2 size={12} /></button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}

        {!locked && mayEdit && (
          <div className="dc-grid" style={{ alignItems: "end" }}>
            <label className="dc-field">
              <span>Title in the quotation</span>
              <input value={title} placeholder="e.g. Guaranteed Technical Particulars" onChange={(e) => setTitle(e.target.value)} />
              <small>Leave blank to use the file name.</small>
            </label>
            <div>
              <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => upload(e.target.files?.[0])} />
              <button className="btn btn--primary" disabled={busy === "upload"} onClick={() => input.current?.click()}>
                <Paperclip size={14} /> {busy === "upload" ? "Attaching…" : "Attach PDF or Excel"}
              </button>
              <div className="dc-step__meta" style={{ marginTop: 4 }}>PDF or .xlsx, up to 15 MB, at most 10 per quotation.</div>
            </div>
          </div>
        )}

        {error && <div className="dc-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}
