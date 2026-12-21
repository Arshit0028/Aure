import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CircleAlert, ClipboardList, FileCheck2, Library, Calculator, Boxes, ChartNoAxesColumn, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Skeleton, StatusPill, fmtDate } from "../../components/primitives.jsx";
import { designNextStep } from "../../lib/designNextStep.js";
import { StepTrack } from "./designSteps.jsx";
import "../../styles/design-workspace.css";
import "../../styles/design-start.css";

export default function DesignHome() {
  const { can, roleCodes } = useAuth();
  const head = can("design.approve", "approvals.approve", "admin.update") || (roleCodes.includes("DESIGN_COORDINATOR") && can("design.read"));
  const { data: d, loading, error, reload } = useResource("/design/workbench", { view: head ? "head" : "me" }, { live: ["OrderInquiry", "SalesOrder", "WorkOrder"] });
  const { data: inbox, meta: inboxMeta } = useResource("/document-exchange/inbox", { side: "DESIGN", state: "pending" }, { live: ["DocumentTransmittal"], quiet: true });
  const [filter,setFilter]=useState("all"), [search,setSearch]=useState("");
  const [query,setQuery]=useState({ q:"", page:1 });
  const register=useResource("/design/sales-orders", query, { live:["SalesOrder","OrderLifecycle","Customer"] });
  const applySearch = value => setQuery({ q:value.trim(), page:1 });
  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Could not load your work."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!d) return null;
  const open=(d.items||[]).filter(i=>!i.flags?.finished);
  const orders=open.filter(i=>i.kind==="order");
  const inquiries=open.filter(i=>i.kind==="inquiry");
  const urgent=i=>i.flags?.overdue||i.flags?.unassigned||i.flags?.revision;
  const active = new Map(orders.map(order => [order._id, order]));
  const attention = orders.filter(urgent).filter(i =>
    [i.number,i.customer,i.title,i.stage,i.engineer?.name].some(v => String(v||"").toLowerCase().includes(query.q.toLowerCase())));
  const { rows=[], total, page=1, pages=1 } = register.data || {};
  const all = filter==="all";
  const visible = all ? rows.map(row => ({ ...row, ...active.get(row._id) })) : attention;
  const changePage = next => {
    setQuery({ ...query, page:next });
    document.getElementById("design-sales-orders")?.scrollIntoView({block:"start"});
  };
  const desk="/design/workspace?view=orders"+(head?"":"&engineer=me");
  const toAnswer=inboxMeta?.counts?.pending??(inbox||[]).length;
  const shortcuts=[
    { to:"/design/workspace?view=requests", icon:ClipboardList, label:"Pre-sales requests", detail:inquiries.length+" open", show:can("design.read") },
    { to:"/design/documents", icon:FileCheck2, label:"Documents from Sales", detail:toAnswer+" awaiting reply", show:can("design.read") },
    { to:"/engineering/packages", icon:Boxes, label:"Order packages", show:can("production.read","design.read") },
    { to:"/design/library", icon:Library, label:"Product library", show:can("design.read") },
    { to:"/costing/workspace", icon:Calculator, label:"Costing", show:can("costing.read") },
    { to:"/dashboards/engineering", icon:ChartNoAxesColumn, label:"Reports", show:can("design.read","costing.read","production.read") }
  ].filter(x=>x.show);
  return <div className="dz design-start">
    <PageHeader title="Design workspace" subtitle={head?"Manage incoming sales orders and your team's design work.":"Start and resume your assigned sales orders."}/>
    <section className="ds-hero">
      <div><span className="ds-eyebrow">Sales order work</span><h2>{orders.length ? "Ready to start?" : "You're up to date"}</h2><p>{orders.length} active Design order{orders.length===1?"":"s"} · {orders.filter(urgent).length} need attention</p></div>
      <Link className="btn btn--primary" to={desk}>Open sales orders <ArrowRight size={16}/></Link>
    </section>
    <section className="ds-queue" aria-label="Sales orders" id="design-sales-orders">
      <header className="ds-queue-head">
        <div><h2>Sales orders</h2><p>View any available order or continue active Design work.</p></div>
        <form className="ds-find" role="search" onSubmit={e=>{e.preventDefault(); applySearch(search);}}>
          <label className="ds-search"><Search size={16}/><input type="search" aria-label="Search sales orders" placeholder="SO number, customer or PO" value={search} onChange={e=>{setSearch(e.target.value); if(!e.target.value) applySearch("");}}/></label>
          <button type="submit" className="btn btn--primary">Search</button>
          {(search||query.q)&&<button type="button" className="btn" onClick={()=>{setSearch("");applySearch("");}}>Clear</button>}
        </form>
      </header>
      <div className="ds-filter" aria-label="Filter orders">{[["all","All orders",total??"…"],["attention","Needs attention",attention.length]].map(([key,label,count])=><button key={key} type="button" aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label} <span>{count}</span></button>)}</div>
      {all && register.error ? <div className="ds-empty" role="alert">Could not load sales orders. <button className="btn" onClick={register.reload}>Retry</button></div>
       : all && register.loading ? <Skeleton height={160}/> : visible.length ? visible.map(i=><article className="ds-order" key={i._id}>
        <div className="ds-identity"><strong>{i.number}</strong><span>{i.customer||"—"}</span>{(i.customerPoNumber||i.title)&&<small>{i.customerPoNumber ? "PO "+i.customerPoNumber : i.title}</small>}{i.engineer?.name&&<small>{i.engineer.name}</small>}{i.dueDate&&<small>Due {fmtDate(i.dueDate)}</small>}</div>
        <div className="ds-step"><StatusPill value={i.flags?.overdue?"Overdue":i.flags?.unassigned?"Not assigned":i.flags?.revision?"Revision requested":i.stage||i.status||"—"} tone={i.flags?.overdue?"alert":urgent(i)?"warn":"info"}/>{i.step && <StepTrack step={i.step} attention={Boolean(urgent(i))}/>}</div>
        <Link className="btn btn--primary ds-action" to={i.link||desk} data-section={i.flags?.unassigned && head ? "received" : undefined}>{i.flags?.unassigned&&head?"Assign / start":i.step?designNextStep(i.step).label:"View order"} <ArrowRight size={14}/></Link>
      </article>):<p className="ds-empty">{query.q?"No matching sales orders.":"No sales orders in this view."}</p>}
      {all && pages>1 && !register.error && <nav className="ds-pages" aria-label="Sales order pages">
        <button className="btn" disabled={page<=1 || register.loading} onClick={()=>changePage(page-1)}>Previous</button>
        <span aria-live="polite">Page {page} of {pages}</span>
        <button className="btn" disabled={page>=pages || register.loading} onClick={()=>changePage(page+1)}>Next</button>
      </nav>}
    </section>
    <section className="ds-shortcuts"><h2>Other design work</h2><nav aria-label="Other design work">{shortcuts.map(({to,icon:Icon,label,detail})=><Link to={to} key={to}><span className="ds-icon"><Icon size={19}/></span><span><strong>{label}</strong>{detail&&<small>{detail}</small>}</span><ArrowRight size={15}/></Link>)}</nav></section>
  </div>;
}
