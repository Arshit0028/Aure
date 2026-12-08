import { useEffect, useRef, useState } from "react";
import { Download, Lock } from "lucide-react";
import { quotationsApi } from "../../api/salesApi.js";
import { deliver } from "../../lib/secureDownloads.js";
import { ErrorNote, Skeleton } from "./primitives.jsx";

/**
 * Download a quotation, choosing its pages (round 100).
 *
 * Lists the pages the PDF can carry — cover, about us, commercial offer, terms, technical, each
 * bill of material on the panel layout, each attached annexure, closing — each with a checkbox.
 * The commercial offer (the offer summary on the panel layout) is compulsory: it is ticked and
 * cannot be cleared, and the server adds it to any download whatever is asked.
 */
export default function PdfPagesDialog({ open, quotation, onClose }) {
  const [data, setData] = useState(null);
  const [chosen, setChosen] = useState(new Set());
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [currentLayout,setCurrentLayout]=useState(false);
  /* The parent may pass a new onClose each render; the list is fetched once per opening. */
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open || !quotation?._id) return undefined;
    let live = true;
    setData(null); setError(null); setCurrentLayout(false);
    quotationsApi.pdfPages(quotation._id)
      .then((res) => { if (!live) return; setData(res.data); setChosen(new Set((res.data?.pages || []).map((p) => p.key))); })
      .catch((e) => { if (live) setError(e); });
    const onKey = (e) => { if (e.key === "Escape") closeRef.current?.(); };
    window.addEventListener("keydown", onKey);
    return () => { live = false; window.removeEventListener("keydown", onKey); };
  }, [open, quotation?._id]);

  if (!open) return null;
  const pages = data?.pages || [];
  const optional = pages.filter((p) => !p.required);
  const toggle = (key) => setChosen((c) => { const n = new Set(c); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const all = pages.length > 0 && pages.every((p) => chosen.has(p.key));
  /* Fetched with the signed-in user's token (lib/secureDownloads.js) and saved with the server's
     file name; a failure is reported by the same helper. */
  const download = async () => {
    const keys = pages.filter((p) => p.required || chosen.has(p.key)).map((p) => p.key);
    const url = new URL(`/api/sales/quotations/${quotation._id}/pdf`, window.location.origin);
    url.searchParams.set("download", "true");
    if (!all) url.searchParams.set("pages", keys.join(","));
    if(currentLayout)url.searchParams.set("layout","current");
    setBusy(true);
    try { await deliver(url, { download: true }); } finally { setBusy(false); onClose(); }
  };

  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className="s-modal pdp" role="dialog" aria-modal="true" aria-labelledby="pdp-title" onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title" id="pdp-title">Download {quotation?.number}</h3>
        <p className="s-muted pdp__sub">
          {data ? (data.format === "PANEL" ? "HT / LT panel layout" : "Standard layout") : "Reading the pages…"} — tick the pages to include.
        </p>
        {quotation?.isLocked&&<label style={{display:"flex",alignItems:"flex-start",gap:8,margin:"12px 0"}}><input type="checkbox" checked={currentLayout} onChange={e=>setCurrentLayout(e.target.checked)} disabled={busy}/><span>Use current NEMR letterhead and layout<br/><small className="s-muted">Creates a marked reformatted copy. The original issued PDF remains unchanged.</small></span></label>}
        <ErrorNote error={error} />
        {!data && !error ? <Skeleton rows={4} /> : (
          <>
            {optional.length > 1 && (
              <div className="pdp__bulk">
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setChosen(new Set(pages.map((p) => p.key)))}>Select all</button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setChosen(new Set(pages.filter((p) => p.required).map((p) => p.key)))}>Only the compulsory</button>
              </div>
            )}
            <ul className="pdp__list">
              {pages.map((p) => (
                <li key={p.key}>
                  <label className={`pdp__item${p.required ? " is-required" : ""}`}>
                    <input type="checkbox" checked={p.required || chosen.has(p.key)} disabled={p.required} onChange={() => toggle(p.key)} />
                    <span className="pdp__title">{p.title}</span>
                    {p.required && <span className="pdp__lock"><Lock size={11} aria-hidden="true" /> Compulsory</span>}
                    {!p.required && p.kind === "attachment" && <span className="pdp__kind">attached file</span>}
                    {!p.required && (p.kind === "sheet" || p.kind === "pdf") && <span className="pdp__kind">annexure</span>}
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="s-modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn--primary" disabled={!data || busy} onClick={download}>
            <Download size={14} /> {busy ? "Preparing the PDF…" : all ? "Download all pages" : `Download selected (${pages.filter((p) => p.required || chosen.has(p.key)).length} of ${pages.length})`}
          </button>
        </div>
      </div>
    </div>
  );
}
