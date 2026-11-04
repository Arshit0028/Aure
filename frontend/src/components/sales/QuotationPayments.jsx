import { Link } from "react-router-dom";
import { Banknote, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { money, day, StatusChip } from "./primitives.jsx";

/**
 * Receipts and advances on an accepted quotation — where money is recorded.
 *
 * What the customer accepted, what has been received against it (posted by
 * Finance), what is waiting for Finance, what was adjusted against the order's
 * invoices, and what is left to receive. The trail runs lead → quotation →
 * receipts → order → invoices; each receipt opens on its own page.
 */
export default function QuotationPayments({ quotationId }) {
  const { can } = useAuth();
  const { data: p, loading, error } = useResource(`/sales/receipts/quotations/${quotationId}/payments`, null, { live: ["CustomerReceipt", "SalesInvoice", "SalesOrder"] });
  const back = encodeURIComponent(`/sales/quotations/${quotationId}`);
  const canRecord = can("accounts.create", "sales.create");

  return (
    <section className="card s-pay" id="payments">
      <div className="card__head" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}><Banknote size={15} aria-hidden="true" /> Receipts &amp; advances</h2>
        {p && <StatusChip status={p.paymentStatus} />}
        {p && canRecord && p.recordable > 0 && (
          <Link className="btn btn--primary btn--sm" style={{ marginLeft: "auto" }} to={`/sales/receipts/new?quotation=${quotationId}&back=${back}`}>
            <Plus size={13} /> Record receipt / advance
          </Link>
        )}
      </div>
      <div className="card__body">
        {loading && !p && <p className="s-muted">Loading…</p>}
        {error && !p && <p className="s-muted" role="alert">{error.message}</p>}
        {p && (
          <>
            <div className="s-stats s-pay__stats">
              <Stat label="Quotation value" value={money(p.quotationValue)} sub={(p.salesOrders || []).length > 1 || (p.salesOrder && p.orderValue == null)
                ? `${(p.salesOrders || [p.salesOrder]).length} order(s) ${money((p.salesOrders || [p.salesOrder]).reduce((t, o) => t + Number(o.value || 0), 0))}${p.quotation.status === "PARTIALLY_ORDERED" ? " · balance open" : ""}`
                : p.salesOrder && p.orderValue !== p.quotationValue ? `Order ${money(p.orderValue)}` : `${p.quotation.number}${p.quotation.revisionNo ? ` · Rev-${p.quotation.revisionNo}` : ""}`} />
              <Stat label="Received" value={money(p.received)} tone={p.received > 0 ? "good" : undefined} sub={p.awaitingFinance > 0 ? `+ ${money(p.awaitingFinance)} waiting for Finance` : "posted by Finance"} />
              <Stat label="Adjusted on invoices" value={money(p.adjusted)} sub={p.advanceHeld > 0 ? `${money(p.advanceHeld)} held as advance` : "nothing held"} />
              <Stat label="Balance receivable" value={money(p.balanceReceivable)} tone={p.balanceReceivable > 0 ? undefined : "good"} sub={p.advanceDue > 0 ? `Advance still due ${money(p.advanceDue)}` : p.proforma ? `Proforma ${p.proforma.number}` : ""} />
            </div>

            <ol className="s-pay__trail" aria-label="Trail">
              {p.lead && <li><Link to={`/sales/leads/${p.lead._id}`}>{p.lead.number}</Link></li>}
              <li><span className="mono">{p.quotation.number}</span> accepted{p.quotation.decisionAt ? ` ${day(p.quotation.decisionAt)}` : ""}</li>
              {p.proforma && <li><Link className="mono" to={`/sales/proforma/${p.proforma._id}`}>{p.proforma.number}</Link></li>}
              <li>{p.receipts.filter((r) => r.status !== "CANCELLED").length} receipt(s)</li>
              <li>{(p.salesOrders || []).length > 1
                ? p.salesOrders.map((o, i) => <span key={o._id}>{i ? ", " : ""}<Link to={`/sales/orders/${o._id}`}>{o.number}</Link></span>)
                : p.salesOrder ? <Link to={`/sales/orders/${p.salesOrder._id}`}>{p.salesOrder.number}</Link> : <span className="s-muted">order not punched yet</span>}</li>
              <li>{p.invoices.length ? `${p.invoices.length} invoice(s)` : <span className="s-muted">not invoiced yet</span>}</li>
            </ol>

            {p.receipts.length > 0 ? (
              <div className="s-pay__scroll">
                <table className="s-table">
                  <thead><tr><th>Receipt</th><th>Date</th><th>Mode · reference</th><th className="right">Amount</th><th>Status</th><th>Set against</th></tr></thead>
                  <tbody>{p.receipts.map((r) => (
                    <tr key={r._id} className={r.status === "CANCELLED" ? "s-pay__gone" : undefined}>
                      <td className="mono"><Link to={`/sales/receipts/${r._id}?back=${back}`}>{r.number}</Link></td>
                      <td>{day(r.date)}</td>
                      <td>{r.mode}{r.referenceNo ? ` · ${r.referenceNo}` : ""}{r.proformaNumber ? <div className="s-muted">against {r.proformaNumber}</div> : null}</td>
                      <td className="right num">{money(r.amount)}</td>
                      <td><StatusChip status={r.status} size="sm" />{r.journal ? <span className="s-muted"> {r.journal}</span> : null}</td>
                      <td>
                        {r.adjustments.filter((a) => !a.reversed).map((a, k) => (
                          <div key={k} className="s-pay__set">{money(a.amount)} → {a.invoice || "invoice"}{a.auto ? " (advance)" : ""}</div>
                        ))}
                        {r.unadjusted > 0 && <div className="s-muted">{money(r.unadjusted)} held as advance</div>}
                        {r.status === "DRAFT" && <div className="s-muted">waiting for Finance to post</div>}
                        {r.cancelReason && <div className="s-muted">cancelled: {r.cancelReason}</div>}
                      </td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            ) : (
              <p className="s-muted">Nothing received yet.{canRecord ? " Record each payment here as it arrives — advances wait in Advances from customers and are adjusted on the final invoice automatically." : ""}</p>
            )}

            {p.invoices.length > 0 && (
              <div className="s-pay__scroll" style={{ marginTop: 12 }}>
                <table className="s-table">
                  <thead><tr><th>Invoice</th><th>Date</th><th className="right">Invoice value</th><th className="right">Less advance</th><th className="right">Net payable</th><th className="right">Balance</th></tr></thead>
                  <tbody>{p.invoices.map((i) => (
                    <tr key={i._id}>
                      <td className="mono"><Link to={`/accounts/sales-invoices?invoice=${i._id}`}>{i.number}</Link></td>
                      <td>{day(i.date)}</td>
                      <td className="right num">{money(i.total)}</td>
                      <td className="right num">{i.advanceAdjusted ? `− ${money(i.advanceAdjusted)}` : "—"}</td>
                      <td className="right num">{money(i.netPayable)}</td>
                      <td className="right num">{money(i.balance)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value, sub, tone }) {
  return (
    <div className={`s-stat${tone ? ` s-stat--${tone}` : ""}`}>
      <div className="s-stat__label">{label}</div>
      <div className="s-stat__value num">{value}</div>
      {sub ? <div className="s-stat__sub">{sub}</div> : null}
    </div>
  );
}
