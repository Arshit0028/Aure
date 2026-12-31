import { useEffect, useRef, useState } from "react";
import { useResource } from "../../api/hooks.js";
import { downloadXlsx } from "../../lib/downloadXlsx.js";
import { useToast } from "../../context/ToastContext.jsx";

export default function DesignDraft({ product, close }) {
  const dialog = useRef(null);
  const toast = useToast();
  const [index, select] = useState(0);
  const [flagged, setFlagged] = useState(false);
  const url = "/product-catalog/design-drafts/" + product._id;
  const { data, loading, error } = useResource(url);
  const draft = data?.[index];
  const candidates = new Map((draft?.links || []).map(link => [link.row, link.sku]));
  useEffect(() => { dialog.current.showModal(); }, []);
  const download = async () => {
    try { await downloadXlsx(url + "?exportId=" + encodeURIComponent(draft._id)); }
    catch (e) { toast.error(e.message || "Could not export the design draft."); }
  };
  return (
    <dialog ref={dialog} aria-labelledby="trf-title" onClose={close}
      style={{ width: "min(950px,94vw)", maxHeight: "90vh", border: 0, borderRadius: 14, background: "var(--surface, white)", color: "var(--text, #182036)" }}>
      <button className="btn btn--sm" style={{ float: "right" }} onClick={() => dialog.current.close()}>Close</button>
      <h3 id="trf-title">Design review · {product.sku}</h3>
      <p>{product.name}</p>
      <p>For review only. Resolve the specifications, units and quantities before importing the checked Materials sheet in the BOM editor.</p>
      {loading && <p>Loading design drafts…</p>}
      {!loading && !draft && <p role="alert">{error?.message || "No draft available for this product."}</p>}
      {draft && <>
        {data.length > 1 && <select aria-label="Variant" value={index} onChange={e => select(Number(e.target.value))}>
          {data.map((d, i) => <option key={d._id} value={i}>{d.variant}</option>)}
        </select>}
        <p><strong>{draft.variant}</strong> · {draft.source}</p>
        {draft.warning && <p role="alert"><strong>{draft.warning}</strong></p>}
        <button className="btn btn--sm btn--primary" onClick={download}>Download review workbook</button>{" "}
        <label><input type="checkbox" checked={flagged} onChange={e => setFlagged(e.target.checked)} /> Only flagged rows ({draft.rows.filter(r => r[5]).length} of {draft.rows.length})</label>
        <div style={{ overflow: "auto", maxHeight: "48vh", marginTop: 12 }}>
          <table className="table">
            <thead><tr><th>Row</th><th>Section</th><th>Material</th><th>Candidate SKU</th><th>Qty</th><th>Unit</th><th>Review</th></tr></thead>
            <tbody>{draft.rows.filter(r => !flagged || r[5]).map(([row, section, name, qty, unit, note]) => (
              <tr key={row}><td>{row}</td><td>{section}</td><td>{name || "Missing name"}</td><td>{candidates.get(row) || "Unmapped"}</td><td>{qty ?? "—"}</td><td>{unit}</td><td>{note}</td></tr>
            ))}</tbody>
          </table>
        </div>
      </>}
    </dialog>
  );
}
