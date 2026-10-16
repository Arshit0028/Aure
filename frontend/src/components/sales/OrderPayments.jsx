import { Link } from "react-router-dom";
import { Banknote, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { fmtDate, fmtMoney } from "../primitives.jsx";
import { StatusChip } from "./primitives.jsx";

/**
 * Money on one sales order: the accepted quotation's value, the order value,
 * advance received (carried from the quotation's receipts), balance receivable,
 * payment status, invoiced (with the advance adjusted on each and the net
 * payable), and what is waiting for Finance to post. Money is recorded against
 * the order's quotation; an order punched without one takes it directly.
 */
export default function OrderPayments({ orderId }) {
  const { can } = useAuth();
  const { data: p, loading, error } = useResource(`/sales/receipts/orders/${orderId}/payments`, null, { live: ["CustomerReceipt", "SalesInvoice"] });
  const back = encodeURIComponent(`/sales/orders/${orderId}`);
  const recordTo = p?.quotation ? `/sales/receipts/new?quotation=${p.quotation._id}&back=${back}` : `/sales/receipts/new?salesOrder=${orderId}&back=${back}`;
  return (
    <section className="card">
      <div className="card__head" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}><Banknote size={15} aria-hidden="true" /> Invoices and payments</h2>
        {p && <StatusChip status={p.paymentStatus} size="sm" />}
        {p && can("sales.create", "accounts.create") && p.recordable > 0 && (
          <Link className="btn btn--ghost btn--sm" style={{ marginLeft: "auto" }} to={recordTo}><Plus size={13} /> Record receipt / advance</Link>
        )}
      </div>
      <div className="card__body">
        {loading && !p && <p className="s-muted">Loading…</p>}
        {error && !p && <p className="s-muted" role="alert">{error.message}</p>}
        {p && (
          <>
            {p.quotation && (
              <p className="s-muted" style={{ marginTop: 0 }}>
                Receipts are recorded against the accepted quotation <Link className="mono" to={`/sales/quotations/${p.quotation._id}#payments`}>{p.quotation.number}</Link> and carried to this order.
              </p>
            )}
            <dl className="kv">
              {p.quotation && <><dt>Quotation value</dt><dd className="cell-num">{fmtMoney(p.quotationValue)}</dd></>}
              <dt>Order value</dt><dd className="cell-num">{fmtMoney(p.orderValue)}</dd>
              <dt>Advance / received</dt><dd className="cell-num">{fmtMoney(p.advanceReceived)}</dd>
              <dt><b>Balance receivable</b></dt><dd className="cell-num"><b>{fmtMoney(p.balanceReceivable)}</b></dd>
              <dt>Invoiced</dt><dd className="cell-num">{fmtMoney(p.invoiced)}</dd>
              {p.advanceUnapplied > 0 && <><dt>Advance not yet invoiced</dt><dd className="cell-num">{fmtMoney(p.advanceUnapplied)}</dd></>}
              <dt>Balance on invoices</dt><dd className="cell-num">{fmtMoney(p.invoiceBalance)}</dd>
              {p.awaitingFinance > 0 && <><dt>Waiting for Finance to post</dt><dd className="cell-num">{fmtMoney(p.awaitingFinance)}</dd></>}
            </dl>
            {p.invoices.length > 0 && (
              <ul className="s-files">{p.invoices.map((i) => (
                <li key={i._id}>
                  <Link className="mono" to={`/accounts/sales-invoices?invoice=${i._id}`}>{i.number}</Link>
                  <span className="s-muted">{fmtDate(i.date)}{i.shipmentNumber ? ` · ${i.shipmentNumber}` : ""}</span>
                  <span className="num">{fmtMoney(i.total)}{i.advanceAdjusted > 0 ? ` − advance ${fmtMoney(i.advanceAdjusted)} = net ${fmtMoney(i.netPayable)}` : ""} · bal {fmtMoney(i.balance)}</span>
                </li>
              ))}</ul>
            )}
            {p.receipts.length > 0 && (
              <ul className="s-files">{p.receipts.map((r) => (
                <li key={r._id}>
                  <Link className="mono" to={`/sales/receipts/${r._id}?back=${back}`}>{r.number}</Link>
                  <span className="s-muted">{fmtDate(r.date)} · {r.mode}{r.advance ? " · advance" : ""}{r.quotationNumber ? ` · ${r.quotationNumber}` : ""}</span>
                  <span className="num">{fmtMoney(r.amount)} · {String(r.status).toLowerCase()}</span>
                </li>
              ))}</ul>
            )}
            {!p.invoices.length && !p.receipts.length && <p className="s-muted">Nothing invoiced or received yet. Invoices are raised by Finance after dispatch.</p>}
          </>
        )}
      </div>
    </section>
  );
}
