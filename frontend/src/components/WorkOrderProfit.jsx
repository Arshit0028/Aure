import { TrendingUp } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import { Panel, Skeleton, fmtMoney } from "./primitives.jsx";

/**
 * Profit on one work order — admin and finance only (profit.read; the server
 * refuses everyone else). Revenue is the sales-order line (net of discount,
 * before GST), or what has been invoiced once invoices exist. Planned cost is
 * the work order's cost sheet when finalised, else its BOM at today's rates
 * plus routing; actual cost is the WO costing page's: material issued at batch
 * cost less returns, labour as posted on production entries, and overheads
 * from the cost sheet's heads (else the flat overhead %).
 */
export default function WorkOrderProfit({ woId }) {
  const { can } = useAuth();
  const allowed = can("profit.read");
  const { data: p, loading } = useResource(allowed ? `/bom-engineering/work-orders/${woId}/profit` : null);
  if (!allowed) return null;
  if (loading && !p) return <Panel title="Profit"><Skeleton height={90} /></Panel>;
  if (!p) return null;
  const row = (label, a, b, strong) => (
    <tr className={strong ? "is-strong" : ""}><td>{label}</td><td className="right cell-num">{a}</td><td className="right cell-num">{b}</td></tr>
  );
  const tone = (m) => (m == null ? "" : m < 0 ? "cr-late" : m < 10 ? "warn-text" : "ok-text");
  return (
    <Panel title={<><TrendingUp size={15} /> Profit — admin &amp; finance only</>}>
      <div className="muted cr-small" style={{ marginBottom: 8 }}>
        Revenue {fmtMoney(p.invoiced > 0 ? p.invoiced : p.revenue)} ({p.revenueBasis === "INVOICED" ? "invoiced" : "order value"}, before GST)
        {p.soLine?.costingNumber ? ` · priced from ${p.soLine.costingNumber}` : ""}
      </div>
      <table className="grid-table">
        <thead><tr><th /><th className="right">Planned</th><th className="right">Actual so far</th></tr></thead>
        <tbody>
          {row("Material", fmtMoney(p.planned.material), fmtMoney(p.actual.material))}
          {row("Labour / machine", fmtMoney(p.planned.labour), fmtMoney(p.actual.labour))}
          {(p.planned.overhead > 0 || p.actual.overhead > 0) && row("Overheads", fmtMoney(p.planned.overhead), fmtMoney(p.actual.overhead))}
          {row("Total cost", fmtMoney(p.planned.total), fmtMoney(p.actual.total), true)}
          {row("Profit", <span className={tone(p.planned.marginPct)}>{fmtMoney(p.planned.profit)}</span>, <span className={tone(p.actual.marginPct)}>{p.actual.profit == null ? "no cost booked yet" : fmtMoney(p.actual.profit)}</span>, true)}
          {row("Margin", p.planned.marginPct == null ? "—" : `${p.planned.marginPct}%`, p.actual.marginPct == null ? "—" : `${p.actual.marginPct}%`, true)}
        </tbody>
      </table>
      {p.materialIssuedPct != null && <div className="muted cr-small" style={{ marginTop: 6 }}>Material issued so far: {p.materialIssuedPct}% of planned. Actual profit is final when the work order is complete.</div>}
    </Panel>
  );
}
