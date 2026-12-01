import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CircleAlert, FileSpreadsheet, LayoutGrid, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import "../../styles/panel-orders.css";

/**
 * Panel orders (round 114) — every sales order with HT / LT panel lines and where it stands:
 * BOMs made, lines on work orders, panels built and dispatched. One click to the order's panels
 * board, where production works the order a panel at a time or all at once.
 */
export default function PanelOrders() {
  const { can } = useAuth();
  const [q, setQ] = useState("");
  const params = useMemo(() => ({ q: q.trim() || undefined, limit: 200 }), [q]);
  const { data, loading, error } = useResource("/panel-orders/orders", params, { live: ["SalesOrder", "WorkOrder", "Bom"] });
  const rows = data || [];
  const pct = (a, b) => (b ? Math.round((Math.min(a, b) / b) * 100) : 0);
  return (
    <>
      <PageHeader
        eyebrow="Production"
        title={<span className="pnl-h"><LayoutGrid size={18} /> Panel orders</span>}
        subtitle="HT / LT panel orders: the panel BOM written once — at the quotation or in the customer's BOQ — made into each line's BOM and carried to its work order."
        actions={can("sales.create", "sales.update") ? <Link className="btn btn-signal" to="/sales/orders/from-boq"><FileSpreadsheet size={14} /> New order from a panel BOQ</Link> : null}
      />
      <Panel padded={false}>
        <div className="pnl-filters"><label className="pnl-search" style={{ marginLeft: 0 }}><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Order, customer or PO no." aria-label="Find an order" /></label></div>
        {error && !data ? <div className="dsk-error" role="alert"><CircleAlert size={14} /> {error.message}</div>
          : loading && !data ? <TableSkeleton rows={6} cols={7} />
          : !rows.length ? <EmptyState title="No panel order yet" body="An order with HT / LT panel lines — from a quotation's panel BOM or a customer's BOQ — shows here." />
          : (
            <div style={{ overflowX: "auto" }}>
              <table className="table pnl-table">
                <thead><tr><th>Order</th><th>Customer</th><th className="right">Panels</th><th>BOMs</th><th>On work orders</th><th>Built</th><th>Dispatched</th><th>From</th></tr></thead>
                <tbody>
                  {rows.map((o) => (
                    <tr key={o._id}>
                      <td><Link to={`/production/panel-orders/${o._id}`}><b>{o.number}</b></Link><div className="pnl-muted" style={{ fontSize: 12 }}>{fmtDate(o.date)}{o.customerPoNumber ? ` · PO ${o.customerPoNumber}` : ""}</div>{!o.confirmed && <StatusPill value="Not confirmed" tone="warn" />}</td>
                      <td>{o.customer?.name || "—"}</td>
                      <td className="right pnl-mini">{fmtNum(o.units, 0)}<div className="pnl-muted" style={{ fontSize: 12 }}>{o.panelLines} line(s)</div></td>
                      <td className="pnl-mini">{o.withBom}/{o.panelLines}<div className="pnl-bar"><i style={{ width: `${pct(o.withBom, o.panelLines)}%` }} /></div></td>
                      <td className="pnl-mini">{o.linesWithWo}/{o.lines}<div className="pnl-bar"><i style={{ width: `${pct(o.linesWithWo, o.lines)}%` }} /></div></td>
                      <td className="pnl-mini">{fmtNum(o.built, 0)}/{fmtNum(o.units, 0)}<div className="pnl-bar"><i style={{ width: `${pct(o.built, o.units)}%` }} /></div></td>
                      <td className="pnl-mini">{fmtNum(o.dispatched, 0)}/{fmtNum(o.units, 0)}<div className="pnl-bar"><i style={{ width: `${pct(o.dispatched, o.units)}%` }} /></div></td>
                      <td>{o.source === "BOQ" ? "BOQ" : "Quotation"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Panel>
    </>
  );
}
