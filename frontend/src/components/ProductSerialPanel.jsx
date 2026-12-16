import {useState} from "react";
import {useResource} from "../api/hooks.js";
import {post} from "../api/client.js";
import {Panel,Skeleton,fmtDate} from "./primitives.jsx";
import "./productSerialPanel.css";
export default function ProductSerialPanel({kind,id,canEdit=false,onChanged}) {
 const url=kind==="order"?"/sales/orders/"+id+"/product-serials":kind==="work"?"/production/work-orders/"+id+"/product-serials":"/dispatch/shipments/"+id+"/product-serials";
 const {data,error,loading,reload}=useResource(url,{}, {live:["ProductSerial","SalesOrder","Shipment","WorkOrder","Inspection"]});
 const [selection,setSelection]=useState(null),[query,setQuery]=useState(""),[busy,setBusy]=useState(false),[failure,setFailure]=useState(""),[page,setPage]=useState(0);
 const chosen=selection??data?.selected??[];
 const toggle=id=>setSelection(chosen.includes(id)?chosen.filter(x=>x!==id):[...chosen,id]);
 const save=async()=>{setBusy(true);setFailure("");try{await post(url,{serialIds:chosen},{notify:"Product serials saved"});setSelection(null);await reload();onChanged?.();}catch(e){setFailure(e.message);}finally{setBusy(false);}};
 const matches=r=>[r.number,r.previousNumber,r.productName,r.lineDescription,r.workOrderNumber,r.salesOrderNumber,r.shipmentNumber,r.invoiceNumber].some(v=>String(v||"").toLowerCase().includes(query.toLowerCase()));
 const rows=(data?.rows||[]).filter(matches), editable=canEdit&&data?.editable&&kind!=="order";
 const size=12,pages=Math.max(1,Math.ceil(rows.length/size)),current=Math.min(page,pages-1);
 const pretty=v=>String(v||"—").replaceAll("_"," ").toLowerCase();
 return <Panel title={kind==="order"?"Product serials & warranty":"Product serial numbers"}>
 {loading&&!data?<Skeleton height={120}/>:error?<p role="alert">{error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></p>:<>
 {kind==="order"&&<p className="muted">Warranty: {data?.warrantyMonths==null?"Not recorded":data.warrantyMonths+" months"}. Activates on order closure, from each unit’s actual dispatch date. {!data?.enabled&&"Legacy order — serials not generated automatically."}</p>}
 <div className="ps-toolbar"><input className="input" placeholder="Search serial or product" aria-label="Search serials" value={query} onChange={e=>{setQuery(e.target.value);setPage(0)}}/><span className="muted">{rows.length} units</span></div>
 <div className="ps-list">{rows.slice(current*size,(current+1)*size).map(r=><article className="ps-row" key={r._id}><div className="ps-head"><div className="ps-identity"><strong className="ps-number">{r.number}</strong><span className="ps-product">{r.lineNo?`Line ${r.lineNo} · `:""}{r.lineDescription||r.productName||"Product"}{r.workOrderNumber?` · ${r.workOrderNumber}`:""}</span></div><span className="ps-status" data-state={r.state}>{pretty(r.state)}</span></div>{r.previousNumber&&<details className="ps-history"><summary>Previous serial reference</summary><span>{r.previousNumber}</span></details>}{kind==="order"&&<div className="ps-facts"><div><span>Warranty</span><strong>{pretty(r.warranty?.status)}</strong></div><div><span>Start</span><strong>{r.warranty?.start?fmtDate(r.warranty.start):"—"}</strong></div><div><span>Expiry</span><strong>{r.warranty?.end?fmtDate(r.warranty.end):"—"}</strong></div><div><span>Shipment / invoice</span><strong>{[r.shipmentNumber,r.invoiceNumber].filter(Boolean).join(" · ")||"—"}</strong></div></div>}</article>)}</div>
 {!rows.length&&<p className="muted">No matching serials.</p>}
 {pages>1&&<div className="ps-pagination"><button className="btn btn--sm" disabled={!current} onClick={()=>setPage(current-1)}>Previous</button><span className="muted">Page {current+1} of {pages}</span><button className="btn btn--sm" disabled={current+1===pages} onClick={()=>setPage(current+1)}>Next</button></div>}
 {kind==="shipment"&&data?.inherited&&<p role="status" className="muted">Confirmed by Quality. These exact serials will be carried automatically to the invoice and dispatch.</p>}
 {kind==="shipment"&&data?.issue&&<p role="status">{data.issue}</p>}
 {editable&&<div className="stack"><p>{kind==="work"?"New Work Orders inherit serials automatically. Select verified remaining units only for legacy reconciliation.":"Only for a partial shipment: choose the physical units from Quality-confirmed serials. The selection is retained through invoice and gate-out."}</p><div className="ps-selection">{(data?.eligible||[]).filter(matches).map(r=><label key={r._id}><input type="checkbox" checked={chosen.includes(r._id)} onChange={()=>toggle(r._id)}/><span><strong className="ps-number">{r.number}</strong><span className="ps-product">{r.productName}</span></span></label>)}</div><button className="btn btn--primary" disabled={busy||!chosen.length} onClick={save}>{busy?"Saving…":"Save "+chosen.length+" selected serial(s)"}</button>{failure&&<p role="alert">{failure}</p>}</div>}
 </>}
 </Panel>;
}
