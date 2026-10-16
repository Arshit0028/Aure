import { useState } from "react";
import { Link } from "react-router-dom";
import { Banknote, Plus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { money, day, StatusChip } from "./primitives.jsx";
import RecordPaymentDialog from "./RecordPaymentDialog.jsx";

/**
 * Money against a proforma invoice: what the PI asks for, what the customer has paid
 * against it (posted by Finance), what is waiting for Finance, and what is left to collect —
 * then the same money following the order to the final invoice.
 */
export default function ProformaPayments({ proformaId, onChanged }) {
  const { can } = useAuth();
  const { data: p, loading, error, reload: refresh } = useResource(`/sales/receipts/proforma/${proformaId}/payments`, null, { live: ["CustomerReceipt", "SalesInvoice", "SalesOrder"] });
  const [open, setOpen] = useState(false);
  const [flash, setFlash] = useState(null);
  const canRecord = can("accounts.create", "sales.create");
  const stopped = p && ["CANCELLED", "EXPIRED"].includes(p.proforma.status);

  return (
    <section className="card s-pay" id="payments">
      <div className="card__head" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}><Banknote size={15} aria-hidden="true" /> Payments against this PI</h2>
        {p && <StatusChip status={p.paymentStatus} />}
        {p && canRecord && !stopped && p.recordable > 0 && (
          <button type="button" className="btn btn--primary btn--sm" style={{ marginLeft: "auto" }} onClick={() => setOpen(true)}>
            <Plus size={13} /> Record payment
          </button>
        )}
      </div>
      <div className="card__body">
        {flash && <div className="s-flash s-flash--good">{flash}</div>}
        {loading && !p && <p className="s-muted">Loading…</p>}
        {error && !p && <p className="s-muted" role="alert">{error.message}</p>}
        {p && (
          <>
            <div className="s-stats s-pay__stats">
              <Stat label="PI value" value={money(p.proforma.total)} sub={p.proforma.advanceAmount > 0 ? `Advance asked ${money(p.proforma.advanceAmount)} (${p.proforma.advancePercent}%)` : "No advance asked"} />
              <Stat label="Received" value={money(p.received)} tone={p.received > 0 ? "good" : undefined} sub={p.awaitingFinance > 0 ? `+ ${money(p.awaitingFinance)} waiting for Finance` : "posted by Finance"} />
              <Stat label="Advance still due" value={p.advanceDue != null ? money(p.advanceDue) : "—"} tone={p.advanceDue === 0 ? "good" : undefined} sub={p.advanceDue === 0 ? "advance received in full" : ""} />
              <Stat label="Left to collect" value={money(p.toCollect)} tone={p.toCollect > 0 ? undefined : "good"} sub={p.salesOrder ? `Order ${p.salesOrder.number}` : "order not punched yet"} />
            </div>

            <ol className="s-pay__trail" aria-label="Trail">
              {p.lead && <li><Link to={`/sales/leads/${p.lead._id}`}>{p.lead.number}</Link></li>}
              {p.quotation && <li><Link className="mono" to={`/sales/quotations/${p.quotation._id}`}>{p.quotation.number}</Link></li>}
              <li><span className="mono">{p.proforma.number}</span></li>
              <li>{p.receipts.filter((r) => r.status !== "CANCELLED").length} payment(s)</li>
              <li>{p.salesOrder ? <Link to={`/sales/orders/${p.salesOrder._id}`}>{p.salesOrder.number}</Link> : <span className="s-muted">order not punched yet</span>}</li>
              <li>{p.invoices?.length ? `${p.invoices.length} invoice(s)` : <span className="s-muted">not invoiced yet</span>}</li>
            </ol>

            {p.receipts.length > 0 ? (
              <div className="s-pay__scroll">
                <table className="s-table">
                  <thead><tr><th>Receipt</th><th>Date</th><th>Mode · reference</th><th className="right">Amount</th><th>Status</th><th>Set against</th></tr></thead>
                  <tbody>{p.receipts.map((r) => (
                    <tr key={r._id} className={r.status === "CANCELLED" ? "s-pay__gone" : undefined}>
                      <td className="mono"><Link to={`/sales/receipts/${r._id}?back=${encodeURIComponent(`/sales/proforma/${proformaId}`)}`}>{r.number}</Link></td>
                      <td>{day(r.date)}</td>
                      <td>{r.mode}{r.referenceNo ? ` · ${r.referenceNo}` : ""}</td>
                      <td className="right num">{money(r.amount)}</td>
                      <td><StatusChip status={r.status} size="sm" />{r.journal ? <span className="s-muted"> {r.journal}</span> : null}</td>
                      <td>
                        {(r.adjustments || []).filter((a) => !a.reversed).map((a, k) => <div key={k} className="s-pay__set">{money(a.amount)} → {a.invoice || "invoice"}</div>)}
                        {r.unadjusted > 0 && <div className="s-muted">{money(r.unadjusted)} held as advance</div>}
                        {r.status === "DRAFT" && <div className="s-muted">waiting for Finance to post</div>}
                        {r.cancelReason && <div className="s-muted">cancelled: {r.cancelReason}</div>}
                      </td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            ) : (
              <p className="s-muted">Nothing received yet. When the customer pays, record it here — it is kept as an advance and adjusted on the final invoice automatically.</p>
            )}

            {p.invoices?.length > 0 && (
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
      {open && p && (
        <RecordPaymentDialog
          proforma={{ ...p.proforma }}
          position={p}
          onClose={() => setOpen(false)}
          onSaved={(r, posted) => {
            setOpen(false);
            setFlash(`${r?.number || "Payment"} ${posted ? "posted" : "saved — Finance posts it"}.`);
            refresh?.();
            onChanged?.();
          }}
        />
      )}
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
