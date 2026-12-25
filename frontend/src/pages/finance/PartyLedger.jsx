import { useState, useMemo, useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Users, Truck, CheckCircle2, TriangleAlert, Download, RefreshCw, Search, Paperclip } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, getWorkingPlant } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import "../../styles/o2c.css";
import "../../styles/party-statement.css";
const SIDES=[["customers","Customers",Users],["suppliers","Suppliers",Truck]];
const money=v=>v==null?"Not verified":fmtMoney(v);
const amount=v=>v==null?"—":fmtMoney(v);
const balance=(v,side)=>v==null?"Not verified":v===0?fmtMoney(0):fmtMoney(Math.abs(v))+" "+((side==="customers"?v>0:v<0)?"Dr":"Cr");
const date=v=>v?fmtDate(v):"—";
function Metric({label,value}){return <div className="ps-metric"><small>{label}</small><strong>{value}</strong></div>}
function Pager({page,size,total,setPage}){const max=Math.max(1,Math.ceil(total/size));return <div className="ps-pager"><span>{total?Math.min((page-1)*size+1,total):0}–{Math.min(page*size,total)} of {total}</span><button className="btn btn--sm" disabled={page<=1} onClick={()=>setPage(page-1)}>Previous</button><button className="btn btn--sm" disabled={page>=max} onClick={()=>setPage(page+1)}>Next</button></div>}
export default function PartyLedger(){
 const [sp,setSp]=useSearchParams();const side=sp.get("side")==="suppliers"?"suppliers":"customers",partyId=sp.get("party")||"";
 const {can,user}=useAuth();
 const plant=getWorkingPlant()||"all";
 const select=(s,id)=>{const next=new URLSearchParams(sp);if(s==="customers")next.delete("side");else next.set("side",s);if(id)next.set("party",id);else next.delete("party");setSp(next,{replace:true});};
 const mayRead=s=>can("accounts.read",...(s==="customers"?["sales.create","sales.update","sales.approve"]:["purchase.create","purchase.update","purchase.approve"]));
 return <div className="ps-workspace"><PageHeader eyebrow="Finance / Statements" title="Party ledger" subtitle="Posted transactions, advance accounts and reconciliation in one place."/>
 <div className="o2c-chips" role="tablist" aria-label="Ledger type">{SIDES.filter(([k])=>mayRead(k)).map(([k,label,Icon])=><button key={k} type="button" role="tab" aria-selected={side===k} className={`o2c-chip${side===k?" is-on":""}`} onClick={()=>select(k,"")}><Icon size={15}/> {label}</button>)}</div>
 {mayRead(side)?<LedgerWorkspace key={String(user?._id||user?.id||"")+":"+plant+":"+side} side={side} partyId={partyId} select={id=>select(side,id)} exportAllowed={can("accounts.read")}/>:<EmptyState title="Ledger access restricted" body="Choose a permitted ledger type."/>}
 </div>
}
function LedgerWorkspace({side,partyId,select,exportAllowed}){
 const [input,setInput]=useState(""),[query,setQuery]=useState(""),[page,setPage]=useState(1);
 const list=useResource(`/accounts/party-balances/${side}`,{search:query||undefined,page,limit:25},{quiet:true,reportLiveError:true,live:["JournalEntry","CustomerReceipt","SupplierPayment","SalesInvoice","VendorBill"]});
 const rows=list.data?.rows||[];
 return <div className="ps-layout"><Panel title={side==="customers"?"Customers":"Suppliers"} className="ps-sidebar">
 <form className="ps-search" onSubmit={e=>{e.preventDefault();setPage(1);setQuery(input.trim());}}><label className="ps-search-label"><Search size={14}/><input aria-label="Find a party" placeholder="Name, code or GSTIN" value={input} onChange={e=>setInput(e.target.value)}/></label><button className="btn btn--sm" type="submit">Search</button></form>
 <p className="ps-muted">Balances include posted advances. {list.data?.scope?.restricted&&!list.data?.scope?.plantMaster?"Company master figures hidden in plant view.":""}</p>
 {list.error?<div role="alert">Unable to verify party balances. <button className="btn btn--sm" onClick={list.reload}>Retry</button></div>:list.loading||list.refreshing?<TableSkeleton rows={5} cols={2}/>:!rows.length?<EmptyState title="No matching parties"/>:<div className="ps-parties">{rows.map(row=><button type="button" className={`ps-party${String(row._id)===partyId?" is-selected":""}`} key={row._id} onClick={()=>select(String(row._id))}><span><b>{row.name}</b><small>{row.code}</small>{row.difference!=null&&row.difference!==0&&<small className="ps-warning">Master differs: {fmtMoney(Math.abs(row.difference))}</small>}</span><strong>{balance(row.ledger,side)}</strong></button>)}</div>}
 {!list.error&&!list.loading&&!list.refreshing&&list.data&&<><Pager page={page} size={25} total={list.data.total||0} setPage={setPage}/><p className="ps-muted">Page net balance: {balance(list.data.totals?.ledger,side)}</p></>}
 </Panel><div className="ps-detail">{partyId?<Statement key={partyId} side={side} partyId={partyId} exportAllowed={exportAllowed}/>:<Panel><EmptyState title="Choose a customer or supplier" body="Select a party to review their financial statement."/></Panel>}</div></div>
}
function Statement({side,partyId,exportAllowed}){
 const [draft,setDraft]=useState({from:"",to:""}),[range,setRange]=useState({from:"",to:""});
 return <><Panel title="Statement period"><form className="ps-datebar" onSubmit={e=>{e.preventDefault();if(!draft.from||!draft.to||draft.from<=draft.to)setRange({...draft});}}><label>From<input type="date" className="input" value={draft.from} max={draft.to||undefined} onChange={e=>setDraft({...draft,from:e.target.value})}/></label><label>To<input type="date" className="input" value={draft.to} min={draft.from||undefined} onChange={e=>setDraft({...draft,to:e.target.value})}/></label><button className="btn btn--primary" type="submit">Apply dates</button><button type="button" className="btn" onClick={()=>{setDraft({from:"",to:""});setRange({from:"",to:""});}}>All recorded dates</button></form></Panel>
 <StatementView key={range.from+":"+range.to} side={side} partyId={partyId} range={range} exportAllowed={exportAllowed}/></>
}
function StatementView({side,partyId,range,exportAllowed}){
 const url=`/accounts/party-ledger/${side}/${partyId}`,params={from:range.from||undefined,to:range.to||undefined};
 const ledger=useResource(url,params,{quiet:true,reportLiveError:true,live:["JournalEntry","CustomerReceipt","SupplierPayment","SalesInvoice","VendorBill"]});
 const [tab,setTab]=useState("entries"),[search,setSearch]=useState(""),[page,setPage]=useState(1),[saving,setSaving]=useState(false),[error,setError]=useState("");
 const lock=useRef(false);
 const L=ledger.data;
 const filtered=useMemo(()=> (L?.rows||[]).filter(r=>[r.journal?.number,r.document?.number,r.narration,r.account].some(s=>String(s||"").toLowerCase().includes(search.trim().toLowerCase()))),[L,search]);
 const currentPage=Math.max(1,Math.min(page,Math.ceil(filtered.length/25)||1));
 const download=async draft=>{if(lock.current||ledger.loading||ledger.refreshing||ledger.error||!L||(!draft&&!L.scope?.exportReady))return;lock.current=true;setSaving(true);setError("");try{const res=await api.get(url+"/pdf",{params:{...params,draft:draft?"1":undefined},responseType:"blob",silent:true});if(!String(res.headers["content-type"]||"").includes("application/pdf"))throw Error("Unexpected statement response");const file=URL.createObjectURL(res.data);const a=document.createElement("a");a.href=file;a.download=(draft?"DRAFT-":"")+String(L.party.code).replace(/[^A-Za-z0-9_-]/g,"-")+"-Statement.pdf";document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(file),30000);}catch(e){setError("Statement download failed. Check reconciliation, permissions and the plant letterhead, then retry.");}finally{lock.current=false;setSaving(false);}};
 if(ledger.error)return <Panel><div role="alert" className="ps-warning">Ledger could not be verified. <button className="btn" onClick={ledger.reload}>Retry</button></div></Panel>;
 if(ledger.loading||!L)return <Panel><TableSkeleton rows={7} cols={4}/></Panel>;
 const verified=L.scope?.exportReady===true,issues=L.tieOut?.issues||[];
 return <>
 <Panel><div className="ps-party-head"><div><small className="ps-muted">{L.party.type.toUpperCase()} ACCOUNT</small><h2>{L.party.name}</h2><p className="ps-muted">{L.party.code}{L.party.gstin?" · GSTIN "+L.party.gstin:""}{L.party.paymentTermDays!=null?" · "+L.party.paymentTermDays+" day terms":""}</p></div><button className="btn" disabled={ledger.refreshing||saving} onClick={ledger.reload}><RefreshCw size={14}/> {ledger.refreshing?"Refreshing…":"Refresh"}</button></div>
 <div className="ps-metrics"><Metric label="Opening balance" value={balance(L.opening,side)}/><Metric label="Period debit" value={money(L.debit)}/><Metric label="Period credit" value={money(L.credit)}/><Metric label="Closing balance" value={balance(L.closing,side)}/></div>
 <div className="ps-scope"><small>{L.period.from||"All earlier records"} → {L.period.to||"All posted dates"} · INR · {side==="customers"?"Positive balance: owed to us":"Positive balance: owed by us"} · Trade and advance accounts</small></div>
 <div className={`ps-check${verified?" is-ok":" is-review"}`}>{verified?<CheckCircle2 size={20}/>:<TriangleAlert size={20}/>}<div><b>{verified?"Reconciled statement":"Reconciliation required"}</b><p>{L.tieOut?.note}</p><small>Generated {new Date(L.generatedAt).toLocaleString("en-IN")}</small></div></div>
 <div className="ps-metrics"><Metric label="Document net" value={money(L.tieOut?.documents)}/><Metric label="Ledger/document difference" value={money(L.tieOut?.difference)}/><Metric label={L.scope?.plantMaster?"Plant master":"Company master"} value={money(L.party.masterOutstanding)}/><Metric label="Master difference" value={money(L.tieOut?.masterDifference)}/></div>
 {!!issues.length&&<details className="ps-issues"><summary>{issues.length} reconciliation issue(s)</summary><ul>{issues.map((s,i)=><li key={i}>{s}</li>)}</ul></details>}
 {error&&<p role="alert" className="ps-warning">{error}</p>}
 {exportAllowed&&<div className="ps-actions"><button type="button" className="btn btn--primary" disabled={!verified||saving||ledger.refreshing} onClick={()=>download(false)}><Download size={15}/> Download reconciled PDF</button><button type="button" className="btn" disabled={saving||ledger.refreshing} onClick={()=>download(true)}><Download size={15}/> Internal draft PDF</button><small className="ps-muted">PDF includes all statement entries, not just the visible page. Server revalidates at download.</small></div>}
 </Panel>
 <Panel><div className="ps-tabs"><button className={`btn${tab==="entries"?" btn--primary":""}`} aria-pressed={tab==="entries"} onClick={()=>setTab("entries")}>Transactions ({L.rows.length})</button><button className={`btn${tab==="documents"?" btn--primary":""}`} aria-pressed={tab==="documents"} onClick={()=>setTab("documents")}>Documents &amp; evidence</button></div>
 {tab==="entries"?<><label className="ps-search-label"><Search size={15}/><input value={search} aria-label="Search transactions" placeholder="Find document, journal or particulars" onChange={e=>{setSearch(e.target.value);setPage(1);}}/></label><div className="table-wrap ps-table"><table className="grid-table"><thead><tr><th>Date</th><th>Reference</th><th>Particulars</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead><tbody>
 {filtered.slice((currentPage-1)*25,currentPage*25).map(r=><tr key={r.id}><td>{date(r.date)}</td><td><b>{r.document?.number||r.journal.number}</b><small>{r.journal.number} · {r.account}</small></td><td>{r.narration||r.journal.type}</td><td className="num">{amount(r.debit)}</td><td className="num">{amount(r.credit)}</td><td className="num">{balance(r.balance,side)}</td></tr>)}
 {!filtered.length&&<tr><td colSpan={6}>No matching entries.</td></tr>}</tbody></table></div><Pager page={currentPage} size={25} total={filtered.length} setPage={setPage}/><p className="ps-muted">Running balances reflect the full period, including entries hidden by search.</p></>:<>{L.period.to&&<p className="ps-warning">Historical open balances and allocations are not verified. Refer to the dated posted journals.</p>}{Object.entries(L.documents||{}).filter(([,docs])=>docs.length).map(([kind,docs])=><DocumentList key={kind} kind={kind} docs={docs} historical={Boolean(L.period.to)}/>)}</>}
 </Panel></>
}
function DocumentList({kind,docs,historical}){
 const [page,setPage]=useState(1),p=Math.max(1,Math.min(page,Math.ceil(docs.length/25)||1));
 return <section className="ps-docs"><h3>{docs[0]?.label} records ({docs.length})</h3><div className="table-wrap ps-table"><table className="grid-table"><thead><tr><th>Document</th><th>Status</th><th>Evidence</th><th className="num">Amount</th><th className="num">Open / unapplied</th></tr></thead><tbody>{docs.slice((p-1)*25,p*25).map(d=><tr key={d._id}><td><b>{kind==="VendorBill"?<Link to={`/purchase/bills/${d._id}`}>{d.number}</Link>:d.number}</b><small>{date(d.date)}{d.purchaseOrderNumber?" · "+d.purchaseOrderNumber:""}{d.supplierBillNo?" · Inv "+d.supplierBillNo:""}{d.paymentTerm?.label?" · "+d.paymentTerm.label:""}{d.dueDate?" · due "+date(d.dueDate):""}</small>{!historical&&d.allocations?.length>0&&<details><summary>{d.allocations.length} allocation(s)</summary>{d.allocations.map((a,i)=><div key={i}>{a.number||"Unresolved reference"} · {fmtMoney(a.amount)}{a.reversedAt?" · reversed":""}</div>)}</details>}</td><td><StatusPill value={d.status}/></td><td>{d.evidence?.length?<div style={{display:"flex",flexDirection:"column",gap:4}}>{d.evidence.map(f=><a key={f._id} href={f.url} target="_blank" rel="noreferrer" style={{display:"inline-flex",alignItems:"center",gap:4,fontSize:12}}><Paperclip size={12}/> {f.name}</a>)}</div>:kind==="VendorBill"?<Link to={`/purchase/bills/${d._id}`} className="ps-muted" style={{fontSize:12}}>Attach in bill</Link>:<span className="ps-muted">—</span>}</td><td className="num">{amount(d.total)}</td><td className="num">{amount(d.outstanding??d.unapplied)}</td></tr>)}</tbody></table></div><Pager page={p} size={25} total={docs.length} setPage={setPage}/></section>
}
