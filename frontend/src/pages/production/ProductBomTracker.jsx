import { Link, useParams } from "react-router-dom";
import { Building2, CircleAlert, Layers } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, Skeleton, EmptyState, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { BomStatusPill } from "../../components/BomStatus.jsx";
import "../../styles/panel-orders.css";

/**
 * A product's BOMs by customer (round 114). For an HT / LT panel product — "LT PCC panel" — every
 * customer who ordered it, each order and line (PCC PANEL-1 … 12), the BOM that line is built to
 * and the work orders building it. Read-only: the BOM and the work order open in their own screens.
 */
export default function ProductBomTracker() {
  const { id } = useParams();
  const { data, loading, error } = useResource(`/panel-orders/products/${id}`, null, { live: ["Bom", "WorkOrder", "SalesOrder"] });
  if (loading && !data) return <Skeleton height={360} />;
  if (error && !data) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Could not load this product."}</div>;
  if (!data) return null;
  const { product, summary, customers, library } = data;
  return (
    <>
      <PageHeader
        eyebrow={<Link to="/production/boms/products" className="pnl-back">BOM status by product</Link>}
        title={<span className="pnl-h"><Layers size={18} /> {product.name}</span>}
        subtitle={`${product.sku} · ${product.group} — which customer, which BOM, which work order`}
      />
      <div className="pnl-tiles">
        <div className="pnl-tile"><span>Customers</span><b>{summary.customers}</b></div>
        <div className="pnl-tile"><span>BOMs</span><b>{summary.boms}</b><small>{summary.approved} approved</small></div>
        <div className="pnl-tile"><span>Work orders</span><b>{summary.workOrders}</b><small>{summary.open} open</small></div>
      </div>
      <Panel title={<span className="pnl-h"><Building2 size={15} /> By customer</span>} padded={false}>
        {!customers.length ? <EmptyState title="Not ordered yet" body="When a customer orders this product, its BOM and work orders show here." /> : customers.map((c, i) => (
          <details key={c.customer?._id || `none-${i}`} className="pnl-cust" open={i === 0}>
            <summary>
              <span className="pnl-cust__name"><Building2 size={14} /> {c.customer?.name || "No customer (stock)"}</span>
              <span className="pnl-cust__facts">{c.orders.length} order(s) · {fmtNum(c.units, 0)} ordered · {c.workOrders} work order(s){c.boms ? ` · ${c.boms} BOM(s) of theirs` : ""}</span>
            </summary>
            <div className="pnl-cust__body">
              {c.orders.map((o) => (
                <div key={o._id || o.number} className="pnl-order">
                  <h5>{o._id ? <Link to={`/production/panel-orders/${o._id}`}>{o.number}</Link> : o.number}{o.date && <span className="pnl-muted">{fmtDate(o.date)}</span>}</h5>
                  <div style={{ overflowX: "auto" }}>
                    <table className="table pnl-table">
                      <thead><tr><th>#</th><th>Line</th><th className="right">Qty</th><th>BOM</th><th>Work orders</th></tr></thead>
                      <tbody>{o.lines.map((l, j) => (
                        <tr key={l.lineId || j}>
                          <td className="pnl-muted">{l.lineNo || "—"}</td>
                          <td>{l.description || "—"}</td>
                          <td className="right pnl-mini">{fmtNum(l.quantity, 0)}</td>
                          <td>{l.bom ? <><Link to={`/production/boms/${l.bom._id}`} className="pnl-mini">{l.bom.label}</Link> <BomStatusPill state={{ status: l.bom.status }} /> <span className="pnl-muted">{l.bom.components} items{l.bom.orderSpecific ? " · this order's" : ""}</span></> : <span className="pnl-muted">No BOM yet</span>}</td>
                          <td><span className="pnl-wos">{l.workOrders.length ? l.workOrders.map((w) => <Link key={w._id} className="pnl-wo" to={`/production/work-orders/${w._id}`} title={`${w.quantity} · ${w.stage} · built ${w.produced}`}>{w.number} · {w.stage}</Link>) : <span className="pnl-muted">—</span>}</span></td>
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          </details>
        ))}
      </Panel>
      {library.length > 0 && (
        <Panel title="Library BOMs (any customer)">
          <ul className="pnl-note" style={{ display: "grid", gap: 4, listStyle: "none", padding: 0 }}>
            {library.map((b) => <li key={b._id}><Link to={`/production/boms/${b._id}`}>{b.label}</Link> <BomStatusPill state={{ status: b.status }} /> <span className="pnl-muted">{b.components} items</span></li>)}
          </ul>
        </Panel>
      )}
    </>
  );
}
