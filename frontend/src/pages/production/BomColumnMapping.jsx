import { useState } from "react";
import "../../styles/bom-import-review.css";
const fields=[["sku","Item code"],["name","Item name"],["name2","Specification / description (optional)"],["quantity","Quantity"],["uom","Unit"],["rate","Unit rate (not total)"],["scrapPct","Scrap %"],["remarks","Remarks"]];
export default function BomColumnMapping({layout,busy,onSheet,onCancel,onApply}){
  const [start,setStart]=useState(String(layout.suggested?.startRow??Math.min(layout.firstRow+1,layout.lastRow)));
  const [end,setEnd]=useState(String(layout.suggested?.endRow??layout.lastRow));
  const [columns,setColumns]=useState(layout.suggested?.columns||{});
  const [confirmed,setConfirmed]=useState(false);
  const values=Object.values(columns).filter(Boolean);
  const valid=(columns.sku||columns.name)&&columns.quantity&&new Set(values).size===values.length&&Number.isInteger(Number(start))&&Number.isInteger(Number(end))&&Number(start)>=layout.firstRow&&Number(end)<=layout.lastRow&&Number(end)>=Number(start)&&Number(end)-Number(start)<5000;
  return <section className="bir" aria-label="Map Excel columns">
    <header className="bir-header"><div><h3>Read your Excel workbook</h3><p>{layout.suggested?"We detected likely material columns. Verify them before matching.":"Choose the material columns using the preview below."}</p></div><button type="button" className="btn btn--ghost" onClick={onCancel}>Cancel</button></header>
    <label className="bir-field">Worksheet<select className="input" disabled={busy} value={layout.sheet} onChange={e=>onSheet(e.target.value)}>{layout.sheetNames.map(s=><option key={s}>{s}</option>)}</select></label>
    <div className="bir-values" style={{margin:"12px 0"}}><label>First material row<input className="input" type="number" min={layout.firstRow} max={layout.lastRow} value={start} onChange={e=>{setStart(e.target.value);setConfirmed(false);}}/></label><label>Last material row<input className="input" type="number" min={layout.firstRow} max={layout.lastRow} value={end} onChange={e=>{setEnd(e.target.value);setConfirmed(false);}}/></label></div>
    <p>Select only material rows; exclude titles, totals, labour and reference tables. Sample shows the first 30 populated-range rows.</p>
    <details className="bir-skipped"><summary>View worksheet preview</summary><div style={{overflow:"auto",maxHeight:240}}><table className="grid-table"><thead><tr><th>Row</th>{layout.columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>{layout.sample.map(r=><tr key={r.row}><td>{r.row}</td>{r.cells.map((v,i)=><td key={i}>{v}</td>)}</tr>)}</tbody></table></div></details>
    <div className="bir-stats">{fields.map(([k,label])=><label key={k} className="bir-field" style={{display:"grid"}}>{label}<select className="input" value={columns[k]||""} onChange={e=>{setColumns(o=>({...o,[k]:e.target.value}));setConfirmed(false);}}><option value="">Not mapped</option>{layout.columns.map((c,i)=><option key={c} value={c}>{c}{layout.sample.find(r=>r.row===layout.suggested?.headerRow)?.cells[i]?" — "+layout.sample.find(r=>r.row===layout.suggested?.headerRow).cells[i]:""}</option>)}</select></label>)}</div>
    <label className="bir-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I verified the worksheet, material row range and columns. Labour, totals and price reference tables are excluded.</label><footer className="bir-footer"><span>Item name or code and quantity are required. Use unit rate, never a total.</span><button type="button" className="btn btn--primary" disabled={busy||!valid||!confirmed} onClick={()=>onApply({startRow:Number(start),endRow:Number(end),columns})}>Match Item Master</button></footer>
  </section>;
}
