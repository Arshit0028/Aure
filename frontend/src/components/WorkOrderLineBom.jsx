import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp, Printer, Scale } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { Panel, fmtNum } from "./primitives.jsx";
import LineBomView, { lineBomUrl } from "./LineBomView.jsx";
import { materialByItem } from "../lib/workOrderBomView.js";
import "../styles/panel-orders.css";

const num = v => v == null ? "—" : fmtNum(v, 6);
export default function WorkOrderLineBom({ woId, wo, availability, children }) {
  const { data, error, loading, reload } = useResource(lineBomUrl({ woId }), null, { live: ["WorkOrder", "Bom", "SalesOrder"], quiet: true });
  const [open, setOpen] = useState(true);
  const printable = useRef(null);
  const material = useMemo(() => materialByItem(availability), [availability]);
  // Do not hide saved components that a reconciliation response omitted.
  const fallback = wo?.components || [];
  const reconciledIds = new Set((data?.rows || []).map(r=>String(r.item?._id || "")));
  const missing = fallback.filter(c=>!reconciledIds.has(String(c.item?._id || c.item || "")));
  const hasRows = !error && Boolean(data?.rows?.length) && missing.length === 0;
  const print = () => {
    if (!printable.current) return;
    const win = window.open("", "_blank");
    if (!win) { window.alert("Allow pop-ups to print the BOM."); return; }
    win.opener = null;
    const d = win.document;
    d.title = `Reconciled BOM — ${wo?.number || ""}`;
    const style = d.createElement("style");
    style.textContent = "body{font:11px system-ui;color:#111;margin:20px}h1{font-size:18px}table{width:100%;border-collapse:collapse}th,td{padding:6px;border:1px solid #ddd;vertical-align:top;text-align:left}thead{display:table-header-group}tr{break-inside:avoid}small,span{overflow-wrap:anywhere}small{display:block}a{color:inherit;text-decoration:none}button,input,.lbv-only{display:none!important}.lbv-head,.lbv-facts{margin:8px 0}.lbv-chip{margin-right:6px}@page{size:A4 landscape;margin:12mm}";
    d.head.append(style);
    const h = d.createElement("h1"); h.textContent = `BOM — ${wo?.number || ""}`;
    const note = d.createElement("p"); note.textContent = hasRows ? (data?.status?.label || "Reconciliation") : "Work-order requirement only — reconciliation not available";
    const copy = printable.current.cloneNode(true);
    copy.querySelectorAll("button,input").forEach(el => el.remove());
    d.body.append(h,note,copy);
    win.focus(); win.print();
  };
  const status = loading ? "Checking reconciliation…" : hasRows ? (data?.status?.label || "Review reconciliation") : "Reconciliation unavailable or incomplete";
  return <Panel title={<span className="pnl-h"><Scale size={15}/> Reconciled BOM <span className="lbv-chip">{status}</span></span>}
    actions={<span className="pnl-inline">
      {data?.order && data.line?.lineId && <Link className="btn btn-ghost btn-sm" to={`/sales/orders/${data.order._id}?line=${data.line.lineId}`}>{data.order.number} · line {data.line.lineNo}</Link>}
      <button type="button" className="btn btn-sm" disabled={!open || (!hasRows && !fallback.length) || loading} onClick={print}><Printer size={14}/> Print BOM</button>
      <button type="button" className="lbv-toggle" aria-expanded={open} onClick={() => setOpen(v=>!v)} aria-label={open ? "Collapse BOM" : "Expand BOM"}>{open ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}</button>
    </span>}>
    {children}
    {(error || (!loading && missing.length > 0)) && <p role="alert" className="muted">Reconciliation is unavailable or does not cover every saved component. The work-order requirement is shown below; review the mismatch before release. <button type="button" className="btn btn-sm" onClick={reload}>Retry</button></p>}
    {open && <div ref={printable}>
      {hasRows ? <LineBomView woId={woId} data={data} material={material} /> :
        <><p className="lbv-empty-note">{loading ? "Checking the order-line BOM. " : "No complete reconciled order-line BOM is available. "}These are the saved work-order components, not a reconciliation result.</p>
          {fallback.length > 0 && <div className="table-wrap"><table className="grid-table"><thead><tr><th>Item</th><th>Required</th><th>Issued</th><th>Returned</th><th>Allocated free</th><th>Shortage</th></tr></thead><tbody>
          {fallback.map((c,i)=>{const a=(availability||[]).find(x=>String(x.component)===String(c._id));return <tr key={String(c._id||i)}><td>{c.item?.name || c.item?.sku || "Component"}<small className="muted">{c.item?.sku}</small></td><td>{num(c.requiredQty)}</td><td>{num(c.issuedQty||0)}</td><td>{num(c.returnedQty||0)}</td><td>{num(a?.allocatedFree)}</td><td>{num(a?.shortage)}</td></tr>})}</tbody></table></div>}
        </>}
    </div>}
  </Panel>;
}
