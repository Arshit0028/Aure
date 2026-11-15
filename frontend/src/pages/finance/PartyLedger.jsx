import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CircleAlert, Users, Truck, CheckCircle2, TriangleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import "../../styles/o2c.css";

/**
 * Finance › Party ledger — one customer's or one supplier's account.
 *
 * The statement an accountant sends a customer to confirm a balance: every entry against that
 * party in date order, with a running balance, and a plain statement of whether the ledger agrees
 * with their open documents.
 *
 * It reads the posted ledger and nothing else. Where the ledger and the documents differ, the
 * difference is shown with the reason, because the usual cause is a balance brought in by journal
 * — an opening balance from the system you came off — which no invoice knows about.
 */

const SIDES = [
  ["customers", "Customers", Users, "owed to us"],
  ["suppliers", "Suppliers", Truck, "owed by us"],
];

export default function PartyLedger() {
  const [sp, setSp] = useSearchParams();
  const side = SIDES.some(([k]) => k === sp.get("side")) ? sp.get("side") : "customers";
  const partyId = sp.get("party") || "";
  const [range, setRange] = useState({ from: "", to: "" });
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };

  const list = useResource(`/accounts/party-balances/${side}`, null, { quiet: true });
  const rows = list.data?.rows || [];
  const ledger = useResource(partyId ? `/accounts/party-ledger/${side}/${partyId}` : null,
    { from: range.from || undefined, to: range.to || undefined }, { skip: !partyId, quiet: true });
  const L = ledger.data;
  const what = SIDES.find(([k]) => k === side)[3];

  return (
    <>
      <PageHeader eyebrow="Finance" title="Party ledger"
        subtitle="One customer's or one supplier's account, entry by entry, with a running balance — and whether it agrees with their open documents." />

      <div className="o2c-chips" role="tablist" aria-label="Side">
        {SIDES.map(([k, label, Icon]) => (
          <button key={k} type="button" role="tab" aria-selected={side === k} className={`o2c-chip${side === k ? " is-on" : ""}`}
            onClick={() => { set("side", k === "customers" ? "" : k); set("party", ""); }}>
            <Icon size={14} style={{ verticalAlign: -2 }} /> {label}
          </button>
        ))}
      </div>

      <div className="pl-grid">
        <Panel padded={false} className="pl-list">
          <div className="pl-head">
            <b>Balances</b>
            <span className="o2c-muted o2c-small">{what}</span>
          </div>
          {list.loading && !list.data ? <TableSkeleton rows={6} cols={2} />
            : !rows.length ? <EmptyState title="No balances" body={`No ${side === "customers" ? "customer" : "supplier"} has a balance on the ledger or on their master.`} />
              : (
                <div className="table-wrap">
                  {/* Two columns, not three: this panel sits beside the account, so the master
                      figure and any difference go under the name, not in columns of their own. */}
                  <table className="grid-table o2c-table">
                  <thead><tr><th>Party</th><th className="num">Balance</th></tr></thead>
                  <tbody>{rows.map((r) => (
                    <tr key={r._id} className={`o2c-row${String(partyId) === String(r._id) ? " is-on" : ""}`} tabIndex={0}
                      onClick={() => set("party", r._id)} onKeyDown={(e) => { if (e.key === "Enter") set("party", r._id); }}>
                      <td data-label="Party"><b>{r.name}</b>
                        <div className="o2c-muted o2c-small">{r.code}{r.creditHold ? " · on credit hold" : ""}</div>
                        {Math.abs(r.difference) > 0.005 && <div className="pl-diff">master {fmtMoney(r.master)} · off by {fmtMoney(r.difference)}</div>}</td>
                      <td data-label="Balance" className="num">{fmtMoney(r.ledger)}</td>
                    </tr>
                  ))}</tbody>
                  <tfoot><tr><th>Total</th><th className="num">{fmtMoney(list.data?.totals?.ledger || 0)}</th></tr></tfoot>
                </table></div>
              )}
        </Panel>

        <Panel padded={false} className="pl-detail">
          {!partyId ? <EmptyState title="Choose a party" body="Pick a customer or a supplier to see their account." />
            : ledger.error ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {ledger.error.message || "That ledger could not be read."}</div>
              : ledger.loading && !L ? <TableSkeleton rows={8} cols={5} />
                : !L ? null
                  : (
                    <>
                      <div className="pl-head pl-head--party">
                        <div>
                          <b>{L.party.name}</b> <span className="o2c-muted">{L.party.code}</span>
                          <div className="o2c-muted o2c-small">
                            {L.control.code} {L.control.name}
                            {L.party.gstin ? ` · GSTIN ${L.party.gstin}` : ""}
                            {L.party.paymentTermDays != null ? ` · ${L.party.paymentTermDays} day terms` : ""}
                          </div>
                        </div>
                        <div className="pl-dates">
                          <input type="date" className="input" value={range.from} max={range.to || undefined} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
                          <span className="o2c-muted">to</span>
                          <input type="date" className="input" value={range.to} min={range.from || undefined} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
                        </div>
                      </div>

                      <div className="table-wrap"><table className="grid-table o2c-table">
                        <thead><tr><th>Date</th><th>Entry</th><th>Particulars</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
                        <tbody>
                          <tr className="pl-opening">
                            <td data-label="Date">{range.from ? fmtDate(range.from) : "—"}</td>
                            <td data-label="Entry" colSpan={2}><i>Opening balance</i></td>
                            <td /><td />
                            <td data-label="Balance" className="num"><b>{fmtMoney(L.opening)}</b></td>
                          </tr>
                          {L.rows.map((r, i) => (
                            <tr key={i} className="o2c-row">
                              <td data-label="Date">{fmtDate(r.date)}</td>
                              <td data-label="Entry"><b>{r.document?.number || r.journal.number}</b>
                                <div className="o2c-muted o2c-small">{r.document?.number ? r.journal.number : r.journal.type}</div></td>
                              <td data-label="Particulars" className="o2c-small">{r.narration || "—"}</td>
                              <td data-label="Debit" className="num">{r.debit ? fmtMoney(r.debit) : ""}</td>
                              <td data-label="Credit" className="num">{r.credit ? fmtMoney(r.credit) : ""}</td>
                              <td data-label="Balance" className="num">{fmtMoney(r.balance)}</td>
                            </tr>
                          ))}
                          {!L.rows.length && <tr><td colSpan={6}><EmptyState title="No entries" body="Nothing is posted against this party in this period." /></td></tr>}
                        </tbody>
                        <tfoot><tr><th colSpan={5}>Closing balance</th><th className="num">{fmtMoney(L.closing)}</th></tr></tfoot>
                      </table></div>

                      <div className={`pl-tie${Math.abs(L.tieOut.difference) > 0.02 ? " is-off" : ""}`}>
                        {Math.abs(L.tieOut.difference) > 0.02 ? <TriangleAlert size={15} /> : <CheckCircle2 size={15} />}
                        <div>
                          <b>{L.tieOut.note}</b>
                          <div className="o2c-muted o2c-small">
                            Ledger {fmtMoney(L.tieOut.ledger)} · open documents {fmtMoney(L.tieOut.documents)}
                            {Math.abs(L.tieOut.difference) > 0.02 ? ` · difference ${fmtMoney(L.tieOut.difference)}` : ""}
                            {" · "}balance on the master {fmtMoney(L.party.masterOutstanding)}
                          </div>
                        </div>
                      </div>

                      {Object.entries(L.documents).filter(([, v]) => v.length).map(([kind, list2]) => (
                        <div key={kind} className="pl-docs">
                          <div className="pl-head"><b>{list2[0].label}s</b><span className="o2c-muted o2c-small">{list2.length}</span></div>
                          <div className="table-wrap"><table className="grid-table o2c-table">
                            <thead><tr><th>Number</th><th>Date</th><th className="num">Total</th><th className="num">Still open</th><th>Status</th></tr></thead>
                            <tbody>{list2.map((d) => (
                              <tr key={d.number}>
                                <td data-label="Number"><b>{d.number}</b></td>
                                <td data-label="Date">{fmtDate(d.date)}{d.dueDate ? <div className="o2c-muted o2c-small">due {fmtDate(d.dueDate)}</div> : null}</td>
                                <td data-label="Total" className="num">{fmtMoney(d.total)}</td>
                                <td data-label="Still open" className="num">{d.outstanding != null ? fmtMoney(d.outstanding) : d.unapplied ? `${fmtMoney(d.unapplied)} unapplied` : "—"}</td>
                                <td data-label="Status"><StatusPill value={d.status} tone={d.status === "CLOSED" ? "ok" : d.status === "PARTIAL" ? "info" : "neutral"} /></td>
                              </tr>
                            ))}</tbody>
                          </table></div>
                        </div>
                      ))}
                    </>
                  )}
        </Panel>
      </div>
    </>
  );
}
