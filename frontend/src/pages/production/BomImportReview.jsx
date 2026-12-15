import { useState } from "react";
import ItemSearch from "../../components/ItemSearch.jsx";
import { checkReview, material, reviewRows } from "../../lib/bomImportReview.js";
import "../../styles/bom-import-review.css";

export default function BomImportReview({ preview, product, busy, onCancel, onApply, onSheet, onMap }) {
  const [rows,setRows]=useState(()=>reviewRows(preview.lines || []));
  const [confirmed,setConfirmed]=useState(false);
  const [skipsConfirmed,setSkipsConfirmed]=useState(false);
  const [onlyProblems,setOnlyProblems]=useState(true);
  const { errors, components, merged }=checkReview(rows,product?._id);
  const count=Object.keys(errors).length;
  const skipped=preview.skipped||[];
  const patch=(row,change)=>setRows(old=>old.map(r=>r.row===row?{...r,...change}:r));
  const pick=(row,item)=>patch(row,{item:material(item),manual:true,confirmed:false});
  const sourceSku=preview.template?.productSku||preview.file?.productSku;
  const mismatch=Boolean(sourceSku && sourceSku!==String(product?.sku||"").toUpperCase());
  return <section className="bir" aria-label="Review BOM import">
    <header className="bir-header">
      <div><h3>Review Excel materials</h3><p>{preview.file?.sheet || "BOM"} · {rows.length} source rows · {product?.sku || "Select product"}</p></div>
      <div className="bir-controls">{!preview.template && <button type="button" className="btn btn--sm" disabled={busy} onClick={onMap}>Map columns</button>}<button type="button" className="btn btn--ghost" onClick={onCancel}>Cancel import</button></div>
    </header>
    <div className="bir-stats">
      <span><b>{rows.length}</b> source rows</span><span><b>{count}</b> need attention</span><span><b>{components.length}</b> unique materials</span><span><b>{merged}</b> combined</span>
    </div>
    {preview.sheetNames?.length>1 && <label className="bir-field">Excel sheet<select className="input" disabled={busy} value={preview.file?.sheet||""} onChange={e=>onSheet(e.target.value)}>{preview.sheetNames.map(s=><option key={s}>{s}</option>)}</select></label>}
    <p>Match against the existing Item Master. Choose the exact specification and enter quantity and rate in its stock unit. Compatible repeated rows are combined; conflicting rates or scrap percentages must be corrected first.</p>
    {mismatch && <p className="bir-error" role="alert">File belongs to {sourceSku}, not {product?.sku}. Select the correct product or another workbook.</p>}
    <label className="bir-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} /> I confirm the product, winding/variant and quantities per makes quantity ({preview.template?.makes||"current BOM output"}).</label>
    {skipped.length>0 && <details className="bir-skipped"><summary>{skipped.length} non-component or zero-quantity rows excluded</summary>
      <ul>{skipped.map((s,i)=><li key={i}>Row {s.row}: {s.text} — {s.reason}</li>)}</ul>
      <label className="bir-check"><input type="checkbox" checked={skipsConfirmed} onChange={e=>setSkipsConfirmed(e.target.checked)} /> I reviewed every excluded row; none is a required material.</label>
    </details>}
    <div className="bir-controls"><button type="button" className="btn btn--sm" onClick={()=>setOnlyProblems(v=>!v)}>{onlyProblems?"Show all rows":"Show only rows needing attention"}</button><span>{onlyProblems?count:rows.length} rows shown</span></div>
    <div className="bir-rows">{rows.filter(r=>!onlyProblems||errors[r.row]).map(r=><article className="bir-row" key={r.row}>
      <div className="bir-source"><b>Row {r.row} · {r.rawName||r.rawSku||"Missing material"}</b><span>{r.rawSku||"No source code"} · Qty {r.originalQty??"—"} {r.originalUnit||"unit unspecified"} · Rate {r.originalRate??"—"}</span>
      {r.item && <span className="bir-match">{r.item.sku} — {r.item.name} · {r.item.uom||"no unit"}{r.item.standardCost!=null?" · Master ₹"+r.item.standardCost:""}</span>}
      {!!r.candidates?.length && <div className="bir-candidates">{r.candidates.map(c=><button type="button" className="btn btn--sm" key={c._id} onClick={()=>pick(r.row,c)}>{c.sku} · {c.name} · {c.uom||"—"}</button>)}</div>}
      <ItemSearch placeholder="Search existing item code or name…" onPick={i=>pick(r.row,i)} /></div>
      <div className="bir-values">
        <label>Stock quantity<input className="input" inputMode="decimal" value={r.quantity} onChange={e=>patch(r.row,{quantity:e.target.value,confirmed:false})}/></label>
        <label>Rate (₹/{r.item?.uom||"unit"})<input className="input" inputMode="decimal" placeholder="Master cost" value={r.rate} onChange={e=>patch(r.row,{rate:e.target.value,confirmed:false})}/></label>
        <label>Scrap %<input className="input" inputMode="decimal" value={r.scrapPct} onChange={e=>patch(r.row,{scrapPct:e.target.value,confirmed:false})}/></label>
      </div>
      <div className="bir-issue">{errors[r.row]?.map(e=><span key={e}>{e}</span>)}{r.item && <label className="bir-check"><input type="checkbox" checked={r.confirmed} onChange={e=>patch(r.row,{confirmed:e.target.checked})}/> Confirm mapping and stock-unit quantity/rate</label>}</div>
    </article>)}</div>
    <footer className="bir-footer"><span>{count?count+" row(s) need review. Existing BOM is unchanged.":components.length+" unique materials ready to load."}</span><button type="button" className="btn btn--primary" disabled={busy||!product||mismatch||!confirmed||!!count||!components.length||!!skipped.length&&!skipsConfirmed} onClick={()=>onApply(components)}>Load reviewed BOM</button></footer>
  </section>;
}
