import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney, fmtDate } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { CostBuckets, CostDocuments } from "../../components/finance/OrderCosting.jsx";
import "../../styles/dispatch.css";
import "../../styles/costing.css";

/**
 * Profit by sales order — admin and finance only (profit.read).
 *
 * The customer is invoiced on the sales order, so revenue is the order's
 * invoices (before GST) — the order value until every line is invoiced. The
 * cost is every work order made for the order (material, labour, overheads —
 * the WO costing page's figures) plus the order's service POs, freight and
 * expenses. Open an order for its cost by bucket (estimated vs actual), what is
 * missing, its invoices, work orders and the documents behind every figure.
 */
const pctText = (v) => (v == null ? "—" : `${v}%`);

export default function Profitability() {
  const { can } = useAuth();
  const [status, setStatus] = useState("ALL");
  const [open, setOpen] = useState({});
  const { data, loading, error } = useResource(can("profit.read") ? "/bom-engineering/profit/sales-orders" : null, { status }, { live: true });
  if (!can("profit.read")) return <EmptyState title="Not available" body="Profit is visible to admin and finance only." />;
  const rows = data?.rows || [];
  const t = data?.totals;
  const stock = data?.forStock || [];
  return (
    <>
      <PageHeader eyebrow="Finance" title="Profit by sales order"
        subtitle="Per sales order: revenue → design finalised cost → actual cost → cost variance → actual profit → margin. Revenue is the order's invoices before GST (the order value until fully invoiced); the design cost is what Design finalised and management approved; actual cost is the order's work orders (material issued, labour posted, overheads) plus its service POs, freight and expenses." />
      {t && (
        <div className="ps-grid" style={{ marginBottom: 12 }}>
          <div className="ps-stat"><dt>Revenue</dt><dd>{fmtMoney(t.revenue)}</dd><div className="muted cr-small">invoiced {fmtMoney(t.invoiced)} of {fmtMoney(t.orderValue)}</div></div>
          <div className="ps-stat"><dt>Design finalised cost</dt><dd>{fmtMoney(t.designCost)}</dd><div className="muted cr-small">approved baseline on {t.designOrders} order(s)</div></div>
          <div className="ps-stat"><dt>Actual cost</dt><dd>{fmtMoney(t.actualCost)}</dd><div className="muted cr-small">planned {fmtMoney(t.plannedCost)}</div></div>
          <div className="ps-stat"><dt>Cost variance</dt><dd className={t.costVariance > 0 ? "cr-late" : ""}>{t.costVariance > 0 ? "+" : ""}{fmtMoney(t.costVariance)}</dd><div className="muted cr-small">actual − design cost, where both exist</div></div>
          <div className="ps-stat"><dt>Profit</dt><dd className={t.profit < 0 ? "cr-late" : ""}>{t.profit == null ? "—" : fmtMoney(t.profit)}</dd>{t.notStartedOrders > 0 && <div className="muted cr-small">{t.notStartedOrders} order(s) with no cost booked yet not counted</div>}</div>
          <div className="ps-stat"><dt>Margin</dt><dd>{pctText(t.marginPct)}</dd></div>
          <div className="ps-stat"><dt>Planned profit</dt><dd className={t.plannedProfit < 0 ? "cr-late" : ""}>{fmtMoney(t.plannedProfit)}</dd></div>
          <div className="ps-stat"><dt>Received</dt><dd>{fmtMoney(t.received)}</dd><div className="muted cr-small">to collect {fmtMoney(t.toCollect)}</div></div>
          <div className="ps-stat"><dt>Services · freight · expenses</dt><dd>{fmtMoney((t.servicesCost || 0) + (t.freightCost || 0) + (t.expensesCost || 0))}</dd><div className="muted cr-small">{fmtMoney(t.servicesCost)} · {fmtMoney(t.freightCost)} · {fmtMoney(t.expensesCost)} — inside actual cost</div></div>
          <div className="ps-stat"><dt>Cost data missing</dt><dd className={t.ordersMissingCost > 0 ? "cr-late" : ""}>{t.ordersMissingCost ?? 0}</dd><div className="muted cr-small">order(s) — open one to see what</div></div>
        </div>
      )}
      <Panel padded={false}>
        <div className="queue-bar"><div className="queue-views">
          {[["ALL", "All"], ["OPEN", "Not fully invoiced"], ["DONE", "Fully invoiced"]].map(([k, l]) => <button key={k} className={`chip${status === k ? " is-on" : ""}`} onClick={() => setStatus(k)}>{l}</button>)}
          {t && <span className="muted cr-small">{t.orders} order(s)</span>}
        </div></div>
        {loading && !data && <Skeleton height={200} />}
        {error && !data && <div className="dsk-error" role="alert">{error.message}</div>}
        {data && !rows.length && <EmptyState title="No sales orders" body="Confirmed sales orders appear here with their invoices and the cost of their work orders." />}
        <ul className="dsk-orders">
          {rows.map((r) => {
            const id = r.salesOrder._id;
            const isOpen = Boolean(open[id]);
            return (
              <li key={id} className="dsk-order">
                <div className="dsk-order__head">
                  <button type="button" className="dsk-order__toggle" aria-expanded={isOpen} aria-controls={`pf-${id}`} onClick={() => setOpen((o) => ({ ...o, [id]: !o[id] }))}>
                    <ChevronDown size={16} className={`dsk-chev${isOpen ? " is-open" : ""}`} aria-hidden="true" />
                    <span>
                      <b className="mono-xs">{r.salesOrder.number}</b> <span className="dsk-order__cust">{r.salesOrder.customer?.name}</span>
                      <div className="muted cr-small">{r.workOrders.length} work order{r.workOrders.length === 1 ? "" : "s"} · {r.invoices.length} invoice{r.invoices.length === 1 ? "" : "s"} · {fmtDate(r.salesOrder.date)}
                        {(() => { const n = (r.costing?.missing || []).filter((m) => m.severity === "warn").length; return n ? <> · <span className="oc-flag" title={(r.costing.missing || []).filter((m) => m.severity === "warn").map((m) => m.message).join("\n")}><AlertTriangle size={11} aria-hidden="true" /> {n} cost gap{n === 1 ? "" : "s"}</span></> : null; })()}
                      </div>
                    </span>
                  </button>
                  <span className="dsk-order__meta">
                    <span title={r.revenueBasis === "INVOICED" ? "Fully invoiced — revenue is the invoices" : `Order value until fully invoiced (invoiced so far ${fmtMoney(r.invoiced)})`}>
                      Revenue <b>{fmtMoney(r.revenue)}</b> <span className="muted cr-small">{r.revenueBasis === "INVOICED" ? "invoiced" : `order · ${fmtMoney(r.invoiced)} invoiced`}</span>
                    </span>
                    <span>Design cost <b>{r.designCost != null ? fmtMoney(r.designCost) : "—"}</b> <span className="muted cr-small">{r.designBasis === "APPROVED" ? "approved" : r.designBasis === "AWAITING_APPROVAL" ? "awaiting approval" : "not finalised"}</span></span>
                    <span>Actual <b>{fmtMoney(r.actualCost)}</b>{r.costVariance != null && <span className={`muted cr-small${r.costVariance > 0 ? " cr-late" : ""}`}> {r.costVariance > 0 ? "+" : ""}{fmtMoney(r.costVariance)} vs design</span>}</span>
                    {r.profit == null
                      ? <span className="pill">no cost booked yet · planned {pctText(r.plannedMarginPct)}</span>
                      : r.workOrders.every((w) => ["COMPLETED", "CLOSED"].includes(w.status))
                        ? <span className={`pill ${r.profit < 0 ? "pill--bad" : "pill--ok"}`}>Profit {fmtMoney(r.profit)} · {pctText(r.marginPct)}</span>
                        : <span className={`pill${r.profit < 0 ? " pill--bad" : ""}`} title="Work is still open — more cost will be booked">So far {fmtMoney(r.profit)} · cost on {r.costedWorkOrders} of {r.workOrders.length} WO · planned {pctText(r.plannedMarginPct)}</span>}
                  </span>
                </div>
                {isOpen && (
                  <div id={`pf-${id}`} className="dsk-lines">
                    <div className="ps-grid" style={{ margin: "6px 0 10px" }}>
                      <div className="ps-stat"><dt>Order value</dt><dd>{fmtMoney(r.orderValue)}</dd><div className="muted cr-small">before GST</div></div>
                      <div className="ps-stat"><dt>Invoiced</dt><dd>{fmtMoney(r.invoiced)}</dd><div className="muted cr-small">{r.fullyInvoiced ? "fully invoiced" : "not fully invoiced"}</div></div>
                      <div className="ps-stat"><dt>Design finalised cost</dt><dd>{r.designCost != null ? fmtMoney(r.designCost) : "—"}</dd><div className="muted cr-small">{r.designBasis === "APPROVED" ? `approved · round ${r.designRound}` : r.designBasis === "AWAITING_APPROVAL" ? "awaiting management" : "not finalised by Design yet"}</div></div>
                      <div className="ps-stat"><dt>Expected profit</dt><dd className={r.expectedProfit < 0 ? "cr-late" : ""}>{r.expectedProfit != null ? fmtMoney(r.expectedProfit) : "—"}</dd><div className="muted cr-small">revenue − design cost · {pctText(r.expectedMarginPct)}</div></div>
                      <div className="ps-stat"><dt>Cost variance</dt><dd className={r.costVariance > 0 ? "cr-late" : ""}>{r.costVariance != null ? `${r.costVariance > 0 ? "+" : ""}${fmtMoney(r.costVariance)}` : "—"}</dd><div className="muted cr-small">{r.costVariancePct != null ? `${pctText(r.costVariancePct)} of the design cost${r.costComplete ? "" : " (to date)"}` : "after cost is booked against an approved design cost"}</div></div>
                      <div className="ps-stat"><dt>Planned profit</dt><dd className={r.plannedProfit < 0 ? "cr-late" : ""}>{fmtMoney(r.plannedProfit)}</dd><div className="muted cr-small">work orders' planned cost · {pctText(r.plannedMarginPct)}</div></div>
                      <div className="ps-stat"><dt>Received</dt><dd>{fmtMoney(r.money?.received)}</dd><div className="muted cr-small">to collect {fmtMoney(r.money?.toCollect)}{r.money?.awaitingFinance > 0 ? ` · ${fmtMoney(r.money.awaitingFinance)} awaiting Finance` : ""}</div></div>
                      <div className="ps-stat"><dt>Actual profit</dt><dd className={r.profit < 0 ? "cr-late" : ""}>{r.profit != null ? fmtMoney(r.profit) : "—"}</dd><div className="muted cr-small">revenue − actual cost · {pctText(r.marginPct)}{r.costComplete ? "" : " (to date)"}</div></div>
                    </div>
                    <CostBuckets row={r} />
                    <h4 className="cr-small" style={{ margin: "4px 0" }}>Invoices on this order</h4>
                    {r.invoices.length ? (
                      <div className="table-wrap"><table className="grid-table compact grid-table--stack">
                        <thead><tr><th>Invoice</th><th>Date</th><th>Shipment</th><th className="right">Before GST</th><th className="right">Total</th><th className="right">Received</th><th className="right">Balance</th></tr></thead>
                        <tbody>{r.invoices.map((i) => (
                          <tr key={i._id}>
                            <td data-label="Invoice" className="mono-xs">{i.number}</td>
                            <td data-label="Date">{fmtDate(i.date)}</td>
                            <td data-label="Shipment" className="muted">{i.shipmentNumber || i.workOrderNumber || "—"}</td>
                            <td data-label="Before GST" className="right cell-num">{fmtMoney(i.taxable)}</td>
                            <td data-label="Total" className="right cell-num">{fmtMoney(i.total)}</td>
                            <td data-label="Received" className="right cell-num">{fmtMoney(i.paid)}</td>
                            <td data-label="Balance" className="right cell-num">{fmtMoney(i.balance)}</td>
                          </tr>
                        ))}</tbody>
                      </table></div>
                    ) : <p className="muted cr-small">Not invoiced yet — revenue is the order value.</p>}
                    <h4 className="cr-small" style={{ margin: "10px 0 4px" }}>Work orders for this order</h4>
                    {r.workOrders.length ? (
                      <div className="table-wrap"><table className="grid-table compact grid-table--stack">
                        <thead><tr><th>Work order</th><th>Product</th><th className="right">Line value</th><th className="right">Planned cost</th><th className="right">Actual cost</th><th className="right">Material issued</th></tr></thead>
                        <tbody>{r.workOrders.map((w) => (
                          <tr key={w._id}>
                            <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} className="mono-xs">{w.number}</Link><div className="muted cr-small">{w.status} · {w.quantity} nos</div></td>
                            <td data-label="Product"><ItemCell item={w.item} /></td>
                            <td data-label="Line value" className="right cell-num">{fmtMoney(w.lineValue)}</td>
                            <td data-label="Planned cost" className="right cell-num">{fmtMoney(w.plannedCost)}<div className="muted cr-small">{w.plannedSource === "WO_COST_SHEET" ? "cost sheet" : "BOM at rates"}</div></td>
                            <td data-label="Actual cost" className="right cell-num">{w.costStarted ? fmtMoney(w.actualCost) : <span className="muted cr-small">none booked</span>}</td>
                            <td data-label="Material issued" className="right">{pctText(w.materialIssuedPct)}</td>
                          </tr>
                        ))}</tbody>
                      </table></div>
                    ) : <p className="muted cr-small">No work order raised for this order.</p>}
                    <CostDocuments soId={id} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Panel>
      {stock.length > 0 && (
        <Panel title="Work orders made for stock" padded={false}>
          <p className="muted cr-small" style={{ margin: "8px 14px" }}>No sales order — cost only, not counted in any order&apos;s profit.</p>
          <div className="table-wrap"><table className="grid-table compact grid-table--stack">
            <thead><tr><th>Work order</th><th>Product</th><th className="right">Planned cost</th><th className="right">Actual cost</th></tr></thead>
            <tbody>{stock.map((w) => (
              <tr key={w._id}>
                <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} className="mono-xs">{w.number}</Link><div className="muted cr-small">{w.status} · {w.quantity} nos</div></td>
                <td data-label="Product"><ItemCell item={w.item} /></td>
                <td data-label="Planned cost" className="right cell-num">{fmtMoney(w.plannedCost)}</td>
                <td data-label="Actual cost" className="right cell-num">{fmtMoney(w.actualCost)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Panel>
      )}
    </>
  );
}
