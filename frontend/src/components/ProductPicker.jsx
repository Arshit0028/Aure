import { useEffect, useRef, useState } from "react";
import { ImageIcon, Search, X } from "lucide-react";
import { api } from "../api/client.js";
import ItemCell from "./ItemCell.jsx";
import { BOM_STATUSES, BomStatusPill, bomStateDetail } from "./BomStatus.jsx";
import "../styles/product-picker.css";

/**
 * Choosing a product for a quotation line the way the NEMR product list is
 * organised: Group → Product → Rating → Winding → Construction. The voltage ratio is written on
 * the quotation line itself (round 105), not chosen here.
 * Each list only offers what exists given the choices before it.
 *
 *   <ProductPicker value={line.productName} onPick={(p) => …} />
 *
 * `onPick` receives { _id, sku, name, specifications, sellingPrice, hsnSac,
 * uom, taxRate, specs, hasImage } — enough to fill the line.
 * Server: GET /api/product-catalog/filters (saleable, ACTIVE products only).
 */

const unwrap = (res) => { const b = res?.data; return b && typeof b === "object" && "data" in b && ("error" in b || "meta" in b) ? b.data : b; };
const inr = (v) => `₹${Number(v || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/**
 * scope="quote" (default): saleable, active products with prices.
 * scope="bom": every active product (and finished-goods item) with its BOM status —
 * Not created / Draft / Pending approval / Approved / Obsolete — and a filter by status.
 * `master` (with scope="bom"): Product Master products only — an inquiry line's product (round 67).
 */
export default function ProductPicker({ value, onPick, disabled, label = "Choose a product…", scope = "quote", master = false, heading = "Choose a product", autoOpen = false, trigger = true, onClose }) {
  const [open, setOpenState] = useState(autoOpen);
  /* `onClose` tells a caller that opened the picker itself (trigger={false}) that it was dismissed. */
  const setOpen = (v) => { setOpenState(v); if (!v) onClose?.(); };
  const [sel, setSel] = useState({});
  const [q, setQ] = useState("");
  const [bomStatus, setBomStatus] = useState("");
  const [state, setState] = useState({ loading: false, data: null, error: null });
  const seq = useRef(0);

  useEffect(() => {
    if (!open) return undefined;
    const my = ++seq.current;
    const t = setTimeout(async () => {
      setState((s) => ({ ...s, loading: true }));
      try {
        const data = unwrap(await api.get("/product-catalog/filters", { params: { ...sel, q: q || undefined, ...(scope === "bom" ? { for: "bom", bomStatus: bomStatus || undefined, master: master ? 1 : undefined } : {}) } }));
        if (my === seq.current) setState({ loading: false, data, error: null });
      } catch (err) {
        if (my === seq.current) setState({ loading: false, data: null, error: err?.response?.data?.error?.message || err.message });
      }
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [open, sel, q, bomStatus]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  /* Changing a filter clears the ones after it — they may no longer exist. */
  const choose = (key, val) => {
    const keys = (state.data?.facets || []).map((f) => f.key);
    const next = {};
    for (const k of keys) { if (k === key) break; if (sel[k]) next[k] = sel[k]; }
    if (val) next[key] = val;
    setSel(next);
  };

  const pick = (p) => { setOpenState(false); onPick?.(p); };
  const facets = state.data?.facets || [];
  const products = state.data?.products || [];

  return (
    <>
      {trigger && (
        <button type="button" className="pp-trigger" disabled={disabled} onClick={() => setOpen(true)} title={value || label}>
          <span>{value || label}</span><Search size={13} aria-hidden="true" />
        </button>
      )}
      {open && (
        <div className="pp-overlay" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="pp-dialog" role="dialog" aria-modal="true" aria-label={heading}>
            <div className="pp-head">
              <strong>{heading}</strong>
              <button type="button" className="pp-x" aria-label="Close" onClick={() => setOpen(false)}><X size={16} /></button>
            </div>
            <div className="pp-filters">
              <label className="pp-search"><Search size={14} aria-hidden="true" />
                <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Code or name" />
              </label>
              {facets.map((f) => (
                (f.values.length > 1 || sel[f.key]) && (
                  <label key={f.key} className="pp-facet"><span>{f.label}</span>
                    <select value={sel[f.key] || ""} onChange={(e) => choose(f.key, e.target.value)}>
                      <option value="">All ({f.values.reduce((s, v) => s + v.count, 0)})</option>
                      {f.values.map((v) => <option key={v.value} value={v.value}>{v.value} ({v.count})</option>)}
                    </select>
                  </label>
                )
              ))}
              {Object.keys(sel).length > 0 && <button type="button" className="pp-clear" onClick={() => setSel({})}>Clear filters</button>}
            </div>
            {scope === "bom" && state.data?.bomCounts && (
              <div className="pp-chips" role="group" aria-label="BOM status">
                <button type="button" className={`pp-chip${bomStatus ? "" : " is-on"}`} onClick={() => setBomStatus("")}>All <b>{state.data.all}</b></button>
                {BOM_STATUSES.map(([k, label]) => (
                  <button key={k} type="button" className={`pp-chip${bomStatus === k ? " is-on" : ""}`} onClick={() => setBomStatus(bomStatus === k ? "" : k)} disabled={!state.data.bomCounts[k] && bomStatus !== k}>
                    {label} <b>{state.data.bomCounts[k] || 0}</b>
                  </button>
                ))}
              </div>
            )}
            <div className="pp-results">
              {state.error && <div className="pp-error" role="alert">{state.error}</div>}
              {!state.error && state.data && <div className="pp-count">{state.data.total} product{state.data.total === 1 ? "" : "s"}{state.data.total > products.length ? ` — showing ${products.length}; narrow the filters` : ""}</div>}
              {state.data?.drafts > 0 && (
                <div className="pp-note" role="note">
                  {state.data.drafts} more product{state.data.drafts === 1 ? " is a draft" : "s are drafts"} in the Product Master and not offered here.
                  Make them quotable there (Product Master › choose the group › "Make … quotable").
                </div>
              )}
              <table className="pp-table">
                <thead><tr><th>Product</th><th>Specification</th>{scope === "bom" ? <th>BOM</th> : <th className="r">Price</th>}<th /></tr></thead>
                <tbody>
                  {products.map((p) => (
                    <tr key={p._id} onDoubleClick={() => pick(p)}>
                      <td><ItemCell name={p.name} sku={p.sku} />{p.hasImage && <ImageIcon size={12} className="pp-img" aria-label="has a photo" />}</td>
                      <td className="pp-muted">{Object.values(p.specs || {}).join(" · ")}</td>
                      {scope === "bom" ? (
                        <td>
                          <BomStatusPill state={p.bom} />
                          <div className="pp-muted">{bomStateDetail(p.bom)}</div>
                          {(p.isProduct === false || (p.isProduct && !p.isManufactured) || p.productStatus === "DRAFT") && (
                            <div className="pp-tags">
                              {p.isProduct === false && <span className="pp-tag">not on the Product Master</span>}
                              {p.isProduct && !p.isManufactured && <span className="pp-tag" title="Writing its BOM marks it 'Production builds'">Production builds: off</span>}
                              {p.isProduct && p.productStatus === "DRAFT" && <span className="pp-tag">product draft</span>}
                            </div>
                          )}
                        </td>
                      ) : (
                        <td className="r pp-mono">{p.sellingPrice ? inr(p.sellingPrice) : <span className="pp-muted">price on request</span>}</td>
                      )}
                      <td className="r"><button type="button" className="btn btn--primary btn--sm" onClick={() => pick(p)}>Use</button></td>
                    </tr>
                  ))}
                  {!state.loading && state.data && !products.length && <tr><td colSpan={4} className="pp-muted">{bomStatus ? "No product has that BOM status with these filters." : "Nothing matches. Clear a filter."}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
