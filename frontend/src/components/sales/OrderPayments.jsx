import { Link } from "react-router-dom";
import { Banknote, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { fmtDate, fmtMoney } from "../primitives.jsx";

/**
 * Money on one sales order: order value, invoiced, received (posted receipts
 * and advances), what is still to collect, and what Sales recorded that Finance
 * has not posted yet. Invoices open in Finance › Sales invoices; "Record
 * advance" starts a receipt against this order.
 */
export default function OrderPayments({ orderId }) {
  const { can } = useAuth();
  const { data: p, loading, error } = useResource(`/sales/receipts/orders/${orderId}/payments`, null, { live: ["CustomerReceipt", "SalesInvoice"] });
  return (
    <section className="card">
      <div className="card__head" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h2 style={{ margin: 0 }}><Banknote size={15} aria-hidden="true" /> Invoices and payments</h2>
        {can("sales.create", "accounts.create") && (
          <Link className="btn btn--ghost btn--sm" style={{ marginLeft: "auto" }} to={`/sales/receipts/new?salesOrder=${orderId}`}><Plus size={13} /> Record advance / payment</Link>
        )}
      </div>
      <div className="card__body">
        {loading && !p && <p className="s-muted">Loading…</p>}
        {error && !p && <p className="s-muted" role="alert">{error.message}</p>}
        {p && (
          <>
            <dl className="kv">
              <dt>Order value</dt><dd className="cell-num">{fmtMoney(p.orderValue)}</dd>
              <dt>Invoiced</dt><dd className="cell-num">{fmtMoney(p.invoiced)}</dd>
              <dt>Received</dt><dd className="cell-num">{fmtMoney(p.received)}{p.advanceUnapplied > 0 ? ` (incl. ${fmtMoney(p.advanceUnapplied)} advance not yet invoiced)` : ""}</dd>
              <dt>Balance on invoices</dt><dd className="cell-num">{fmtMoney(p.invoiceBalance)}</dd>
              <dt><b>Still to collect on the order</b></dt><dd className="cell-num"><b>{fmtMoney(p.toCollectOnOrder)}</b></dd>
              {p.awaitingFinance > 0 && <><dt>Waiting for Finance to post</dt><dd className="cell-num">{fmtMoney(p.awaitingFinance)}</dd></>}
            </dl>
            {p.invoices.length > 0 && (
              <ul className="s-files">{p.invoices.map((i) => (
                <li key={i._id}>
                  <Link className="mono" to={`/accounts/sales-invoices?invoice=${i._id}`}>{i.number}</Link>
                  <span className="s-muted">{fmtDate(i.date)}{i.shipmentNumber ? ` · ${i.shipmentNumber}` : ""}</span>
                  <span className="num">{fmtMoney(i.total)} · bal {fmtMoney(i.balance)}</span>
                </li>
              ))}</ul>
            )}
            {p.receipts.length > 0 && (
              <ul className="s-files">{p.receipts.map((r) => (
                <li key={r._id}>
                  <Link className="mono" to={`/sales/receipts/${r._id}`}>{r.number}</Link>
                  <span className="s-muted">{fmtDate(r.date)} · {r.mode}{r.advance ? " · advance" : ""}</span>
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
