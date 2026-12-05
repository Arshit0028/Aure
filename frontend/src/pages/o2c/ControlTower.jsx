import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CircleAlert, ExternalLink, Lock, RefreshCw } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { StageStatus, Answer, words } from "./common.jsx";
import { JourneyStepper, Facts } from "./journey.jsx";
import { DOC_SHORT } from "./OrderDocuments.jsx";
import { openDocument } from "../../api/businessDocumentsApi.js";
import { OrderNextStep } from "./OrderAutomation.jsx";
import PanelOrderCard from "../../components/PanelOrderCard.jsx";
import "../../styles/dispatch.css";

/**
 * SO control tower — one sales order from receipt to closure, read-only.
 *
 * Everything here comes from the departments' own records (GET /api/o2c/orders/:id/tower), joined
 * on the sales order: Sales' order and documents, Design's design no., BOM and drawings and the
 * cost it finalised, Production's work orders, Quality's inspections and PDI, Dispatch's shipments
 * and papers, Accounts' invoices and receipts. Nothing is entered here — each department works in
 * its own module, and this view updates from it.
 */

/** Where each stage's work is done (navigation only). */
const DESK = {
  SO_RECEIVED: { label: "Sales order", perm: ["sales.read"], href: (id) => `/sales/orders/${id}` },
  DESIGN: { label: "Design job", perm: ["design.read"], href: (id) => `/design/orders/${id}` },
  PRODUCTION: { label: "Production handovers", perm: ["production.read"], href: () => "/production/handovers" },
  QUALITY: { label: "Quality inspections", perm: ["quality.read"], href: () => "/quality/inspections" },
  DISPATCH: { label: "Dispatch desk", perm: ["dispatch.read"], href: () => "/dispatch/desk" },
  INVOICE: { label: "Sales invoices", perm: ["accounts.read"], href: () => "/accounts/sales-invoices" },
  PAYMENT: { label: "Receivables", perm: ["accounts.read"], href: () => "/accounts/receivables" },
  CLOSED: { label: "Sales order", perm: ["sales.read"], href: (id) => `/sales/orders/${id}` },
};
const VERDICT_TONE = { PASS: "ok", FAIL: "alert", PARTIAL: "warn", PENDING: "neutral" };
const PAY = { NOT_DUE: ["Not invoiced yet", "neutral"], DUE: ["Payment due", "info"], PART_PAID: ["Part paid", "info"], OVERDUE: ["Overdue", "alert"], PAID: ["Paid", "ok"] };
const INV = { NOT_INVOICED: ["Not invoiced", "neutral"], PARTLY_INVOICED: ["Partly invoiced", "info"], INVOICED: ["Invoiced", "ok"] };
const pctText = (v) => (v == null ? "—" : `${fmtNum(v, 1)}%`);
const FileLink = ({ f }) => (f?.url ? <a href={f.url} target="_blank" rel="noreferrer">{f.name}</a> : <span>{f?.name || "—"}</span>);

import { joinWorkOrders, filterWorkOrders, pageOf, workOrderCounts } from "../../lib/towerPresentation.js";
import "../../styles/tower-detail.css";

const TABS = [["overview","Overview"],["sales","Sales"],["design","Design & costing"],["materials","Store & purchase"],["work","Work orders"],["quality","Quality"],["dispatch","Dispatch"],["accounts","Accounts"],["documents","Documents"],["history","History"]];
const quantityText = v => v == null || !Number.isFinite(Number(v)) ? "—" : fmtNum(v, 6);
function Metric({label,value,note}) {
  return <div className="ctd-metric"><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>;
}
function Pager({page,onPage,onSize}) {
  return <div className="ctd-pager"><label>Rows per page <select value={page.size} onChange={e=>onSize(Number(e.target.value))}>{[10,25,50].map(n=><option key={n} value={n}>{n}</option>)}</select></label>
    <span aria-live="polite">{page.total ? page.start+1 : 0}–{page.end} of {page.total}</span>
    <button type="button" className="btn btn--sm" disabled={page.index===0} onClick={()=>onPage(page.index-1)}>Previous</button><button type="button" className="btn btn--sm" disabled={page.index+1>=page.pages} onClick={()=>onPage(page.index+1)}>Next</button></div>;
}
function PagedList({rows,label,render}) {
  const [index,setIndex]=useState(0),[size,setSize]=useState(10);
  const page=pageOf(rows,index,size);
  return <section><h3 className="twr-sub">{label} ({rows.length})</h3>{rows.length ? <ul className="twr-history">{page.rows.map((r,i)=>render(r,page.start+i))}</ul> : <p className="twr-empty">No records.</p>}{rows.length>0&&<Pager page={page} onPage={setIndex} onSize={v=>{setSize(v);setIndex(0)}}/>}</section>;
}
function WorkRegister({rows,can}) {
  const [search,setSearch]=useState(""),[floor,setFloor]=useState(""),[material,setMaterial]=useState(""),[stage,setStage]=useState("");
  const [index,setIndex]=useState(0),[size,setSize]=useState(10);
  const filtered=useMemo(()=>filterWorkOrders(rows,{search,floor,material,stage}),[rows,search,floor,material,stage]);
  const page=pageOf(filtered,index,size);
  const options=(key)=>[...new Set(rows.map(r=>r[key]).filter(Boolean))].sort();
  const change=(setter)=>(e)=>{setter(e.target.value);setIndex(0)};
  return <Panel title="Work-order register" actions={<span className="twr-small twr-muted">{rows.length} records</span>}>
    <div className="ctd-filters">
      <label>Search work order, product or BOM<input type="search" value={search} onChange={change(setSearch)} placeholder="WO number, SKU, BOM…" /></label>
      <label>Shop floor<select value={floor} onChange={change(setFloor)}><option value="">All visible floors</option>{options("shopfloor").map(v=><option key={v}>{v}</option>)}</select></label>
      <label>Material status<select value={material} onChange={change(setMaterial)}><option value="">All statuses</option>{options("materialStatus").map(v=><option key={v} value={v}>{words(v)}</option>)}</select></label>
      <label>Production stage<select value={stage} onChange={change(setStage)}><option value="">All stages</option>{options("productionStage").map(v=><option key={v} value={v}>{words(v)}</option>)}</select></label>
    </div>
    {!page.total ? <p className="twr-empty">No work orders match the selected filters.</p> : <div className="ctd-table-scroll"><table className="twr-table">
      <thead><tr><th>Work order / product</th><th>Shop floor</th><th>BOM / design revision</th><th>Material</th><th className="num">Built / planned</th><th>Stage / plan</th></tr></thead>
      <tbody>{page.rows.map(w=><tr key={w.id}>
        <td data-label="Work order"><div>{can("production.read")&&w.hasProduction ? <Link to={`/production/work-orders/${w.id}`} className="ctd-wo-link">{w.number}</Link> : <b>{w.number}</b>}<div className="twr-muted twr-small">{w.item?.name || "—"}{w.item?.sku ? ` · ${w.item.sku}`:""}</div></div></td>
        <td data-label="Shop floor">{w.shopfloor || "—"}</td>
        <td data-label="BOM / design"><div>{w.bom ? <>{can("production.read")&&w.bom._id?<Link className="ctd-wo-link" to={`/production/boms/${w.bom._id}`}>{w.bom.number}</Link>:w.bom.number}<div className="twr-small">v{w.bom.version ?? "—"} · {words(w.bom.status)}</div></>:"No BOM recorded"}{w.designNo && <div className="twr-small">{w.designNo}{w.revision? ` · ${w.revision.revisionNo || "—"} ${words(w.revision.status)}`:""}</div>}{w.drawings.length>0&&<details><summary>{w.drawings.length} drawing(s)</summary><div className="twr-links">{w.drawings.map((f,i)=><FileLink key={i} f={f}/>)}</div></details>}</div></td>
        <td data-label="Material">{w.materialStatus?<StatusPill value={words(w.materialStatus)} tone={["SHORTAGE","PARTIAL"].includes(w.materialStatus)?"warn":"neutral"}/>:"Not available"}</td>
        <td data-label="Built / planned" className="num">{quantityText(w.producedQty)} / {quantityText(w.quantity)}</td>
        <td data-label="Stage / plan"><div>{words(w.productionStage) || "—"}<div className="twr-small twr-muted">{words(w.status)}{w.sentToQualityAt?` · to Quality ${fmtDate(w.sentToQualityAt)}`:""}</div><div className="twr-small">{w.plannedStart?`${fmtDate(w.plannedStart)} → ${w.plannedEnd?fmtDate(w.plannedEnd):"—"}`:"Not planned"}</div></div></td>
      </tr>)}</tbody></table></div>}
    <Pager page={page} onPage={setIndex} onSize={v=>{setSize(v);setIndex(0)}}/>
  </Panel>;
}
function Materials({rows,steps,openRegister}) {
  const counts=workOrderCounts(rows);
  const materialSteps=steps.filter(s=>["O2C-402","O2C-403","O2C-404","O2C-405","O2C-406","O2C-407"].includes(s.code));
  return <><Panel title="Material readiness by work order">
    <div className="ctd-metrics">{[["Not checked",counts.unchecked],["Shortage / partial",counts.short],["Available",counts.available],["Issued",counts.issued],["Other / unknown",counts.other]].map(([label,value])=><Metric key={label} label={label} value={value}/>)}</div>
    <p className="twr-muted twr-small">Counts are work orders, not mixed material quantities. A material marked available is not necessarily issued. Check the source material records for quantities, reservations and receipts.</p><button type="button" className="btn" onClick={openRegister}>Review work-order materials</button>
    </Panel><Panel title="Procurement and store workflow">{counts.unchecked+counts.other>0&&<p className="o2c-note" role="note">Material checks are incomplete on {counts.unchecked+counts.other} work order(s). Recorded workflow decisions below do not establish availability for the entire order.</p>}{!materialSteps.length?<p className="twr-empty">No material workflow steps returned.</p>:<div className="ctd-step-list">{materialSteps.map(s=><section key={s.code}><div className="ctd-step-title"><b>{s.name}</b><StageStatus status={s.status}/></div>{s.summary&&<p className="twr-muted twr-small">{s.summary}</p>}{s.evidence?.length>0&&<details><summary>{s.evidence.length} source reference(s)</summary><div className="twr-links">{s.evidence.map((e,i)=><Link key={i} to={e.href}>{e.label}</Link>)}</div></details>}</section>)}</div>}</Panel></>;
}

export default function ControlTower() {
  const {id}=useParams();
  return <TowerOrder key={id} id={id}/>;
}
function TowerOrder({id}) {
  const {can}=useAuth();
  const [tab,setTab]=useState("overview");
  const {data:t,loading,error,refreshing,reload}=useResource(`/o2c/orders/${id}/tower`,null,{reportLiveError:true,quiet:true,live:["SalesOrder","WorkOrder","Bom","DesignRevision","OrderLifecycle","MaterialRequest","PurchaseOrder","GoodsReceipt","MaterialIssue","Shipment","SalesInvoice","Inspection","CustomerReceipt"]});
  const rows=useMemo(()=>joinWorkOrders(t?.production?.workOrders,t?.design?.workOrders),[t]);
  if (loading&&!t) return <Skeleton height={360}/>;
  if (error || !t) return <div className="dsk-error" role="alert"><CircleAlert size={15}/>{error ? "Could not verify this order. Previously loaded details are hidden until the server responds successfully." : "This order could not be loaded."} <button type="button" className="btn btn--sm" disabled={refreshing || loading} onClick={reload}>Retry</button> <Link className="btn btn--sm" to="/o2c">Return to Control Tower</Link></div>;
  const {order,current,design,production,quality,dispatch,finance,profitability}=t;
  if (!order||!current||!design||!production||!quality||!dispatch||!finance) return <div role="alert" className="dsk-error">Incomplete order response. <button type="button" className="btn" onClick={reload}>Retry</button></div>;
  const counts=workOrderCounts(rows);
  const desk=DESK[current.journey];
  const route=t.routing;
  const handover=design.productionHandover;
  const showParallel=Boolean(!["CANCELLED","CLOSED"].includes(order.status) && current.journey!=="CLOSED" && (route?.parallelPlanning || (handover?.at && current.journey==="DESIGN")));
  const attention=t.attention||[];
  return <div className="ctd-workspace">
    <PageHeader eyebrow={<Link to="/o2c" className="dsk-back"><ArrowLeft size={13}/> SO control tower</Link>}
      title={<>{order.number}<span className="o2c-head-pills"><StatusPill value={words(order.status)}/>{!t.enforced&&<StatusPill value="Tracked before go-live" tone="neutral"/>}</span></>}
      subtitle={`${order.customer?.name || ""}${order.customerPoNumber?` · PO ${order.customerPoNumber}`:""} · ${fmtDate(order.date)}`}
      actions={<div className="ctd-header-actions"><button type="button" className="btn" disabled={refreshing} onClick={reload}><RefreshCw size={14}/> {refreshing?"Refreshing…":"Refresh"}</button>{can("sales.read")&&<Link className="btn" to={`/sales/orders/${order._id}`}>Open sales order</Link>}</div>}/>
    {refreshing&&<p role="status" className="twr-small twr-muted">Refreshing order information…</p>}
    <section className="ctd-metrics" aria-label="Order summary">
      <Metric label="Delivery commitment" value={order.deliveryDate?fmtDate(order.deliveryDate):"Not set"}/>
      <Metric label="Order value (with GST)" value={order.grandTotal==null?"Not available":fmtMoney(order.grandTotal)} note={Number(order.grandTotal)===0?"Zero recorded — verify commercial value":undefined}/>
      <Metric label="Order lines" value={order.lines?.length??"—"}/>
      <Metric label="Work orders" value={rows.length}/>
      <Metric label="BOM attached" value={`${counts.bom}/${rows.length}`} note="Work-order count; not approval"/>
      <Metric label="Jobs with material shortage" value={counts.short} note={`${counts.unchecked} not checked · ${counts.other} unknown`}/>
    </section>
    <JourneyStepper journey={t.journey} current={current.journey}/>
    <nav className="ctd-nav" aria-label="Order departments">{TABS.map(([key,label])=><button key={key} type="button" aria-pressed={tab===key} className={`ctd-nav-button${tab===key?" is-active":""}`} onClick={()=>setTab(key)}>{label}</button>)}</nav>
    <section className="ctd-content" aria-label={TABS.find(([k])=>k===tab)?.[1]||"Order overview"}>
    {tab==="overview"&&<>
      {showParallel&&<Panel title="Production and Design responsibilities"><div className="ctd-lanes"><div><b>Production</b><p>{handover?.acknowledgedAt?"Handover acknowledged":handover?.at?"Handover recorded":"Temporary parallel planning available"}</p><small>Material, BOM and required technical release checks still apply.</small>{can("production.read")&&<Link className="btn btn--sm" to="/production/work-orders?view=incoming">Production planning <ArrowRight size={13}/></Link>}</div><div><b>Design &amp; costing</b><p>{design.technicalReview?.status==="CLEARED"?"Technical review cleared":design.technicalReview?.status?"Technical review needs attention":"Technical review not recorded"}</p><small>Costing: {words(design.costingStatus)||"Not recorded"}. {route?.parallelPlanning&&route?.until?`Temporary planning window until ${fmtDateTime(route.until)}.`:"Outstanding Design records remain visible."}</small>{can("design.read")&&<Link className="btn btn--sm" to={`/design/orders/${order._id}`}>Open design job</Link>}</div></div></Panel>}
      <Panel title="Recorded workflow follow-up">
        <div className="twr-now" role="status"><span className="twr-now__stage">{current.label}</span><StageStatus status={current.status}/><span className="twr-muted">{current.department}{current.person?` · ${current.person}`:""}</span><span className="twr-small">{current.step}{current.summary?` — ${current.summary}`:""}</span>{desk&&can(...desk.perm)&&current.journey!=="CLOSED"&&<Link className="btn btn--sm" to={desk.href(order._id)}>Open {desk.label.toLowerCase()} <ArrowRight size={13}/></Link>}</div>
        {showParallel&&<p className="twr-small twr-muted">The tracked follow-up is not necessarily a stop on Production planning. Review the actual work-order release status.</p>}
        {current.journey!=="CLOSED"&&<OrderNextStep orderId={order._id}/>}
      </Panel>
      <PanelOrderCard orderId={order._id}/>
      <Panel title="Department summary"><div className="ctd-metrics">{[["Work orders with output",counts.withOutput,"work"],["Material issued",counts.issued,"materials"],["Inspections",quality.inspections.length,"quality"],["PDI / test reports",quality.pdiReports.length,"quality"],["Shipment records",dispatch.shipments.length,"dispatch"],["Invoice records",finance.invoices.length,"accounts"]].map(([label,value,target])=><button type="button" className="ctd-metric ctd-metric-button" key={label} onClick={()=>setTab(target)}><span>{label}</span><strong>{value}</strong><small>View records →</small></button>)}</div></Panel>
      {attention.length>0&&<Panel title={`Needs attention (${attention.length})`}><div className="ctd-step-list">{attention.slice(0,5).map((a,i)=><section key={i}><b>{a.name}</b><p className="twr-small twr-muted">{a.summary}</p></section>)}</div><button type="button" className="btn" onClick={()=>setTab("history")}>See detailed workflow</button></Panel>}
    </>}
    {tab==="sales"&&(<Panel title="Sales order">
          <Facts rows={[
            ["Customer", order.customer?.name], ["Customer PO", order.customerPoNumber ? `${order.customerPoNumber}${order.customerPoDate ? ` · ${fmtDate(order.customerPoDate)}` : ""}` : null],
            ["Order date", fmtDate(order.date)], ["Delivery date", order.deliveryDate ? fmtDate(order.deliveryDate) : null],
            ["Order value (with GST)", fmtMoney(order.grandTotal)], ["Taxable value", fmtMoney(order.taxableValue)],
            ["Sales owner", order.owner], ["Confirmed", order.confirmedAt ? fmtDate(order.confirmedAt) : "Not yet"],
          ]} />
          <PagedList key={order._id} rows={order.lines || []} label="Sales order lines" render={(l,i)=><li key={i}>{l.item || "Unnamed item"} <span className="twr-muted">× {quantityText(l.quantity)}</span></li>} />
        </Panel>)}
    {tab==="design"&&(<Panel title="Design">
          <Facts rows={[
            ["Received from Sales", design.handover ? `${fmtDate(design.handover.at)} · ${design.handover.byName || "—"}` : null],
            ["Acknowledged", design.handover?.acknowledgedAt ? `${fmtDate(design.handover.acknowledgedAt)} · ${design.handover.acknowledgedByName || "—"}` : design.handover ? "Not yet" : null],
            ["Technical review", design.technicalReview ? `${design.technicalReview.status === "CLEARED" ? "Complete" : "Clarification needed"} · ${design.technicalReview.byName || "—"}` : null],
            ["Cost status", words(design.costingStatus)],
            ["Engineering frozen", design.freeze ? `${fmtDate(design.freeze.at)} · ${design.freeze.byName || "—"}` : null],
            ["Handed to Production", design.productionHandover ? `${fmtDate(design.productionHandover.at)} · ${design.productionHandover.byName || "—"}` : null],
          ]} />
          <p className="twr-muted">BOM revisions, drawings and work-order status are available together in the work-order register.</p>
          <button type="button" className="btn" onClick={()=>setTab("work")}>Open work-order register <ArrowRight size={13}/></button>
          {t.sees?.designCost && (
            <>
              <div className="twr-sub">Design finalised cost</div>
              {design.finalizedCost ? (
                <Facts rows={[
                  ["Cost", fmtMoney(design.finalizedCost.totalCost)],
                  ["Order value (before GST)", fmtMoney(design.finalizedCost.orderValue)],
                  ["Margin", `${fmtMoney(design.finalizedCost.margin)} · ${pctText(design.finalizedCost.marginPct)}`],
                  ["Status", design.finalizedCost.basis === "APPROVED" ? `Approved by ${design.finalizedCost.decidedByName || "—"} ${fmtDate(design.finalizedCost.decidedAt)}` : `Round ${design.finalizedCost.round} awaiting management`],
                ]} />
              ) : <p className="twr-empty">Design has not finalised the cost yet.</p>}
            </>
          )}
        </Panel>)}
    {tab==="materials"&&<Materials rows={rows} steps={t.steps||[]} openRegister={()=>setTab("work")}/>}
    {tab==="work"&&<>{production.planning&&<p className="twr-small twr-muted">Planning recorded {fmtDate(production.planning.at)} by {production.planning.byName||"—"}</p>}<WorkRegister rows={rows} can={can}/></>}
    {tab==="quality"&&(<Panel title="Quality">
          <div className="twr-sub">PDI and test reports</div>
          {!quality.pdiReports.length ? <p className="twr-empty">No PDI report uploaded yet.</p> : (
            <ul className="o2c-list">{quality.pdiReports.map((r, i) => (
              <li key={i}><div className="o2c-list__head"><b>{words(r.type).toUpperCase() === "PDI" ? "PDI" : words(r.type)}</b>{r.number && <span className="twr-small">No. {r.number}</span>}<span className="twr-muted twr-small">{r.inspection}{r.workOrder ? ` · ${r.workOrder}` : ""} · {fmtDate(r.issuedAt)}</span></div>
                {r.file && <div className="twr-links"><FileLink f={r.file} /></div>}</li>
            ))}</ul>
          )}
          <div className="twr-sub">Inspections</div>
          {!quality.inspections.length ? <p className="twr-empty">No inspection on the order's work orders yet.</p> : (
            <table className="twr-table">
              <thead><tr><th>Inspection</th><th>Stage</th><th>Result</th><th>Date</th></tr></thead>
              <tbody>{quality.inspections.map((i) => (
                <tr key={i._id}>
                  <td data-label="Inspection"><b>{i.number}</b><div className="twr-muted twr-small">{i.workOrder}</div></td>
                  <td data-label="Stage">{words(i.stage)}</td>
                  <td data-label="Result"><StatusPill value={words(i.verdict)} tone={VERDICT_TONE[i.verdict] || "neutral"} /></td>
                  <td data-label="Date" className="twr-small">{fmtDate(i.at)}{i.inspector ? ` · ${i.inspector}` : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {quality.openRework.length > 0 && <p className="o2c-note">Rework open: {quality.openRework.map((r) => `${r.number} (${words(r.status)})`).join(", ")}</p>}
        </Panel>)}
    {tab==="dispatch"&&(<Panel title="Dispatch">
          {!dispatch.shipments.length ? <p className="twr-empty">Nothing dispatched yet.</p> : dispatch.shipments.map((s) => (
            <div key={s._id} style={{ marginBottom: 12 }}>
              <div className="o2c-list__head"><b>{s.number}</b><StatusPill value={words(s.status)} tone={["POSTED", "COMPLETED"].includes(s.status) ? "ok" : "info"} /><span className="twr-muted twr-small">{quantityText(s.quantity)} unit(s){s.deliveredAt ? ` · delivered ${fmtDate(s.deliveredAt)}` : s.gateOutAt ? ` · left ${fmtDate(s.gateOutAt)}` : ""}</span></div>
              <Facts rows={[
                ["Packing list", s.packingListNo ? `${s.packingListNo}${s.packages ? ` · ${s.packages} package(s)` : ""}` : null],
                ["Delivery challan", s.challanNumber], ["Gate pass", s.gatePass],
                ["Transporter", s.transporter], ["Vehicle", s.vehicleNumber],
                ["LR / GR", s.lrNumber ? `${s.lrNumber}${s.lrDate ? ` · ${fmtDate(s.lrDate)}` : ""}` : null],
                ["E-way bill", s.ewayBillNumber || (s.ewayExemptReason ? `Exempt — ${s.ewayExemptReason}` : null)],
                ["Invoice", s.invoiceNumber],
              ]} />
              {s.documents.length > 0 && <div className="twr-links" style={{ marginTop: 6 }}>{s.documents.map((d, i) => <span key={i}><span className="twr-muted">{words(d.kind)}:</span> <FileLink f={d} /></span>)}</div>}
            </div>
          ))}
        </Panel>)}
    {tab==="accounts"&&<><Panel title="Invoice and payment">
          <div className="o2c-list__head" style={{ marginBottom: 8 }}>
            <StatusPill value={INV[finance.invoiceStatus]?.[0] || words(finance.invoiceStatus)} tone={INV[finance.invoiceStatus]?.[1]} />
            <StatusPill value={PAY[finance.paymentStatus]?.[0] || words(finance.paymentStatus)} tone={PAY[finance.paymentStatus]?.[1]} />
          </div>
          <Facts rows={[["Invoiced", fmtMoney(finance.totals.invoiced)], ["Received", fmtMoney(finance.totals.received)], ["Outstanding", fmtMoney(finance.totals.outstanding)], ["Overdue", finance.totals.overdue ? fmtMoney(finance.totals.overdue) : null]]} />
          {finance.invoices.length > 0 && (
            <table className="twr-table" style={{ marginTop: 8 }}>
              <thead><tr><th>Invoice</th><th className="num">Total</th><th className="num">Balance</th><th>Due</th></tr></thead>
              <tbody>{finance.invoices.map((i) => (
                <tr key={i._id}>
                  <td data-label="Invoice"><b>{i.number}</b><div className="twr-muted twr-small">{fmtDate(i.date)} · {words(i.status)}</div></td>
                  <td data-label="Total" className="num">{fmtMoney(i.total)}</td>
                  <td data-label="Balance" className="num">{fmtMoney(i.outstanding)}</td>
                  <td data-label="Due" className="twr-small">{fmtDate(i.dueDate)}{i.overdue ? " · overdue" : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {finance.receipts.length > 0 && <p className="twr-muted twr-small">Receipts: {finance.receipts.map((r) => `${r.number} ${fmtMoney(r.amount)}`).join(" · ")}</p>}
        </Panel><Panel title="Cost and margin">
          {!t.sees?.profit ? <p className="twr-empty"><Lock size={13} style={{ verticalAlign: -2 }} /> Cost and margin are shown to Finance and management.</p> : !profitability ? <p className="twr-empty">Not available for this order.</p> : (
            <>
              <ul className="twr-money">
                <li><div className="twr-money__label">Revenue</div><div className="twr-money__value">{fmtMoney(profitability.revenue)}</div><div className="twr-money__note">{profitability.revenueBasis === "INVOICED" ? "as invoiced, before GST" : "order value, before GST"}</div></li>
                <li><div className="twr-money__label">Design finalised cost</div><div className="twr-money__value">{profitability.designCost != null ? fmtMoney(profitability.designCost) : "—"}</div><div className="twr-money__note">{profitability.designBasis === "APPROVED" ? "approved baseline" : profitability.designBasis === "AWAITING_APPROVAL" ? "awaiting approval — not a baseline yet" : "not finalised yet"}</div></li>
                <li><div className="twr-money__label">Actual cost{profitability.costComplete ? "" : " to date"}</div><div className="twr-money__value">{profitability.costStarted ? fmtMoney(profitability.actualCost) : "—"}</div><div className="twr-money__note">material issued + labour booked</div></li>
                <li className={profitability.costVariance > 0 ? "is-bad" : profitability.costVariance < 0 ? "is-good" : ""}><div className="twr-money__label">Cost variance</div><div className="twr-money__value">{profitability.costVariance != null ? `${profitability.costVariance > 0 ? "+" : ""}${fmtMoney(profitability.costVariance)}` : "—"}</div><div className="twr-money__note">{profitability.costVariancePct != null ? `${profitability.costVariance > 0 ? "over" : "under"} the design cost by ${pctText(Math.abs(profitability.costVariancePct))}` : "after cost is booked against an approved baseline"}</div></li>
                <li className={profitability.actualProfit != null && profitability.actualProfit < 0 ? "is-bad" : ""}><div className="twr-money__label">Actual profit{profitability.costComplete ? "" : " to date"}</div><div className="twr-money__value">{profitability.actualProfit != null ? fmtMoney(profitability.actualProfit) : "—"}</div><div className="twr-money__note">expected {profitability.expectedProfit != null ? fmtMoney(profitability.expectedProfit) : "—"}</div></li>
                <li><div className="twr-money__label">Margin</div><div className="twr-money__value">{pctText(profitability.marginPct)}</div><div className="twr-money__note">expected {pctText(profitability.expectedMarginPct)}</div></li>
              </ul>
              {!profitability.costComplete && profitability.costStarted && <p className="twr-muted twr-small">Production is not finished: the actual cost and profit are to date.</p>}
            </>
          )}
        </Panel></>}
    {tab==="documents"&&(<Panel title="Documents">
          {!t.documents.length ? <p className="twr-empty">No documents yet.</p> : (
            <ul className="twr-history">{t.documents.map((d, i) => (
              <li key={i}>
                <span className="twr-muted">{d.group} · {DOC_SHORT[d.kind] || words(d.kind)}:</span>{" "}
                {d.businessDocument ? <button type="button" className="btn btn--ghost btn--sm" onClick={() => openDocument(d.businessDocument).catch(() => {})}>{d.name} <ExternalLink size={12} aria-hidden="true" /></button> : <FileLink f={d} />}
                {d.reference ? <span className="twr-muted twr-small"> · {d.reference}</span> : null}
                {d.approval ? <span className="twr-muted twr-small"> · {words(d.approval)}</span> : null}
              </li>
            ))}</ul>
          )}
        </Panel>)}
    {tab==="history"&&<><Panel title="Every step (O2C-101 … 707)">
          <details>
            <summary className="twr-small" style={{ cursor: "pointer" }}>Show the {t.steps.length} detailed steps and the documents behind them</summary>
            <ol className="twr-steps">{t.steps.map((s) => (
              <li key={s.code} className={s.code === current.code ? "is-current" : undefined}>
                <span className="o2c-code">{s.code}</span>
                <span>{s.name}<Answer answer={s.answer} /> <span className="twr-muted twr-small">{s.department}</span></span>
                <StageStatus status={s.status} />
                {(s.summary || s.by || s.at) && <span className="twr-steps__summary">{s.summary}{s.by ? ` · ${s.by}` : ""}{s.at ? ` · ${fmtDateTime(s.at)}` : ""}</span>}
                {(s.evidence || []).length > 0 && <span className="twr-steps__summary twr-links">{s.evidence.map((e) => <Link key={`${e.href}${e.label}`} to={e.href} title={e.kind}>{e.label}</Link>)}</span>}
              </li>
            ))}</ol>
          </details>
        </Panel><Panel title="Status history">
          {!t.history.length ? <p className="twr-empty">No events recorded on the order's workflow yet.</p> : (
            <PagedList rows={t.history} label="Recent recorded events" render={(h,i)=><li key={i}>{h.event}{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>}/>
          )}
        </Panel></>}
    </section>
  </div>;
}
