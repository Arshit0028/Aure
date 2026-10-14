import { useState } from "react";
import { Link } from "react-router-dom";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney } from "../../components/primitives.jsx";

/** Profit per work order — admin and finance only (profit.read). */
export default function Profitability() {
  const { can } = useAuth();
  const [status, setStatus] = useState("ALL");
  const { data, loading } = useResource(can("profit.read") ? "/bom-engineering/profit" : null, { status }, { live: true });
  if (!can("profit.read")) return <EmptyState title="Not available" body="Profit is visible to admin and finance only." />;
  const rows = data?.rows || [];
  const t = data?.totals;
  return (
    <>
      <PageHeader eyebrow="Finance" title="Profit by work order" subtitle="Revenue (invoiced, else order value, before GST) against planned and actual cost. Visible to admin and finance only." />
      {t && (
        <div className="ps-grid" style={{ marginBottom: 12 }}>
          <div className="ps-stat"><dt>Revenue</dt><dd>{fmtMoney(t.revenue)}</dd></div>
          <div className="ps-stat"><dt>Actual cost</dt><dd>{fmtMoney(t.actualCost)}</dd></div>
          <div className="ps-stat"><dt>Profit</dt><dd className={t.profit < 0 ? "cr-late" : ""}>{t.profit == null ? "—" : fmtMoney(t.profit)}</dd>{t.notStartedCount > 0 && <div className="muted cr-small">{t.notStartedCount} WO with no cost booked yet not counted</div>}</div>
          <div className="ps-stat"><dt>Margin</dt><dd>{t.marginPct == null ? "—" : `${t.marginPct}%`}</dd></div>
          <div className="ps-stat"><dt>Planned profit</dt><dd>{fmtMoney(t.plannedProfit)}</dd></div>
        </div>
      )}
      <Panel padded={false}>
        <div className="queue-bar"><div className="queue-views">
          {[["ALL", "All"], ["OPEN", "In progress"], ["DONE", "Completed"]].map(([k, l]) => <button key={k} className={`chip${status === k ? " is-on" : ""}`} onClick={() => setStatus(k)}>{l}</button>)}
        </div></div>
        {loading && !data && <Skeleton height={200} />}
        {data && !rows.length && <EmptyState title="No work orders" />}
        {rows.length > 0 && (
          <div className="table-wrap"><table className="grid-table">
            <thead><tr><th>Work order</th><th>Product</th><th className="right">Revenue</th><th className="right">Planned cost</th><th className="right">Actual cost</th><th className="right">Profit</th><th className="right">Margin</th><th className="right">Planned margin</th></tr></thead>
            <tbody>{rows.map((r) => {
              const rev = r.invoiced > 0 ? r.invoiced : r.revenue;
              return (
                <tr key={r.workOrder._id}>
                  <td><Link to={`/production/work-orders/${r.workOrder._id}`} className="mono-xs">{r.workOrder.number}</Link><div className="muted cr-small">{r.workOrder.salesOrderNumber || "no order"} · {r.workOrder.status}</div></td>
                  <td>{r.workOrder.item?.name}</td>
                  <td className="right cell-num">{fmtMoney(rev)}<div className="muted cr-small">{r.revenueBasis === "INVOICED" ? "invoiced" : "order"}</div></td>
                  <td className="right cell-num">{fmtMoney(r.planned.total)}</td>
                  <td className="right cell-num">{fmtMoney(r.actual.total)}</td>
                  <td className={`right cell-num ${r.actual.profit < 0 ? "cr-late" : ""}`}>{r.actual.profit == null ? <span className="muted cr-small">no cost booked yet</span> : fmtMoney(r.actual.profit)}</td>
                  <td className="right">{r.actual.marginPct == null ? "—" : `${r.actual.marginPct}%`}</td>
                  <td className={`right ${r.planned.marginPct < 0 ? "cr-late" : "muted"}`} title={r.planned.marginPct < 0 ? "Planned cost is above the selling price" : undefined}>{r.planned.marginPct == null ? "—" : `${r.planned.marginPct}%`}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </Panel>
    </>
  );
}
