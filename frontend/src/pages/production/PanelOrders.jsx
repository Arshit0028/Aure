import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, CircleAlert, FileSpreadsheet, LayoutGrid, List, Search } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import "../../styles/panel-orders.css";
import "../../styles/easy-workspace.css";

/**
 * Panel orders (round 114) — every sales order with HT / LT panel lines and where it stands:
 * BOMs made, lines on work orders, panels built and dispatched. One click to the order's panels
 * board, where production works the order a panel at a time or all at once.
 */
export default function PanelOrders() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [viewMode, setViewMode] = useState("cards");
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
        <div className="pnl-filters" style={{ justifyContent: "space-between" }}>
          <label className="pnl-search" style={{ marginLeft: 0 }}>
            <Search size={14} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Order, customer or PO no." aria-label="Find an order" />
          </label>
          <div className="prod-view-toggle" role="group" aria-label="View layout">
            <button type="button" className={viewMode === "cards" ? "is-on" : ""} onClick={() => setViewMode("cards")}><LayoutGrid size={13} /> Cards</button>
            <button type="button" className={viewMode === "list" ? "is-on" : ""} onClick={() => setViewMode("list")}><List size={13} /> List</button>
          </div>
        </div>
        {error && !data ? <div className="dsk-error" role="alert"><CircleAlert size={14} /> {error.message}</div>
          : loading && !data ? <TableSkeleton rows={6} cols={7} />
          : !rows.length ? <EmptyState title="No panel order yet" body="An order with HT / LT panel lines — from a quotation's panel BOM or a customer's BOQ — shows here." />
          : viewMode === "cards" ? (
            <div className="prod-card-grid prod-card-grid--wide">
              {rows.map((o) => (
                <article
                  key={o._id}
                  className="prod-card prod-card--click"
                  tabIndex={0}
                  onClick={() => navigate(`/production/panel-orders/${o._id}`)}
                  onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) navigate(`/production/panel-orders/${o._id}`); }}
                >
                  <div className="prod-card__head">
                    <div style={{ minWidth: 0 }}>
                      <Link className="prod-card__id" to={`/production/panel-orders/${o._id}`} onClick={(e) => e.stopPropagation()}>{o.number}</Link>
                      <div className="prod-card__sub">{fmtDate(o.date)}{o.customerPoNumber ? ` · PO ${o.customerPoNumber}` : ""}</div>
                    </div>
                    <div className="prod-card__badges">
                      <span className="prod-card__floor">{o.source === "BOQ" ? "BOQ" : "Quotation"}</span>
                      {!o.confirmed && <StatusPill value="Not confirmed" tone="warn" />}
                    </div>
                  </div>

                  <div className="prod-card__product">
                    <strong>{o.customer?.name || "—"}</strong>
                    <span>{fmtNum(o.units, 0)} panel{Number(o.units) === 1 ? "" : "s"} across {o.panelLines} line(s)</span>
                  </div>

                  <div className="prod-card__metrics">
                    <div className="prod-card__metric">
                      <small>BOMs</small>
                      <strong>{o.withBom}/{o.panelLines}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(o.withBom, o.panelLines)}%` }} /></div>
                    </div>
                    <div className="prod-card__metric">
                      <small>On work orders</small>
                      <strong>{o.linesWithWo}/{o.lines}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(o.linesWithWo, o.lines)}%` }} /></div>
                    </div>
                    <div className="prod-card__metric">
                      <small>Built</small>
                      <strong>{fmtNum(o.built, 0)}/{fmtNum(o.units, 0)}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(o.built, o.units)}%` }} /></div>
                    </div>
                    <div className="prod-card__metric">
                      <small>Dispatched</small>
                      <strong>{fmtNum(o.dispatched, 0)}/{fmtNum(o.units, 0)}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(o.dispatched, o.units)}%` }} /></div>
                    </div>
                  </div>

                  <div className="prod-card__foot" onClick={(e) => e.stopPropagation()}>
                    <span className="muted" style={{ fontSize: 12 }}>{pct(o.built, o.units)}% built</span>
                    <Link className="btn btn--primary btn--sm" to={`/production/panel-orders/${o._id}`}>
                      Open panels board <ArrowRight size={13} />
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          ) : (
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
