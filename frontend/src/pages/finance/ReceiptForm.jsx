import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Banknote, Wand2, Send, XCircle } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";

/**
 * Customer receipt — new or open one. Money received, the account it went into,
 * and which posted invoices it settles (oldest first, or by hand). The rest
 * stays on account as an advance. Post writes Dr bank · Cr receivable; cancel
 * on a posted receipt reverses it.
 */
const unwrap = (r) => r?.data?.data ?? r?.data;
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
  const [f, setF] = useState({ customer: "", date: new Date().toISOString().slice(0, 10), mode: "NEFT", referenceNo: "", amount: "", bankAccount: "", remarks: "" });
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
        setF({ customer: x.customer?._id || "", date: String(x.date).slice(0, 10), mode: x.mode, referenceNo: x.referenceNo || "", amount: String(x.amount), bankAccount: x.bankAccount?._id || "", remarks: x.remarks || "" });
        setAlloc(Object.fromEntries((x.allocations || []).map((a) => [a.invoice?._id || a.invoice, String(a.amount)])));
      }).catch((e) => toast.error(err(e)));
    }
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!f.customer || !draft) { setInvoices([]); return; }
    api.get("/sales/receipts/open-invoices", { params: { customer: f.customer } }).then((r) => setInvoices(unwrap(r) || [])).catch(() => setInvoices([]));
  }, [f.customer, draft]);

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
  const payload = (confirmDuplicate) => ({
    ...f, amount: Number(f.amount),
    allocations: Object.entries(alloc).filter(([, v]) => Number(v) > 0).map(([invoice, amount]) => ({ invoice, amount: Number(amount) })),
    autoAllocate: false, confirmDuplicate,
  });
  const save = async (andPost) => {
    setBusy(true);
    try {
      let saved;
      try {
        saved = unwrap(id ? await api.patch(`/sales/receipts/${id}`, payload()) : await api.post("/sales/receipts", payload()));
      } catch (e) {
        if (e?.response?.data?.error?.code !== "POSSIBLE_DUPLICATE" || !window.confirm(`${err(e)}\n\nSave it anyway?`)) throw e;
        saved = unwrap(await api.post("/sales/receipts", payload(true)));
      }
      if (andPost) saved = unwrap(await api.post(`/sales/receipts/${saved._id}/post`));
      toast.success(andPost ? `${saved.number} posted` : `${saved.number} saved as a draft`);
      navigate("/sales/receipts");
    } catch (e) { toast.error(err(e)); } finally { setBusy(false); }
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
  const ready = f.customer && Number(f.amount) > 0;

  return (
    <>
      <PageHeader
        eyebrow="Finance"
        title={receipt ? `${receipt.number} · ${String(receipt.status).toLowerCase()}` : "New customer receipt"}
        subtitle="Money received from a customer, and the invoices it settles."
        actions={<>
          <Link className="btn btn--ghost" to="/sales/receipts">Back</Link>
          {receipt && receipt.status !== "CANCELLED" && can("accounts.approve") && (
            <button className="btn" disabled={busy} onClick={cancel}><XCircle size={14} /> {receipt.status === "POSTED" ? "Reverse" : "Cancel"}</button>
          )}
          {draft && can("accounts.create", "accounts.update") && <button className="btn" disabled={busy || !ready} onClick={() => save(false)}>Save draft</button>}
          {draft && can("accounts.post") && (
            <button className="btn btn--primary" disabled={busy || !ready || onAccount < -0.004} onClick={() => save(true)}><Send size={14} /> Save and post</button>
          )}
        </>}
      />
      {receipt?.postingError && receipt.status === "DRAFT" && (
        <div className="card" style={{ padding: 12, margin: "0 0 12px", color: "#9f1239" }}>Last posting attempt failed: {receipt.postingError}</div>
      )}
      <Panel title={<><Banknote size={15} /> Receipt</>}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 10 }}>
          <label className="field"><span>Customer</span>
            <select className="input" disabled={!!receipt} value={f.customer} onChange={(e) => { setF({ ...f, customer: e.target.value }); setAlloc({}); }}>
              <option value="">Choose…</option>
              {customers.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Date</span><input className="input" type="date" disabled={!draft} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
          <label className="field"><span>Mode</span>
            <select className="input" disabled={!draft} value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>{MODES.map((m) => <option key={m}>{m}</option>)}</select>
          </label>
          <label className="field"><span>Reference {f.mode === "CASH" ? "(optional)" : "(UTR / cheque no.)"}</span>
            <input className="input" disabled={!draft} value={f.referenceNo} onChange={(e) => setF({ ...f, referenceNo: e.target.value })} />
          </label>
          <label className="field"><span>Amount received (₹)</span>
            <input className="input" inputMode="decimal" disabled={!draft} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
          </label>
          <label className="field"><span>Into account</span>
            <select className="input" disabled={!draft} value={f.bankAccount} onChange={(e) => setF({ ...f, bankAccount: e.target.value })}>
              <option value="">{accounts[0] ? `Default — ${accounts[0].code} ${accounts[0].name}` : "No bank / cash account in the chart"}</option>
              {accounts.map((a) => <option key={a._id} value={a._id}>{a.code} {a.name}</option>)}
            </select>
          </label>
        </div>
        <label className="field" style={{ marginTop: 10 }}><span>Remarks</span>
          <input className="input" disabled={!draft} value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} />
        </label>
      </Panel>
      <Panel title="Settles these invoices">
        {draft ? (
          !f.customer ? <p className="muted">Choose the customer to see their open invoices.</p>
            : !invoices.length ? <p className="muted">This customer has no posted invoice with money outstanding — the whole amount stays on account as an advance.</p>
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
          Received {inr(f.amount)} · settled {inr(allocated)} · <span style={{ color: onAccount < -0.004 ? "#b91c1c" : undefined }}>on account {inr(onAccount)}</span>
          {receipt?.journalEntry ? ` · journal ${receipt.journalEntry.number}` : ""}{receipt?.cancelReason ? ` · cancelled: ${receipt.cancelReason}` : ""}
        </p>
      </Panel>
    </>
  );
}
