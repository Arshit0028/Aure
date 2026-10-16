import { useState } from "react";
import { Link } from "react-router-dom";
import { FileText, Plus } from "lucide-react";
import ResourcePage from "../ResourcePage.jsx";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import RecordPaymentDialog from "../../components/sales/RecordPaymentDialog.jsx";
import { money, day, StatusChip } from "../../components/sales/primitives.jsx";
import "../../styles/sales.css";

/**
 * Finance › Receipts & advances: the receipts register, with the proforma invoices still
 * waiting for money on top — each PI appears here as soon as it is created, and its payment
 * is recorded in one click (against the PI and its quotation, carried to the order and invoice).
 */
export default function ReceiptsRegister() {
  return <ResourcePage resourceKey="receipts" above={<ProformaDue />} />;
}

function ProformaDue() {
  const { can } = useAuth();
  const { data: rows, reload } = useResource("/sales/receipts/proforma-due", null, { live: ["CustomerReceipt", "ProformaInvoice"] });
  const [paying, setPaying] = useState(null);
  const [flash, setFlash] = useState(null);
  if (!rows?.length) return null;
  const canRecord = can("accounts.create", "sales.create");
  return (
    <section className="card s-pay" aria-labelledby="pi-due">
      <div className="card__head">
        <h2 id="pi-due" style={{ margin: 0 }}><FileText size={15} aria-hidden="true" /> Proforma invoices waiting for payment <span className="s-section__count">{rows.length}</span></h2>
      </div>
      <div className="card__body card__body--flush">
        {flash && <div className="s-flash s-flash--good" style={{ margin: 12 }}>{flash}</div>}
        <div className="s-pay__scroll">
          <table className="s-table">
            <thead><tr><th>PI</th><th>Customer</th><th>Quotation</th><th className="right">PI value</th><th className="right">Advance asked</th><th className="right">Received</th><th className="right">Left to collect</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r._id} className="s-due__row">
                <td><Link className="mono" to={`/sales/proforma/${r._id}`}>{r.number}</Link><div className="s-muted">{day(r.date)} · <StatusChip status={r.status} size="sm" /></div></td>
                <td>{r.customer?.name}</td>
                <td>{r.quotation ? <Link className="mono" to={`/sales/quotations/${r.quotation._id}`}>{r.quotation.number}</Link> : "—"}</td>
                <td className="right num">{money(r.total)}</td>
                <td className="right num">{r.advanceAmount ? money(r.advanceAmount) : "—"}{r.advanceDue > 0 ? <div className="s-muted">{money(r.advanceDue)} due</div> : r.advanceAmount ? <div className="s-muted">received</div> : null}</td>
                <td className="right num">{money(r.received)}{r.awaitingFinance > 0 ? <div className="s-muted">+ {money(r.awaitingFinance)} draft</div> : null}</td>
                <td className="right num"><b>{money(r.toCollect)}</b></td>
                <td className="right">{canRecord && r.toCollect - r.awaitingFinance > 0.5 && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPaying(r)}><Plus size={13} /> Record payment</button>
                )}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </div>
      {paying && (
        <RecordPaymentDialog
          proforma={{ _id: paying._id, number: paying.number, total: paying.total, advanceAmount: paying.advanceAmount }}
          position={{ recordable: Math.max(0, paying.toCollect - paying.awaitingFinance), advanceDue: paying.advanceDue, received: paying.received, toCollect: paying.toCollect, quotation: paying.quotation }}
          onClose={() => setPaying(null)}
          onSaved={(rc, posted) => { setPaying(null); setFlash(`${rc?.number || "Payment"} against ${paying.number} ${posted ? "posted" : "saved — Finance posts it"}.`); reload(); }}
        />
      )}
    </section>
  );
}
