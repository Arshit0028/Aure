import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp, Scale } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { Panel } from "./primitives.jsx";
import LineBomView, { lineBomUrl } from "./LineBomView.jsx";
import "../styles/panel-orders.css";

/**
 * On the work order (round 115): its order line's BOM, reconciled — the BOQ (or quotation) for one
 * panel = the BOM = what this work order requires against its BOM × its quantity. The status is in
 * the title; ▼ opens the items, ▲ closes them. Opens by itself when something differs. Shows nothing
 * to someone who may not read it.
 */
export default function WorkOrderLineBom({ woId }) {
  const { data, error } = useResource(lineBomUrl({ woId }), null, { live: ["WorkOrder", "Bom", "SalesOrder"], quiet: true });
  const [open, setOpen] = useState(false);
  const key = data?.status?.key;
  useEffect(() => { if (key === "DIFF" || (data?.focus?.differences || 0) > 0) setOpen(true); }, [key, data?.focus?.differences]);
  if (error || !data) return null;
  const tone = key === "OK" ? "ok" : key === "DIFF" ? "bad" : "wait";
  return (
    <Panel
      title={(
        <span className="pnl-h">
          <Scale size={15} aria-hidden="true" /> Reconciled BOM
          <span className={`lbv-chip lbv-head--${tone}`} style={{ marginLeft: 4 }}>{data.status?.label}</span>
        </span>
      )}
      actions={(
        <span className="pnl-inline">
          {data.order && data.line?.lineId && (
            <Link className="btn btn-ghost btn-sm" to={`/sales/orders/${data.order._id}?line=${data.line.lineId}`}>{data.order.number} · line {data.line.lineNo}</Link>
          )}
          <button type="button" className="lbv-toggle" aria-expanded={open} aria-controls={`wo-bom-${woId}`}
            aria-label={open ? "Hide the reconciled BOM" : "Show the reconciled BOM"} onClick={() => setOpen((v) => !v)}>
            {open ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
          </button>
        </span>
      )}
    >
      {open ? <div id={`wo-bom-${woId}`}><LineBomView woId={woId} data={data} /></div> : (
        <p className="lbv-empty-note" style={{ margin: 0 }}>
          {data.kind === "PANEL" ? `${data.panel || data.line?.description}: ${data.facts?.items ?? 0} item(s) from ${data.source?.label || "the panel BOM"}` : data.kind === "BOM" ? `${data.facts?.items ?? 0} item(s) on ${data.bom?.label}` : "No BOM yet"}
          {data.focus?.differences != null ? ` · this work order ${data.focus.differences ? `differs on ${data.focus.differences} item(s)` : "agrees with its BOM"}` : ""}
          {" "}— open ▼ for every item.
        </p>
      )}
    </Panel>
  );
}
