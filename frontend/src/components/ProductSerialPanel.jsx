import {useState} from "react";
import {useResource} from "../api/hooks.js";
import {post} from "../api/client.js";
import {Panel,Skeleton,fmtDate} from "./primitives.jsx";
export default function ProductSerialPanel({kind,id,canEdit=false,onChanged}) {
 const url=kind==="order"?"/sales/orders/"+id+"/product-serials":kind==="work"?"/production/work-orders/"+id+"/product-serials":"/dispatch/shipments/"+id+"/product-serials";
 const {data,error,loading,reload}=useResource(url,{}, {live:["ProductSerial","SalesOrder","Shipment","WorkOrder"]});
 const [selection,setSelection]=useState(null),[query,setQuery]=useState(""),[busy,setBusy]=useState(false),[failure,setFailure]=useState("");
 const chosen=selection??data?.selected??[];
 const toggle=id=>setSelection(chosen.includes(id)?chosen.filter(x=>x!==id):[...chosen,id]);
 const save=async()=>{setBusy(true);setFailure("");try{await post(url,{serialIds:chosen},{notify:"Product serials saved"});setSelection(null);await reload();onChanged?.();}catch(e){setFailure(e.message);}finally{setBusy(false);}};
 const matches=r=>[r.number,r.productName,r.salesOrderNumber,r.shipmentNumber].some(v=>String(v||"").toLowerCase().includes(query.toLowerCase()));
 const rows=(data?.rows||[]).filter(matches), editable=canEdit&&data?.editable&&kind!=="order";
 return <Panel title={kind==="order"?"Product serials & warranty":"Product serial numbers"}>
 {loading&&!data?<Skeleton height={120}/>:error?<p role="alert">{error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></p>:<>
 {kind==="order"&&<p className="muted">Warranty: {data?.warrantyMonths==null?"Not recorded":data.warrantyMonths+" months"}. Activates on order closure, from each unit’s actual dispatch date. {!data?.enabled&&"Legacy order — serials not generated automatically."}</p>}
 <input className="input" placeholder="Search serial or product" aria-label="Search serials" value={query} onChange={e=>setQuery(e.target.value)}/>
 {rows.length>0?<div style={{overflowX:"auto"}}><table className="grid-table"><thead><tr><th>Serial number</th><th>Product</th><th>State</th>{kind==="order"&&<><th>Shipment / invoice</th><th>Warranty</th><th>Start</th><th>Expiry</th></>}</tr></thead><tbody>{rows.map(r=><tr key={r._id}><td className="mono">{r.number}</td><td>{r.productName}</td><td>{r.state}</td>{kind==="order"&&<><td>{r.shipmentNumber||"—"} {r.invoiceNumber||""}</td><td>{r.warranty?.status?.replaceAll("_"," ")}</td><td>{r.warranty?.start?fmtDate(r.warranty.start):"—"}</td><td>{r.warranty?.end?fmtDate(r.warranty.end):"—"}</td></>}</tr>)}</tbody></table></div>:<p className="muted">No matching serials.</p>}
 {editable&&<div className="stack"><p>{kind==="work"?"Select unit labels to assign to this Work Order.":"Select the actual physical serial labels for the planned quantities before clearance."}</p>{(data?.eligible||[]).filter(matches).map(r=><label key={r._id}><input type="checkbox" checked={chosen.includes(r._id)} onChange={()=>toggle(r._id)}/> {r.number} · {r.productName}</label>)}<button className="btn btn--primary" disabled={busy||(!chosen.length&&kind==="work")} onClick={save}>{busy?"Saving…":"Save "+chosen.length+" selected serial(s)"}</button>{failure&&<p role="alert">{failure}</p>}</div>}
 </>}
 </Panel>;
}
