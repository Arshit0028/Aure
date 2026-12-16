import { useState } from "react";
import ItemSearch from "../../components/ItemSearch.jsx";
import { checkReview, material, reviewRows } from "../../lib/bomImportReview.js";
import "../../styles/bom-import-review.css";

export default function BomImportReview({ preview, product, busy, onCancel, onApply, onSheet, onMap }) {
  const [rows,setRows]=useState(()=>reviewRows(preview.lines || []));
  const [confirmed,setConfirmed]=useState(false);
  const [skipsConfirmed,setSkipsConfirmed]=useState(false);
  const [onlyProblems,setOnlyProblems]=useState(true);
  const [query,setQuery]=useState("");
  const [page,setPage]=useState(0);
  const { errors, components, merged }=checkReview(rows,product?._id);
  const count=Object.keys(errors).length;
  const filtered=rows.filter(r=>(!onlyProblems||errors[r.row])&&[r.rawName,r.rawSku,r.item?.sku,r.item?.name,r.row].some(v=>String(v??"").toLowerCase().includes(query.toLowerCase())));
  const size=12,pages=Math.max(1,Math.ceil(filtered.length/size)),current=Math.min(page,pages-1);
  const ready=rows.length-count;
  const skipped=preview.skipped||[];
  const patch=(row,change)=>setRows(old=>old.map(r=>r.row===row?{...r,...change}:r));
  const pick=(row,item)=>patch(row,{item:material(item),manual:true,confirmed:false});
  const sourceSku=preview.template?.productSku||preview.file?.productSku;
  const sourceTitle=preview.file?.sourceTitle;
  const mismatch=Boolean(sourceSku && sourceSku!==String(product?.sku||"").toUpperCase());
  return <section className="bir" aria-label="Review BOM import">
    <header className="bir-header">
      <div><h3>Review and import materials</h3><p>{preview.file?.sheet || "BOM"} · {rows.length} source rows · {product?.sku || "Select product"}</p></div>
      <div className="bir-controls">{!preview.template && <button type="button" className="btn btn--sm" disabled={busy} onClick={onMap}>Map columns</button>}<button type="button" className="btn btn--ghost" onClick={onCancel}>Cancel import</button></div>
    </header>
    <div className="bir-stats">
      <span><b>{rows.length}</b> source rows</span><span className={count?"bir-stat-warn":"bir-stat-ok"}><b>{count}</b> need attention</span><span className="bir-stat-ok"><b>{ready}</b> matched rows</span><span><b>{merged}</b> combined</span>
    </div>
    {(preview.sheetNames||preview.file?.sheetNames||[]).length>1 && <label className="bir-field">Excel sheet<select className="input" disabled={busy} value={preview.file?.sheet||""} onChange={e=>onSheet(e.target.value)}>{(preview.sheetNames||preview.file?.sheetNames||[]).map(s=><option key={s}>{s}</option>)}</select></label>}
    <div className="bir-progress" role="status"><progress max={Math.max(1,rows.length)} value={ready}/><strong>{ready} of {rows.length} verified</strong></div><p>Only existing Item Master materials can be loaded. Review incomplete matches; compatible repeated lines combine without creating duplicates.</p>
    {sourceTitle&&<div className="bir-skipped"><strong>Workbook product:</strong> {sourceTitle}<br/><strong>Selected ERP product:</strong> {product?.name||"Not selected"} · {product?.sku||""}</div>}
    {mismatch && <p className="bir-error" role="alert">File belongs to {sourceSku}, not {product?.sku}. Select the correct product or another workbook.</p>}
    <label className="bir-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} /> I confirm the product, winding/variant and quantities per makes quantity ({preview.template?.makes||"current BOM output"}).</label>
    {skipped.length>0 && <details className="bir-skipped"><summary>{skipped.length} non-component or zero-quantity rows excluded</summary>
      <ul>{skipped.map((s,i)=><li key={i}>Row {s.row}: {s.text} — {s.reason}</li>)}</ul>
      <label className="bir-check"><input type="checkbox" checked={skipsConfirmed} onChange={e=>setSkipsConfirmed(e.target.checked)} /> I reviewed every excluded row; none is a required material.</label>
    </details>}
    <div className="bir-controls"><button type="button" className="btn btn--sm" onClick={()=>{setOnlyProblems(v=>!v);setPage(0);}}>{onlyProblems?"Show all rows":"Show only rows needing attention"}</button><input className="input bir-search" aria-label="Search source rows or item codes" placeholder="Search items or row numbers" value={query} onChange={e=>{setQuery(e.target.value);setPage(0);}}/><span>{filtered.length} matching rows</span></div>
    <div className="bir-rows">{filtered.slice(current*size,(current+1)*size).map(r=><article className="bir-row" key={r.row}>
      <div className="bir-source"><b>Row {r.row} · {r.rawName||r.rawSku||"Missing material"}</b><span>{r.rawSku||"No source code"} · Qty {r.originalQty??"—"} {r.originalUnit||"unit unspecified"} · Rate {r.originalRate??"—"}</span>
      {r.item && <span className="bir-match">{r.item.sku} — {r.item.name} · {r.item.uom||"no unit"}{r.item.standardCost!=null?" · Master ₹"+r.item.standardCost:""}</span>}
      {!!r.candidates?.length && <div className="bir-candidates">{[...r.candidates].sort((a,b)=>Number(b.uom===r.originalUnit)-Number(a.uom===r.originalUnit)).map(c=><button type="button" className="btn btn--sm" key={c._id} onClick={()=>pick(r.row,c)}>{c.sku} · {c.name} · {c.uom||"—"}{c.uom===r.originalUnit?" — same unit":""}</button>)}</div>}
      <ItemSearch placeholder="Search existing item code or name…" onPick={i=>pick(r.row,i)} /></div>
      <div className="bir-values">
        <label>Stock quantity<input className="input" inputMode="decimal" value={r.quantity} onChange={e=>patch(r.row,{quantity:e.target.value,confirmed:false})}/></label>
        <label>Rate (₹/{r.item?.uom||"unit"})<input className="input" inputMode="decimal" placeholder="Master cost" value={r.rate} onChange={e=>patch(r.row,{rate:e.target.value,confirmed:false})}/></label>
        <label>Scrap %<input className="input" inputMode="decimal" value={r.scrapPct} onChange={e=>patch(r.row,{scrapPct:e.target.value,confirmed:false})}/></label>
      </div>
      <div className="bir-issue">{errors[r.row]?.map(e=><span key={e}>{e}</span>)}{r.item && <label className="bir-check"><input type="checkbox" checked={r.confirmed} onChange={e=>patch(r.row,{confirmed:e.target.checked})}/> Confirm mapping and stock-unit quantity/rate</label>}</div>
    </article>)}</div>
    {pages>1&&<div className="bir-controls"><button type="button" className="btn btn--sm" disabled={!current} onClick={()=>setPage(current-1)}>Previous</button><span>Page {current+1} of {pages}</span><button type="button" className="btn btn--sm" disabled={current===pages-1} onClick={()=>setPage(current+1)}>Next</button></div>}
    <footer className="bir-footer"><span>{count?count+" row(s) need review. Existing BOM is unchanged.":components.length+" unique materials ready to load."}</span><button type="button" className="btn btn--primary" disabled={busy||!product||mismatch||!confirmed||!!count||!components.length||!!skipped.length&&!skipsConfirmed} onClick={()=>onApply(components)}>Load {components.length} materials</button></footer>
  </section>;
}
