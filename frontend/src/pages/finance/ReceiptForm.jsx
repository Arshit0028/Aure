import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Banknote, Wand2, Send, XCircle } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";
import "../../styles/dispatch.css";

/**
 * Customer receipt — new or open one. Money received, the account it went into,
 * and which posted invoices it settles (oldest first, or by hand).
 *
 * Against an accepted quotation (the way money is recorded): pick the quotation,
 * enter what arrived. The order punched from it and the order's invoices inherit
 * the receipt — the part not set against an invoice waits in Advances from
 * customers and is adjusted on the invoice automatically when it posts. Never
 * more than is left to receive on the quotation. Sales or Finance saves; Finance
 * checks the bank and posts. Cancel on a posted receipt reverses it.
 *
 * No quotation: an order punched without one, or a customer's older invoices.
 */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MODES = ["NEFT", "RTGS", "UPI", "CHEQUE", "BANK", "CASH"];

export default function ReceiptForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const toast = useToast();
  const [receipt, setReceipt] = useState(null);
  const [customers, setCustomers] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [params] = useSearchParams();
  const [orders, setOrders] = useState([]);
  const [position, setPosition] = useState(null);
  const back = params.get("back");
  const [byQuote, setByQuote] = useState(!params.get("salesOrder") || Boolean(params.get("quotation")));
  const [quotes, setQuotes] = useState([]);
  const [quoteSearch, setQuoteSearch] = useState("");
  const [qpos, setQpos] = useState(null);
  const [f, setF] = useState({ quotation: params.get("quotation") || "", salesOrder: params.get("salesOrder") || "", customer: "", date: new Date().toISOString().slice(0, 10), mode: "NEFT", referenceNo: "", amount: "", bankAccount: "", remarks: "" });
  const [alloc, setAlloc] = useState({});
  const [busy, setBusy] = useState(false);
  const draft = !receipt || receipt.status === "DRAFT";

  useEffect(() => {
    api.get("/sales/receipts/accounts").then((r) => setAccounts(unwrap(r) || [])).catch(() => {});
    api.get("/masters/customers", { params: { limit: 500 } }).then((r) => setCustomers(unwrap(r) || [])).catch(() => {});
    if (id) {
      api.get(`/sales/receipts/${id}`).then((r) => {
        const x = unwrap(r);
        setReceipt(x);
        setByQuote(Boolean(x.quotation));
        setF({ quotation: x.quotation || "", salesOrder: x.salesOrder?._id || "", customer: x.customer?._id || "", date: String(x.date).slice(0, 10), mode: x.mode, referenceNo: x.referenceNo || "", amount: String(x.amount), bankAccount: x.bankAccount?._id || "", remarks: x.remarks || "" });
        setAlloc(Object.fromEntries((x.allocations || []).map((a) => [a.invoice?._id || a.invoice, String(a.amount)])));
      }).catch((e) => toast.error(err(e)));
    }
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (byQuote) return;
    api.get("/sales/receipts/orders", { params: f.customer ? { customer: f.customer } : {} }).then((r) => setOrders(unwrap(r) || [])).catch(() => setOrders([]));
  }, [f.customer, byQuote]);
  /* Accepted quotations to record against (searchable by number or customer). */
  useEffect(() => {
    if (!byQuote || receipt) return undefined;
    const t = setTimeout(() => {
      api.get("/sales/receipts/quotations", { params: quoteSearch ? { q: quoteSearch } : {} }).then((r) => setQuotes(unwrap(r) || [])).catch(() => setQuotes([]));
    }, 250);
    return () => clearTimeout(t);
  }, [byQuote, quoteSearch, receipt]);
  /* The quotation's money and trail; its customer and order come with it. */
  useEffect(() => {
    if (!byQuote || !f.quotation) { setQpos(null); return; }
    api.get(`/sales/receipts/quotations/${f.quotation}/payments`).then((r) => {
      const p = unwrap(r);
      setQpos(p);
      if (!receipt) setF((x) => ({ ...x, customer: p?.customer?._id || "", salesOrder: p?.salesOrder?._id || "" }));
    }).catch((e) => { setQpos(null); toast.error(err(e)); });
  }, [f.quotation, byQuote]); // eslint-disable-line react-hooks/exhaustive-deps
  /* The order's money position, and its customer. An order punched from a quotation takes its money there. */
  useEffect(() => {
    if (byQuote || !f.salesOrder) { setPosition(null); return; }
    api.get(`/sales/receipts/orders/${f.salesOrder}/payments`).then((r) => {
      const p = unwrap(r);
      if (p?.quotation && !receipt) { setByQuote(true); setF((x) => ({ ...x, quotation: p.quotation._id })); return; }
      setPosition(p);
      const cust = p?.salesOrder?.customer?._id;
      if (cust && cust !== f.customer && !receipt) setF((x) => ({ ...x, customer: cust }));
    }).catch(() => setPosition(null));
  }, [f.salesOrder, byQuote]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!f.customer || !draft) { setInvoices([]); return; }
    api.get("/sales/receipts/open-invoices", { params: { customer: f.customer } })
      .then((r) => setInvoices((unwrap(r) || []).filter((i) => !f.salesOrder || String(i.salesOrder) === String(f.salesOrder))))
      .catch(() => setInvoices([]));
  }, [f.customer, f.salesOrder, draft]);

  const allocated = useMemo(() => r2(Object.values(alloc).reduce((s, v) => s + Number(v || 0), 0)), [alloc]);
  const onAccount = r2(Number(f.amount || 0) - allocated);
  const autoAllocate = () => {
    let left = Number(f.amount || 0);
    const next = {};
    for (const inv of invoices) {
      if (left <= 0) break;
      const take = r2(Math.min(left, inv.outstanding));
      if (take > 0) { next[inv._id] = String(take); left = r2(left - take); }
    }
    setAlloc(next);
  };
  const payload = () => ({
    ...f,
    /* Against a quotation the server derives the customer and the order. */
    quotation: byQuote && f.quotation ? f.quotation : undefined,
    salesOrder: byQuote ? undefined : f.salesOrder || undefined,
    bankAccount: f.bankAccount || undefined, amount: Number(f.amount),
    allocations: Object.entries(alloc).filter(([, v]) => Number(v) > 0).map(([invoice, amount]) => ({ invoice, amount: Number(amount) })),
    autoAllocate: false,
  });
  /* A new receipt is saved and posted in one step on the server — if the posting is
     refused, nothing is saved, so there is never a stray draft to post twice. */
  const [problem, setProblem] = useState(null);
  const save = async (andPost) => {
    setBusy(true); setProblem(null);
    try {
      let saved;
      if (!id) saved = unwrap(await api.post("/sales/receipts", { ...payload(), post: andPost }));
      else {
        saved = unwrap(await api.patch(`/sales/receipts/${id}`, payload()));
        if (andPost) saved = unwrap(await api.post(`/sales/receipts/${saved._id}/post`));
      }
      toast.success(andPost ? `${saved.number} posted` : `${saved.number} saved as a draft`);
      navigate(back && back.startsWith("/") ? back : can("accounts.read") ? "/accounts/receipts" : "/sales/receipts");
    } catch (e) {
      setProblem(id ? err(e) : `Nothing was saved. ${err(e)}`);
      toast.error(err(e));
    } finally { setBusy(false); }
  };
  const cancel = async () => {
    const reason = window.prompt(receipt.status === "POSTED"
      ? "Reverse and cancel this posted receipt? The ledger, invoices and customer balance are reversed.\n\nReason:"
      : "Cancel this draft?\n\nReason:");
    if (!reason || reason.trim().length < 5) return;
    setBusy(true);
    try { setReceipt(unwrap(await api.post(`/sales/receipts/${id}/cancel`, { reason }))); toast.success("Cancelled"); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const tooMuch = byQuote && qpos && !receipt && Number(f.amount) > qpos.recordable + 0.5;
  const ready = (byQuote ? f.quotation && qpos : f.customer) && Number(f.amount) > 0 && !tooMuch;
  /* Posting names the account the money went into; with one bank / cash account there is nothing to choose. */
  const needAccount = accounts.length !== 1 && !f.bankAccount;
  useEffect(() => {
    if (draft && accounts.length === 1 && !f.bankAccount) setF((x) => ({ ...x, bankAccount: accounts[0]._id }));
  }, [accounts, draft]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <PageHeader
        eyebrow="Finance"
        title={receipt ? `${receipt.number} · ${String(receipt.status).toLowerCase()}` : "New customer receipt"}
        subtitle={byQuote
          ? "Money received against the customer's accepted quotation. The order and its invoices inherit it; an advance is adjusted on the invoice automatically."
          : f.salesOrder ? "An advance or payment against an order punched without a quotation — applied to its invoices as Finance raises them." : "Money received from a customer, and the invoices it settles."}
        actions={<>
          <Link className="btn btn--ghost" to={back && back.startsWith("/") ? back : can("accounts.read") ? "/accounts/receipts" : "/sales/receipts"}>Back</Link>
          {receipt && receipt.status !== "CANCELLED" && can("accounts.approve") && (
            <button className="btn" disabled={busy} onClick={cancel}><XCircle size={14} /> {receipt.status === "POSTED" ? "Reverse" : "Cancel"}</button>
          )}
          {draft && can("accounts.create", "accounts.update", "sales.create", "sales.update") && <button className="btn" disabled={busy || !ready} onClick={() => save(false)}>{can("accounts.post") ? "Save draft" : "Save — Finance posts it"}</button>}
          {draft && can("accounts.post") && (
            <button className="btn btn--primary" disabled={busy || !ready || onAccount < -0.004 || needAccount} title={needAccount ? "Choose the bank or cash account the money went into" : undefined} onClick={() => save(true)}><Send size={14} /> Save and post</button>
          )}
        </>}
      />
      {problem && <div className="card" role="alert" style={{ padding: 12, margin: "0 0 12px", color: "#9f1239" }}>{problem}</div>}
      {!problem && receipt?.postingError && receipt.status === "DRAFT" && (
        <div className="card" style={{ padding: 12, margin: "0 0 12px", color: "#9f1239" }}>Last posting attempt failed: {receipt.postingError}</div>
      )}
      {!receipt && (
        <div className="btn-row" role="radiogroup" aria-label="Received against" style={{ marginBottom: 12 }}>
          <button type="button" role="radio" aria-checked={byQuote} className={`btn btn--sm${byQuote ? " btn--primary" : " btn--ghost"}`} onClick={() => { setByQuote(true); setF((x) => ({ ...x, salesOrder: "", customer: "" })); setAlloc({}); }}>Against an accepted quotation</button>
          <button type="button" role="radio" aria-checked={!byQuote} className={`btn btn--sm${!byQuote ? " btn--primary" : " btn--ghost"}`} onClick={() => { setByQuote(false); setF((x) => ({ ...x, quotation: "", salesOrder: "", customer: "" })); setQpos(null); setAlloc({}); }}>No quotation (older order / invoices)</button>
        </div>
      )}
      <Panel title={<><Banknote size={15} /> Receipt</>}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
          {byQuote ? (
            <>
              <label className="field" style={{ gridColumn: "span 2" }}><span>Accepted quotation *</span>
                {receipt || (f.quotation && qpos && !quotes.some((x) => x._id === f.quotation)) ? (
                  <input className="input" disabled value={qpos ? `${qpos.quotation.number}${qpos.quotation.revisionNo ? ` Rev-${qpos.quotation.revisionNo}` : ""} — ${qpos.customer?.name || ""} · ${inr(qpos.quotationValue)}` : receipt?.quotationNumber || "…"} />
                ) : (
                  <>
                    <input className="input" placeholder="Search quotation number or customer…" value={quoteSearch} onChange={(e) => setQuoteSearch(e.target.value)} style={{ marginBottom: 6 }} />
                    <select className="input" value={f.quotation} onChange={(e) => { setF({ ...f, quotation: e.target.value }); setAlloc({}); }}>
                      <option value="">{quotes.length ? "Choose the accepted quotation…" : "No accepted quotation found"}</option>
                      {quotes.map((x) => <option key={x._id} value={x._id}>{x.number}{x.revisionNo ? ` Rev-${x.revisionNo}` : ""} — {x.customer?.name || ""} · value {inr(x.value)} · received {inr(x.received)}{x.awaitingFinance ? ` (+${inr(x.awaitingFinance)} draft)` : ""}</option>)}
                    </select>
                  </>
                )}
              </label>
              <label className="field"><span>Customer</span><input className="input" disabled value={qpos?.customer?.name || receipt?.customer?.name || ""} /></label>
            </>
          ) : (
            <>
              <label className="field"><span>Against an order without a quotation (advance)</span>
                <select className="input" disabled={!!receipt} value={f.salesOrder} onChange={(e) => { setF({ ...f, salesOrder: e.target.value }); setAlloc({}); }}>
                  <option value="">No order — against invoices / on account</option>
                  {f.salesOrder && !orders.some((o) => o._id === f.salesOrder) && <option value={f.salesOrder}>{position?.salesOrder?.number || "…"}</option>}
                  {orders.filter((o) => !o.quotation && !o.rootQuotation).map((o) => <option key={o._id} value={o._id}>{o.number} — {o.customer?.name || ""} · {inr(o.grandTotal)}</option>)}
                </select>
              </label>
              <label className="field"><span>Customer</span>
                <select className="input" disabled={!!receipt || Boolean(f.salesOrder)} value={f.customer} onChange={(e) => { setF({ ...f, customer: e.target.value }); setAlloc({}); }}>
                  <option value="">Choose…</option>
                  {customers.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
                </select>
              </label>
            </>
          )}
          <label className="field"><span>Date</span><input className="input" type="date" disabled={!draft} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
          <label className="field"><span>Mode</span>
            <select className="input" disabled={!draft} value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>{MODES.map((m) => <option key={m}>{m}</option>)}</select>
          </label>
          <label className="field"><span>Reference {f.mode === "CASH" ? "(optional)" : "(UTR / cheque no.)"}</span>
            <input className="input" disabled={!draft} value={f.referenceNo} onChange={(e) => setF({ ...f, referenceNo: e.target.value })} />
          </label>
          <label className="field"><span>Amount received (₹)</span>
            <input className="input" inputMode="decimal" disabled={!draft} value={f.amount} aria-invalid={tooMuch || undefined} onChange={(e) => setF({ ...f, amount: e.target.value })} />
            {byQuote && qpos && draft && !receipt && (
              <small className={tooMuch ? "" : "muted"} style={tooMuch ? { color: "#b91c1c" } : undefined}>
                {tooMuch ? `More than is left to receive — at most ${inr(qpos.recordable)}.` : `Up to ${inr(qpos.recordable)} can be recorded.`}
                {" "}{qpos.advanceDue > 0 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, amount: String(Math.min(qpos.advanceDue, qpos.recordable)) })}>Advance due {inr(qpos.advanceDue)}</button>}
                {qpos.recordable > 0 && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, amount: String(qpos.recordable) })}>Full balance</button>}
              </small>
            )}
          </label>
          <label className="field"><span>Into account{can("accounts.post") ? " *" : ""}</span>
            <select className="input" disabled={!draft || !accounts.length} value={f.bankAccount} onChange={(e) => setF({ ...f, bankAccount: e.target.value })}>
              <option value="">{accounts.length ? (can("accounts.post") ? "Choose bank / cash…" : "Finance chooses when posting") : "No bank / cash account in the chart"}</option>
              {accounts.map((a) => <option key={a._id} value={a._id}>{a.code} {a.name}</option>)}
            </select>
            {!accounts.length && <small className="muted">Add one in <Link to="/accounts/chart">Chart of accounts</Link> and tick “Cash or bank account”.</small>}
          </label>
        </div>
        <label className="field" style={{ marginTop: 10 }}><span>Remarks</span>
          <input className="input" disabled={!draft} value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} />
        </label>
      </Panel>
      {byQuote && qpos && (
        <Panel title={`${qpos.quotation.number} — money on this quotation`}>
          <div className="wcv-cards">
            {[["Quotation value", qpos.quotationValue], ...(qpos.salesOrder ? [[`Order ${qpos.salesOrder.number}`, qpos.orderValue]] : []), ["Received", qpos.received], ["Adjusted on invoices", qpos.adjusted], ["Balance receivable", qpos.balanceReceivable]].map(([l, v]) => (
              <div key={l} className="wcv-card"><div className="wcv-card__label">{l}</div><b>{inr(v)}</b></div>
            ))}
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            {[qpos.lead && `Lead ${qpos.lead.number}`, `${qpos.quotation.number} accepted`, qpos.proforma && `proforma ${qpos.proforma.number}${qpos.proforma.advanceAmount ? ` (advance ${inr(qpos.proforma.advanceAmount)})` : ""}`, qpos.salesOrder ? `order ${qpos.salesOrder.number}` : "order not punched yet", `${qpos.invoices.length} invoice(s)`].filter(Boolean).join(" → ")}
            {qpos.awaitingFinance > 0 ? ` · ${inr(qpos.awaitingFinance)} recorded and waiting for Finance to post` : ""}
          </p>
        </Panel>
      )}
      {position && (
        <Panel title={`${position.salesOrder.number} — money on this order`}>
          <div className="wcv-cards">
            {[["Order value", position.orderValue], ["Invoiced", position.invoiced], ["Received", position.received], ["Advance not yet invoiced", position.advanceUnapplied], ["Still to collect", position.toCollectOnOrder]].map(([l, v]) => (
              <div key={l} className="wcv-card"><div className="wcv-card__label">{l}</div><b>{inr(v)}</b></div>
            ))}
          </div>
          {position.awaitingFinance > 0 && <p className="muted">{inr(position.awaitingFinance)} recorded and waiting for Finance to post.</p>}
          {position.receipts.length > 0 && (
            <table className="grid-table"><thead><tr><th>Receipt</th><th>Date</th><th>Mode / ref.</th><th className="right">Amount</th><th>Status</th></tr></thead>
              <tbody>{position.receipts.map((r) => <tr key={r._id}><td className="mono-xs"><Link to={`/sales/receipts/${r._id}`}>{r.number}</Link></td><td>{new Date(r.date).toLocaleDateString("en-IN")}</td><td>{r.mode}{r.referenceNo ? ` · ${r.referenceNo}` : ""}</td><td className="right">{inr(r.amount)}</td><td>{String(r.status).toLowerCase()}{r.unapplied > 0 ? ` · ${inr(r.unapplied)} unapplied` : ""}</td></tr>)}</tbody>
            </table>
          )}
        </Panel>
      )}
      <Panel title={byQuote ? "Settles the order's invoices" : f.salesOrder ? "Settles this order's invoices" : "Settles these invoices"}>
        {draft ? (
          !f.customer ? <p className="muted">{byQuote ? "Choose the accepted quotation." : "Choose the customer to see their open invoices."}</p>
            : byQuote && !f.salesOrder ? <p className="muted">The order is not punched yet — the whole amount is held as an advance (Advances from customers) and adjusted on the order's invoice automatically when Finance raises it.</p>
            : !invoices.length ? <p className="muted">{f.salesOrder ? "No invoice of this order is outstanding yet — the whole amount is held as the order's advance and applied when Finance raises the invoice." : "This customer has no posted invoice with money outstanding — the whole amount stays on account as an advance."}</p>
              : (
                <>
                  <button className="btn btn--ghost btn--sm" disabled={!(Number(f.amount) > 0)} onClick={autoAllocate}><Wand2 size={13} /> Allocate oldest first</button>
                  <table className="grid-table" style={{ marginTop: 8 }}>
                    <thead><tr><th>Invoice</th><th>Date</th><th className="right">Total</th><th className="right">Outstanding</th><th className="right">Settle now</th></tr></thead>
                    <tbody>{invoices.map((i) => (
                      <tr key={i._id}>
                        <td className="mono-xs">{i.number}</td><td>{new Date(i.date).toLocaleDateString("en-IN")}</td>
                        <td className="right">{inr(i.grandTotal)}</td><td className="right">{inr(i.outstanding)}</td>
                        <td className="right"><input className="input" style={{ width: 130, textAlign: "right" }} inputMode="decimal" value={alloc[i._id] || ""} onChange={(e) => setAlloc({ ...alloc, [i._id]: e.target.value })} /></td>
                      </tr>
                    ))}</tbody>
                  </table>
                </>
              )
        ) : (
          <table className="grid-table">
            <thead><tr><th>Invoice</th><th className="right">Settled</th></tr></thead>
            <tbody>{(receipt.allocations || []).map((a, k) => <tr key={k}><td className="mono-xs">{a.invoice?.number}</td><td className="right">{inr(a.amount)}</td></tr>)}</tbody>
          </table>
        )}
        <p className="muted" style={{ marginBottom: 0 }}>
          Received {inr(f.amount)} · settled {inr(allocated)} · <span style={{ color: onAccount < -0.004 ? "#b91c1c" : undefined }}>{byQuote ? "advance (adjusted on the invoice)" : f.salesOrder ? "advance on the order" : "on account"} {inr(onAccount)}</span>
          {receipt?.quotationNumber ? ` · quotation ${receipt.quotationNumber}` : ""}{receipt?.leadNumber ? ` · lead ${receipt.leadNumber}` : ""}{receipt?.salesOrder?.number ? ` · order ${receipt.salesOrder.number}` : ""}
          {receipt?.journalEntry ? ` · journal ${receipt.journalEntry.number}` : ""}{receipt?.cancelReason ? ` · cancelled: ${receipt.cancelReason}` : ""}
        </p>
      </Panel>
    </>
  );
}
