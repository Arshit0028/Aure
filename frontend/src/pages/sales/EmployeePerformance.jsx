import {useState,useEffect} from 'react';
import {salesApi} from '../../api/salesApi.js';
import {ErrorNote,Skeleton} from '../../components/sales/primitives.jsx';
import {getWorkingPlant} from '../../api/client.js';
const fmt=(n,c)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:/^[A-Z]{3}$/.test(c)?c:'INR',maximumFractionDigits:2}).format(n||0);
export default function EmployeePerformance({days}){
 const [data,setData]=useState(null),[error,setError]=useState(null),[retry,setRetry]=useState(0),[page,setPage]=useState(1);
 const plant=String(getWorkingPlant()||'all');
 const requestKey=plant+'|'+days+'|'+retry;
 useEffect(()=>{let active=true;setData(null);setError(null);setPage(1);salesApi.employeePerformance({days}).then(r=>{if(active)setData({key:requestKey,payload:r.data});}).catch(e=>{if(active)setError(e);});return()=>{active=false;};},[days,plant,retry]);
 if(error)return <div className="card__body"><ErrorNote error={error} onRetry={()=>setRetry(x=>x+1)}/></div>;
 if(!data||data.key!==requestKey)return <div className="card__body"><Skeleton rows={4}/></div>;
 const rows=data.payload.rows||[],pages=Math.max(1,Math.ceil(rows.length/25));
 return <div className="card__body"><p className="s-muted">Last {days} days. Quotation families counted once using the last sent revision in the window. Conversion = converted or partly ordered families / sent families. Turnaround = earliest recorded creation to earliest send among those revisions. Booked value = confirmed SO grand total (GST included), by currency; not revenue. Due follow-ups are current, not period-limited. Historical records lacking timestamps are excluded.</p><div className="table-wrap"><table className="s-table"><thead><tr><th>Employee</th><th>Enquiries</th><th>Quotes sent</th><th>Accepted</th><th>Converted</th><th>Conversion</th><th>Avg. turnaround</th><th>Follow-ups due</th><th>Confirmed orders</th><th>Booked value</th></tr></thead><tbody>{rows.slice((page-1)*25,page*25).map(r=><tr key={r.id}><td><b>{r.name}</b></td><td>{r.enquiries}</td><td>{r.quotesSent}</td><td>{r.accepted}</td><td>{r.converted}</td><td>{r.conversionPct==null?'—':r.conversionPct+'%'}</td><td>{r.avgTurnaroundHours==null?'—':r.avgTurnaroundHours+' h'}</td><td>{r.followupsDue}</td><td>{r.orders}</td><td>{r.orderValues.length?r.orderValues.map(o=><div key={o.currency}>{fmt(o.value,o.currency)}</div>):'—'}</td></tr>)}{!rows.length&&<tr><td colSpan={10}>No recorded activity in this period.</td></tr>}</tbody></table></div><div style={{display:'flex',alignItems:'center',gap:10,marginTop:12}}><span className="s-muted">{rows.length} employees · Page {page} of {pages}</span><button className="btn btn--sm" disabled={page<=1} onClick={()=>setPage(p=>p-1)}>Previous</button><button className="btn btn--sm" disabled={page>=pages} onClick={()=>setPage(p=>p+1)}>Next</button><button className="btn btn--sm" onClick={()=>setRetry(x=>x+1)}>Refresh</button></div></div>;
}
