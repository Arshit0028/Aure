import {useEffect,useState} from "react";
import {Download,RefreshCw} from "lucide-react";
import {useAuth} from "../../context/AuthContext.jsx";
import {api} from "../../api/client.js";
import {PageHeader,Panel,Skeleton,EmptyState,fmtMoney,fmtNum} from "../../components/primitives.jsx";
import {maySeeEmployeeReports,currentMonth,monthBounds,salesRows,productionRows,reportCsv} from "../../lib/employeeReport.js";
import "../../styles/focused-workspace.css";
const SALES=[{key:"name",label:"Employee"},{key:"leads",label:"Leads created"},{key:"quotes",label:"Quotations created"},{key:"quotedValue",label:"Quoted value (INR)",money:true},{key:"orders",label:"Confirmed orders"},{key:"orderValue",label:"Confirmed order value (INR)",money:true}];
const PRODUCTION=[{key:"name",label:"Recorded operator"},{key:"entries",label:"Posted entries"},{key:"workOrders",label:"WOs worked on"},{key:"good",label:"Final-operation good qty"},{key:"scrap",label:"Reported scrap qty"},{key:"rework",label:"Reported rework qty"},{key:"runMinutes",label:"Run minutes"},{key:"downtimeMinutes",label:"Downtime minutes"}];
async function allPages(path,params,signal){
 const out=[],limit=200,MAX=50;let expected=null;
 for(let page=1;page<=MAX;page++){
  const r=await api.get(path,{params:{...params,page,limit,sort:"_id"},signal,silent:true});
  const {data,meta}=r.data||{};if(!Array.isArray(data)||!Number.isInteger(meta?.total)||!Number.isInteger(meta?.pages))throw Error("Report response is incomplete; cannot verify all rows.");
  if(expected===null)expected=meta.total;else if(expected!==meta.total)throw Error("Source records changed during report generation; refresh and retry.");
  if(meta.pages>MAX)throw Error("This report exceeds 10,000 records. Select an individual plant or ask for a server-generated report.");
  out.push(...data);if(page>=meta.pages){if(out.length!==expected||new Set(out.map(x=>String(x._id))).size!==out.length)throw Error("Source records changed during pagination; retry.");return out;}
 }
 throw Error("Report too large to verify.");
}
export default function EmployeePerformance(){const {roleCodes,user}=useAuth();return maySeeEmployeeReports(roleCodes)?<Report key={user?._id||user?.id||"manager"}/>:<Panel title="Restricted"><p role="alert">Employee performance is available only to Admin and Management.</p></Panel>;}
function Report(){
 const [month,setMonth]=useState(currentMonth),[department,setDepartment]=useState("sales"),[employee,setEmployee]=useState("");
 const [refresh,setRefresh]=useState(0),[state,setState]=useState({key:"",loading:true});
 const key=department+":"+month+":"+refresh;
 useEffect(()=>{if(!month)return;const ac=new AbortController(),signal=ac.signal;setState({key,loading:true});
  (async()=>{try{
    const b=monthBounds(month),params={from:b.from,to:b.salesTo};
    let rows,warning="";
    if(department==="sales"){
      const [leads,quotes,orders]=await Promise.all([allPages("/sales/leads",{...params,dateField:"createdAt"},signal),allPages("/sales/quotations",{...params,dateField:"createdAt"},signal),allPages("/sales/orders",{...params,dateField:"confirmedAt"},signal)]);
      rows=salesRows({leads,quotes,orders},b);
    }else{
      const [entries,users]=await Promise.all([allPages("/production/entries",{from:b.from,to:b.to,dateField:"date",status:"POSTED"},signal),allPages("/admin/users",{},signal).catch(e=>{if(signal.aborted)throw e;warning="Employee names could not be resolved for some records; operator IDs remain separate.";return [];})]);
      rows=productionRows(entries,b,new Map(users.map(u=>[String(u._id),u.name])));
    }
    if(!signal.aborted)setState({key,rows,warning,loading:false});
  }catch(e){if(!signal.aborted)setState({key,loading:false,error:e.message||"Report could not be loaded."});}})();
  return ()=>ac.abort();
 },[key,department,month]);
 const columns=department==="sales"?SALES:PRODUCTION,ready=state.key===key&&!state.loading&&!state.error;
 const all=ready?state.rows||[]:[],rows=all.filter(r=>!employee||r.key===employee);
 const total=k=>rows.reduce((n,r)=>n+(Number(r[k])||0),0);
 const download=()=>{
  if(!ready||!rows.length)return;
  const csv=reportCsv([{key:"month",label:"Month"},{key:"department",label:"Department"},...columns],rows.map(r=>({...r,month,department})));
  const blob=new Blob([csv],{type:"text/csv;charset=utf-8;"});
  const u=URL.createObjectURL(blob),a=document.createElement("a");
  a.href=u;a.download="employee-performance-"+department+"-"+month+".csv";
  document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),1000);
 };
 return <><PageHeader eyebrow="Management" title="Employee performance" subtitle="Monthly activity reports · Admin and Management only · selected plant scope" actions={<button className="btn btn--primary" disabled={!ready||!rows.length} onClick={download}><Download size={15}/> Download CSV</button>}/>
 <div className="employee-report-controls"><label>Department<select className="input" value={department} onChange={e=>{setDepartment(e.target.value);setEmployee("");}}><option value="sales">Sales</option><option value="production">Production</option></select></label><label>Calendar month (IST)<input className="input" type="month" value={month} max={currentMonth()} onChange={e=>{setMonth(e.target.value);setEmployee("");}}/></label><label>Employee<select className="input" value={employee} disabled={!ready} onChange={e=>setEmployee(e.target.value)}><option value="">All active contributors</option>{all.map(r=><option key={r.key} value={r.key}>{r.name}</option>)}</select></label><button className="btn" disabled={!month||state.loading&&state.key===key} onClick={()=>setRefresh(v=>v+1)}><RefreshCw size={14}/> Refresh</button></div>
 {!month?<p>Choose a month.</p>:state.key!==key||state.loading?<Skeleton height={240}/>:state.error?<Panel title="Report unavailable"><p role="alert">{state.error}</p><button className="btn" onClick={()=>setRefresh(v=>v+1)}>Retry</button></Panel>:<>
 <div className="employee-report-kpis">{(department==="sales"?[["Contributors",rows.length],["Leads",total("leads")],["Confirmed orders",total("orders")],["Confirmed order value",fmtMoney(total("orderValue"))]]:[["Recorded contributors",rows.length],["Posted entries",total("entries")],["Final-operation good qty",fmtNum(total("good"),4)],["Run minutes",fmtNum(total("runMinutes"),2)]]).map(([label,value])=><div className="employee-report-kpi" key={label}><small>{label}</small><strong>{value}</strong></div>)}</div>
 <Panel title={department==="sales"?"Sales activity":"Production activity"}>{state.warning&&<p role="status">{state.warning}</p>}{!rows.length?<EmptyState title="No recorded activity" body="There are no matching records for this month and plant scope."/>:<div className="employee-report-table"><table className="grid-table"><thead><tr>{columns.map(c=><th key={c.key}>{c.label}</th>)}</tr></thead><tbody>{rows.map(r=><tr key={r.key}>{columns.map(c=><td key={c.key}>{c.money?fmtMoney(r[c.key]):typeof r[c.key]==="number"?fmtNum(r[c.key],4):r[c.key]}</td>)}</tr>)}</tbody></table></div>}
 <p className="employee-report-note">{department==="sales"?"Leads and latest quotation revisions by creation date; orders by confirmation date; attributed to current owner. Order values are not recognized revenue. Historical ownership changes are not reconstructed.":"Posted production records by recorded production date and operator, not the person who entered the record. Good output counts final operations only; scrap and rework are reported quantities across operations. Quantities may mix products/UOMs, so these are activity totals, not a productivity score or a fair ranking."} Employees with no recorded activity are not included; unassigned activity is separately identified. Reports are computed from existing authorized data; no records are changed.</p></Panel></>}
 </>;
}
