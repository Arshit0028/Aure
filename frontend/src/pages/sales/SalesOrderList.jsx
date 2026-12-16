import { useEffect, useState } from 'react';
import { api, getWorkingPlant } from '../../api/client.js';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Search, Plus, SlidersHorizontal, ChevronRight, ChevronDown, X, ClipboardList, Truck, CircleCheck, CalendarClock, ShieldCheck, FileSpreadsheet, RefreshCw } from 'lucide-react';
import { useAuth } from '../../context/AuthContext.jsx';
import OrderPolicyCard from '../../components/sales/OrderPolicyCard.jsx';
import { ordersApi } from '../../api/salesApi.js';
import useList from '../../components/sales/useList.js';
import { Pager } from './LeadList.jsx';
import { Can, money, day, Skeleton, Empty, ErrorNote } from '../../components/sales/primitives.jsx';
import { statusLabel, statusTone, handoffException, deliveryState, pageSummary } from '../../lib/salesOrderPresentation.js';
import '../../styles/sales-orders-workspace.css';

const STATUSES = ['DRAFT','PENDING_APPROVAL','APPROVED','CONFIRMED','IN_PRODUCTION','READY','PARTIALLY_DELIVERED','DELIVERED','CLOSED','CANCELLED'];
const DISPATCH = ['NOT_DISPATCHED','PARTIALLY_DISPATCHED','DISPATCHED'];
const INVOICE = ['NOT_INVOICED','PARTIALLY_INVOICED','INVOICED'];
const HANDOFF = ['PENDING','PARTIAL','DONE','FAILED'];
function Chip({value, label, tone}) {
 return <span className={'so-chip so-chip--'+(tone || statusTone(value))}><span className="so-chip-dot" aria-hidden="true"/>{label || statusLabel(value)}</span>;
}
function Filter({label, value, onChange, choices, all}) {
 return <label className="so-filter"><span>{label}</span><select value={value||''} onChange={e=>onChange(e.target.value)}><option value="">{all}</option>{choices.map(s=><option key={s} value={s}>{statusLabel(s)}</option>)}</select></label>;
}
export default function SalesOrderList() {
 const navigate=useNavigate();
 const {user}=useAuth();
 const [search]=useSearchParams();
 const [civilEnabled,setCivilEnabled]=useState(false);
 const workingPlant=getWorkingPlant();
 useEffect(()=>{let active=true;setCivilEnabled(false);api.get('/sales/orders/civil/availability').then(r=>{if(active)setCivilEnabled(Boolean(r.data?.data?.enabled));}).catch(()=>{});return()=>{active=false;};},[workingPlant]);
 const {data,meta,loading,error,params,setFilter,setPage,reload}=useList(ordersApi.list,{
  awaitingHandoff:search.get('awaitingHandoff')||undefined,documents:search.get('documents')||undefined
 });
 const [advanced,setAdvanced]=useState(Boolean(params.awaitingHandoff||params.documents));
 const [policyOpen,setPolicyOpen]=useState(false);
 const filters=['search','status','handoffStatus','dispatchStatus','invoiceStatus','documents','awaitingHandoff'];
 const active=filters.filter(k=>Boolean(params[k])).length;
 const moreActive=['handoffStatus','documents','awaitingHandoff'].filter(k=>Boolean(params[k])).length;
 const summary=pageSummary(data);
 const stats=[
  {label:'Matching orders',value:meta.total??0,icon:ClipboardList,tone:'neutral',hint:'Across all result pages'},
  {label:'Ready to dispatch',value:summary.ready,icon:CircleCheck,tone:'good',hint:'On this page'},
  {label:'Dispatched',value:summary.dispatched,icon:Truck,tone:'good',hint:'On this page'},
  {label:'Overdue delivery',value:summary.overdue,icon:CalendarClock,tone:summary.overdue?'bad':'neutral',hint:'On this page'}
 ];
 return <div className="page so-workspace">
  <header className="so-head">
   <div><p className="so-eyebrow">SALES / ORDER MANAGEMENT</p><h1>Sales orders</h1><p className="so-subtitle">Manage confirmed orders, dispatch and invoicing in one place.</p></div>
   <div className="so-actions">
    {(user?.roleCodes||[]).some(r=>['ADMIN','MANAGEMENT'].includes(r))&&<Link className="btn so-button" to="/sales/orders/warranty"><ShieldCheck size={16}/> Warranty register</Link>}
    <Can any="sales.order.create">
     {civilEnabled&&<button className="btn so-button" onClick={()=>navigate('/sales/orders/from-civil-boq')}><FileSpreadsheet size={16}/> Civil work BOQ</button>}
     <button className="btn so-button" onClick={()=>navigate('/sales/orders/from-boq')}><FileSpreadsheet size={16}/> From a panel BOQ</button>
     <button className="btn btn--primary so-button so-primary" onClick={()=>navigate('/sales/orders/new')}><Plus size={18}/> Punch an order</button>
    </Can>
   </div>
  </header>
  <section className="so-stats" aria-label="Sales order summary" aria-busy={loading}>
   {stats.map(({label,value,icon:Icon,tone,hint})=><div key={label} className={'so-stat so-stat--'+tone}><span className="so-stat-icon"><Icon size={19}/></span><div><p>{label}</p><strong>{loading||error?'—':value}</strong><small>{hint}</small></div></div>)}
  </section>
  <section className="so-policy-wrap">
   <button className="so-policy-toggle" type="button" aria-expanded={policyOpen} aria-controls="so-policy-content" onClick={()=>setPolicyOpen(v=>!v)}><span className="so-policy-icon"><ShieldCheck size={18}/></span><span><strong>Order confirmation policy</strong><small>Routine handoff is not shown; exceptions remain visible on relevant orders.</small></span><ChevronDown size={17} className={policyOpen?'so-rotate':''}/></button>
   <div id="so-policy-content" hidden={!policyOpen}><OrderPolicyCard/></div>
  </section>
  <section className="so-panel" aria-label="Sales order results" aria-busy={loading}>
   <div className="so-toolbar">
    <div className="so-toolbar-title"><div><h2>Order register</h2><p aria-live="polite">{loading?'Updating orders…':error?'Unable to refresh orders':(meta.total??0)+' matching orders'}</p></div><button className="btn so-icon-button" type="button" title="Refresh orders" aria-label="Refresh orders" onClick={()=>reload()} disabled={loading}><RefreshCw size={16}/></button></div>
    <div className="so-filters">
     <label className="so-filter so-search"><span>Search orders</span><div><Search size={17} aria-hidden="true"/><input value={params.search||''} placeholder="Order number or customer PO" onChange={e=>setFilter('search',e.target.value)}/>{params.search&&<button type="button" aria-label="Clear search" onClick={()=>setFilter('search','')}><X size={15}/></button>}</div></label>
     <Filter label="Order status" value={params.status} onChange={v=>setFilter('status',v)} choices={STATUSES} all="All states"/>
     <Filter label="Dispatch" value={params.dispatchStatus} onChange={v=>setFilter('dispatchStatus',v)} choices={DISPATCH} all="All dispatch states"/>
     <Filter label="Invoicing" value={params.invoiceStatus} onChange={v=>setFilter('invoiceStatus',v)} choices={INVOICE} all="All invoice states"/>
     <button type="button" className="btn so-button so-more" aria-expanded={advanced} aria-controls="so-advanced" onClick={()=>setAdvanced(v=>!v)}><SlidersHorizontal size={16}/> Filters{moreActive>0&&<span className="so-filter-count">{moreActive}</span>}</button>
    </div>
    <div className="so-advanced" id="so-advanced" hidden={!advanced}>
     <Filter label="Handoff (legacy / exceptions)" value={params.handoffStatus} onChange={v=>setFilter('handoffStatus',v)} choices={HANDOFF} all="Any handoff state"/>
     <label className="so-check"><input type="checkbox" checked={params.documents==='pending'} onChange={e=>setFilter('documents',e.target.checked?'pending':'')}/> Pending documents</label>
     <label className="so-check"><input type="checkbox" checked={params.awaitingHandoff==='true'} onChange={e=>setFilter('awaitingHandoff',e.target.checked?'true':'')}/> Awaiting handoff</label>
    </div>
    {active>0&&<div className="so-active"><span>{active} active {active===1?'filter':'filters'}</span><button type="button" onClick={()=>filters.forEach(k=>setFilter(k,''))}>Clear all <X size={13}/></button></div>}
   </div>
   <ErrorNote error={error} onRetry={reload}/>
   {loading&&!data.length?<div className="so-empty"><Skeleton rows={6}/></div>:!loading&&!error&&!data.length?<Empty title="No orders match" hint={params.documents==='pending'?'No matching orders with pending documents.':'Try adjusting the filters, or create an order if authorized.'}/>:data.length>0&&<div className="so-table-scroll"><table className="so-table"><thead><tr><th scope="col">Order number</th><th scope="col">Customer</th><th scope="col">Order status</th><th scope="col">Invoicing</th><th scope="col" className="so-money">Value</th><th scope="col">Delivery</th><th scope="col"><span className="so-sr">Open order</span></th></tr></thead><tbody>
    {data.map(o=>{const delivery=deliveryState(o);const path='/sales/orders/'+o._id;return <tr key={o._id} onClick={()=>navigate(path)}>
     <td data-label="Order number"><Link className="so-order-link" to={path} onClick={e=>e.stopPropagation()}>{o.number}</Link>{o.customerPoNumber&&<small className="so-po">PO {o.customerPoNumber}</small>}</td>
     <td data-label="Customer"><span className="so-customer">{o.customer?.name||'—'}</span></td>
     <td data-label="Order status"><div className="so-chip-stack"><Chip value={o.status}/>{["DISPATCHED","PARTIALLY_DISPATCHED"].includes(o.dispatchStatus)&&<Chip value={o.dispatchStatus}/>}{o.pendingDocuments&&<Chip label="Pending documents" tone="warn"/>}{handoffException(o.handoffStatus)&&<Chip label={'Handoff '+statusLabel(o.handoffStatus).toLowerCase()} tone={o.handoffStatus==='FAILED'?'bad':'warn'}/>}</div></td>
     
     <td data-label="Invoicing"><Chip value={o.invoiceStatus}/></td>
     <td data-label="Value" className="so-money">{money(o.grandTotal,o.currency)}</td>
     <td data-label="Delivery"><div className={'so-delivery so-delivery--'+delivery}>{o.deliveryDate?day(o.deliveryDate):'—'}{delivery==='overdue'&&<Chip label="Overdue" tone="bad"/>}{delivery==='today'&&<Chip label="Due today" tone="warn"/>}</div></td>
     <td className="so-chevron"><ChevronRight size={16} aria-hidden="true"/></td>
    </tr>;})}
   </tbody></table></div>}
   <footer className="so-footer"><span>{loading?'Refreshing…':error?'Showing last available results':data.length+' shown on this page'}</span><Pager meta={meta} onPage={setPage}/></footer>
  </section>
 </div>;
}
