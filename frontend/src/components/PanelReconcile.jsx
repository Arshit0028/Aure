import { useState } from "react";
import { CheckCircle2, CircleAlert, FileSpreadsheet, Scale } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton, fmtNum } from "./primitives.jsx";
import { downloadXlsx } from "../lib/downloadXlsx.js";
import "../styles/panel-orders.css";

/**
 * Quantities reconciliation of a panel order (round 114): for every panel line, the BOQ (or the
 * quotation's panel BOM), the BOM the line carries and the work orders on it — item by item. The
 * BOM must carry each item's BOQ quantity for one panel (all feeders together), and the work orders
 * the BOM × the panels on them. Read-only; the workbook gives every line and item for checking
 * against the customer's BOQ.
 */
export default function PanelReconcile({ orderId }) {
  const toast = useToast();
  const { data, loading } = useResource(orderId ? `/panel-orders/orders/${orderId}/reconcile` : null, null, { live: ["WorkOrder", "Bom", "SalesOrder"] });
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Skeleton height={90} />;
  if (!data || !data.summary.lines) return null;
  const s = data.summary;
  const bad = data.lines.filter((x) => x.status.key === "DIFF");
  const waiting = data.lines.filter((x) => x.status.key === "NO_BOM" || x.status.key === "UNMATCHED");
  const allOk = s.ok === s.lines;
  const download = async () => {
    setBusy(true);
    try { await downloadXlsx(`/panel-orders/orders/${orderId}/reconcile.xlsx`, "Reconciliation.xlsx"); }
    catch (e) { toast.error(e?.response?.data?.error?.message || e.message); }
    finally { setBusy(false); }
  };
  return (
    <Panel
      title={<span className="pnl-h"><Scale size={15} /> Quantities: BOQ = BOM = work orders</span>}
      actions={<button type="button" className="btn btn-sm" disabled={busy} onClick={download}><FileSpreadsheet size={13} /> {busy ? "Preparing…" : "Reconciliation (Excel)"}</button>}
    >
      <div className={`pnl-rec ${allOk ? "pnl-rec--ok" : bad.length ? "pnl-rec--bad" : ""}`} role="status">
        {allOk ? <CheckCircle2 size={18} /> : <CircleAlert size={18} />}
        <div>
          <b>{allOk ? `Every line agrees — ${s.ok} of ${s.lines}` : `${s.ok} of ${s.lines} line(s) agree${bad.length ? ` · ${bad.length} differ` : ""}${waiting.length ? ` · ${waiting.length} not checked yet (no BOM)` : ""}`}</b>
          <div className="pnl-rec__facts">
            <span>Panels: ordered {fmtNum(s.panelsOrdered, 0)}{s.panelsInBoq != null ? ` · in the BOQ ${fmtNum(s.panelsInBoq, 0)}` : ""} · on work orders {fmtNum(s.panelsOnWorkOrders, 0)}</span>
            <span>Component rows {fmtNum(s.componentRows, 0)} · material quantity for the order {fmtNum(s.boqUnitsAll, 0)}</span>
            <span>Differences: {s.differences}</span>
          </div>
        </div>
      </div>
      {bad.length > 0 && (
        <div style={{ overflowX: "auto", marginTop: 10 }}>
          <table className="table pnl-table">
            <thead><tr><th>#</th><th>Panel</th><th>Item</th><th className="right">BOQ, one panel</th><th className="right">BOM, one panel</th><th className="right">Panels on WOs</th><th className="right">WO required</th></tr></thead>
            <tbody>
              {bad.flatMap((x) => (x.diffs.length ? x.diffs : [{ item: { sku: "", name: x.status.label }, boqPerPanel: null }]).slice(0, 20).map((d, i) => (
                <tr key={`${x.lineId}-${i}`}>
                  <td className="pnl-muted">{x.lineNo}</td><td>{x.panel}</td>
                  <td><span className="mono-xs">{d.item.sku}</span> {d.item.name}</td>
                  <td className="right pnl-mini">{d.boqPerPanel ?? "—"}</td><td className="right pnl-mini">{d.bomPerPanel ?? "—"}</td>
                  <td className="right pnl-mini">{d.woPanels ?? "—"}</td><td className="right pnl-mini">{d.woRequired ?? "—"}</td>
                </tr>
              )))}
            </tbody>
          </table>
        </div>
      )}
      {waiting.length > 0 && !bad.length && <p className="pnl-muted" style={{ margin: "8px 0 0" }}>Lines without a BOM are checked as soon as their BOM is made.</p>}
    </Panel>
  );
}
