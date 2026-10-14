import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Banknote, CircleAlert, Plus, Search, Wand2 } from "lucide-react";
import { get, post, patch } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Field, TextInput, TextArea, EmptyState, TableSkeleton, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import { errText, idOf, r2 } from "./p2p.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * Finance › Supplier payments.
 *
 * Money paid to a supplier and the posted bills it settles. The server checks
 * every allocation against the bill as it stands — same supplier, posted, never
 * more than its outstanding — and again inside the posting transaction, so two
 * payments cannot settle the same rupee. A payment reference (UTR / cheque) is
 * required except for cash, and the same reference and amount twice is
 * questioned. Whatever is not allocated stays on account (an advance).
 */
const MODES = ["NEFT", "RTGS", "UPI", "CHEQUE", "BANK", "CASH"];

export default function SupplierPayments() {
  const { id } = useParams();
  return id ? <PaymentForm id={id === "new" ? null : id} /> : <PaymentList />;
}

function PaymentList() {
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const { data, meta, loading, error, reload } = useResource("/purchase/payments", { page, limit: 25, q: query || undefined, status: status || undefined, sort: "-date" }, { live: ["SupplierPayment"] });
  const rows = data || [];
  const pages = meta ? Math.max(1, Math.ceil((meta.total || 0) / (meta.limit || 25))) : 1;
  return (
    <>
      <PageHeader eyebrow="Finance" title="Supplier payments"
        subtitle="Payments to suppliers and the posted bills each one settles. Unallocated money stays on account against the supplier."
        actions={can("accounts.create") && <Link className="btn btn-signal" to="/accounts/supplier-payments/new"><Plus size={14} /> New payment</Link>} />
      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {[["", "All"], ["DRAFT", "Draft"], ["POSTED", "Posted"]].map(([k, l]) => (
              <button key={l} className={`chip${status === k ? " is-on" : ""}`} onClick={() => { setPage(1); setStatus(k); }}>{l}</button>
            ))}
          </div>
          <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search</span>
            <input className="input" placeholder="Number or UTR — Enter" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); setQuery(q.trim()); } }} /></label>
        </div>
        {loading && !data && <TableSkeleton rows={5} cols={7} />}
        {error && !data && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div>}
        {data && !rows.length && <EmptyState title="No supplier payments yet" body="Pay posted vendor bills from here or from a bill." />}
        {rows.length > 0 && (
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Payment</th><th>Supplier</th><th>Mode · reference</th><th>Settles</th><th className="num">Amount</th><th className="num">On account</th><th>Status</th></tr></thead>
            <tbody>{rows.map((p) => {
              const alloc = r2((p.allocations || []).reduce((t, a) => t + Number(a.amount || 0), 0));
              return (
                <tr key={p._id}>
                  <td data-label="Payment"><Link className="mono-xs" to={`/accounts/supplier-payments/${p._id}`}><b>{p.number}</b></Link><div className="muted cr-small">{fmtDate(p.date)}</div></td>
                  <td data-label="Supplier">{p.supplier?.name || "—"}</td>
                  <td data-label="Mode · reference" className="mono-xs">{p.mode}{p.referenceNo ? ` · ${p.referenceNo}` : ""}</td>
                  <td data-label="Settles" className="mono-xs">{(p.allocations || []).map((a) => a.bill?.number).filter(Boolean).join(", ") || "—"}</td>
                  <td data-label="Amount" className="num"><b>{fmtMoney(p.amount)}</b></td>
                  <td data-label="On account" className="num">{fmtMoney(r2(p.amount - alloc))}</td>
                  <td data-label="Status"><StatusPill value={p.status} /></td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
        {meta && meta.total > (meta.limit || 25) && (
          <div className="queue-bar" style={{ justifyContent: "space-between" }}>
            <span className="muted">{meta.total} payments · page {page} of {pages}</span>
            <span><button className="btn btn--ghost btn--sm" disabled={page <= 1} onClick={() => setPage((x) => x - 1)}>Previous</button>
              <button className="btn btn--ghost btn--sm" disabled={page >= pages} onClick={() => setPage((x) => x + 1)}>Next</button></span>
          </div>
        )}
      </Panel>
    </>
  );
}

function PaymentForm({ id }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const [pay, setPay] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [bills, setBills] = useState(null);
  const [f, setF] = useState({ supplier: params.get("supplier") || "", date: new Date().toISOString().slice(0, 10), mode: "NEFT", referenceNo: "", amount: "", bankAccount: "", remarks: "" });
  const [alloc, setAlloc] = useState({});
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const draft = !pay || pay.status === "DRAFT";
  const preBill = params.get("bill");

  useEffect(() => {
    get("/masters/suppliers", { limit: 500 }, { silent: true }).then((r) => setSuppliers(r.data || [])).catch(() => {});
    get("/sales/receipts/accounts", undefined, { silent: true }).then((r) => setAccounts(r.data || [])).catch(() => {});
    if (id) get(`/purchase/payments/${id}`, undefined, { silent: true }).then((r) => {
      const x = r.data; setPay(x);
      setF({ supplier: idOf(x.supplier), date: String(x.date).slice(0, 10), mode: x.mode, referenceNo: x.referenceNo || "", amount: String(x.amount), bankAccount: idOf(x.bankAccount) || "", remarks: x.remarks || "" });
      setAlloc(Object.fromEntries((x.allocations || []).map((a) => [idOf(a.bill), String(a.amount)])));
    }).catch((e) => setErr(errText(e)));
  }, [id]);
  useEffect(() => {
    if (!f.supplier) { setBills([]); return; }
    setBills(null);
    get("/purchase/bills", { supplier: f.supplier, status: "POSTED", limit: 200, sort: "dueDate" }, { silent: true }).then((r) => {
      const open = (r.data || []).filter((b) => Number(b.outstanding) > 0.004);
      setBills(open);
      if (preBill && !id) {
        const b = open.find((x) => x._id === preBill);
        if (b) { setAlloc({ [b._id]: String(b.outstanding) }); setF((x) => ({ ...x, amount: x.amount || String(b.outstanding) })); }
      }
    }).catch(() => setBills([]));
  }, [f.supplier]); // eslint-disable-line react-hooks/exhaustive-deps

  const allocated = useMemo(() => r2(Object.values(alloc).reduce((t, v) => t + Number(v || 0), 0)), [alloc]);
  const amount = Number(f.amount || 0);
  const billOf = (bid) => (bills || []).find((b) => b._id === bid);
  const problems = [
    !f.supplier && "Choose the supplier.",
    !(amount > 0) && "Enter the amount paid.",
    f.mode !== "CASH" && !f.referenceNo.trim() && "Enter the payment reference (UTR / cheque number).",
    allocated > amount + 0.004 && `Allocations (${fmtMoney(allocated)}) are more than the payment.`,
    ...Object.entries(alloc).filter(([bid, v]) => Number(v) > 0 && billOf(bid) && Number(v) > Number(billOf(bid).outstanding) + 0.004).map(([bid]) => `${billOf(bid).number} has only ${fmtMoney(billOf(bid).outstanding)} outstanding.`),
  ].filter(Boolean);

  const autoAllocate = () => {
    let left = amount; const next = {};
    for (const b of bills || []) { if (left <= 0) break; const take = r2(Math.min(left, b.outstanding)); if (take > 0) { next[b._id] = String(take); left = r2(left - take); } }
    setAlloc(next);
  };
  const body = () => ({
    supplier: f.supplier, date: f.date, mode: f.mode, referenceNo: f.referenceNo.trim() || undefined, amount, bankAccount: f.bankAccount || undefined, remarks: f.remarks || undefined,
    allocations: Object.entries(alloc).filter(([, v]) => Number(v) > 0).map(([bill, v]) => ({ bill, amount: r2(v) })),
  });
  /* A new payment is recorded and posted in one step on the server — if the posting is
     refused, nothing is saved, so there is never a stray draft to pay twice. */
  const save = async (andPost) => {
    setBusy(true); setErr(null);
    try {
      let saved;
      if (id) {
        saved = (await patch(`/purchase/payments/${id}`, body(), { silent: true })).data;
        if (andPost) saved = (await post(`/purchase/payments/${saved._id}/post`, {}, { silent: true })).data?.payment || saved;
      } else if (andPost) saved = (await post("/purchase/payments/record-and-post", body(), { silent: true })).data?.payment;
      else saved = (await post("/purchase/payments", body(), { silent: true })).data;
      toast.success(andPost ? `${saved.number} posted — bills settled` : `${saved.number} saved as a draft`);
      navigate("/accounts/supplier-payments");
    } catch (e) { setErr(id ? errText(e) : `Nothing was saved. ${errText(e)}`); } finally { setBusy(false); }
  };
  /* Posting names the account the money left from; with one bank / cash account there is nothing to choose. */
  const needAccount = accounts.length !== 1 && !f.bankAccount;
  useEffect(() => {
    if (draft && accounts.length === 1 && !f.bankAccount) setF((x) => ({ ...x, bankAccount: accounts[0]._id }));
  }, [accounts, draft]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <Link to="/accounts/supplier-payments" className="dsk-back muted"><ArrowLeft size={14} /> Supplier payments</Link>
      <PageHeader eyebrow="Finance" title={pay ? pay.number : "New supplier payment"} subtitle="Allocate the payment to the supplier's posted bills, oldest first or by hand. Anything left stays on account."
        actions={pay && <StatusPill value={pay.status} />} />
      <div className="pc-grid">
        <Panel title="Payment">
          <div className="dsk-form-grid">
            <Field label="Supplier *">
              <select className="select" aria-label="Supplier" value={f.supplier} disabled={!draft || Boolean(pay)} onChange={(e) => { setF({ ...f, supplier: e.target.value }); setAlloc({}); }}>
                <option value="">Choose…</option>
                {suppliers.map((s) => <option key={s._id} value={s._id}>{s.code} — {s.name}</option>)}
              </select>
            </Field>
            <Field label="Date"><TextInput type="date" value={f.date} disabled={!draft} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
            <Field label="Mode"><select className="select" aria-label="Mode" value={f.mode} disabled={!draft} onChange={(e) => setF({ ...f, mode: e.target.value })}>{MODES.map((m) => <option key={m}>{m}</option>)}</select></Field>
            <Field label={f.mode === "CASH" ? "Reference" : "UTR / cheque no. *"}><TextInput value={f.referenceNo} disabled={!draft} onChange={(e) => setF({ ...f, referenceNo: e.target.value })} /></Field>
            <Field label="Amount (₹) *"><TextInput type="number" min="0" step="any" inputMode="decimal" value={f.amount} disabled={!draft} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
            <Field label="Paid from *" hint={accounts.length ? undefined : "No bank / cash account — add one in Finance › Chart of accounts and tick “Cash or bank account”."}>
              <select className="select" aria-label="Paid from" value={f.bankAccount} disabled={!draft || !accounts.length} onChange={(e) => setF({ ...f, bankAccount: e.target.value })}>
                <option value="">{accounts.length ? "Choose bank / cash…" : "No bank / cash account in the chart"}</option>
                {accounts.map((a) => <option key={a._id} value={a._id}>{a.code} — {a.name}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Remarks"><TextArea rows={2} value={f.remarks} disabled={!draft} onChange={(e) => setF({ ...f, remarks: e.target.value })} /></Field>
        </Panel>
        <div className="pc-sticky stack">
          <Panel title="Settles" actions={draft && (bills || []).length > 0 && <button className="btn btn--sm" onClick={autoAllocate} disabled={!(amount > 0)}><Wand2 size={13} /> Oldest first</button>} padded={false}>
            {f.supplier && !bills && <TableSkeleton rows={3} cols={3} />}
            {bills && !bills.length && <p className="muted" style={{ padding: "10px 14px", margin: 0 }}>{f.supplier ? "No posted bill is waiting to be paid — the whole amount goes on account." : "Choose the supplier."}</p>}
            {(bills || []).length > 0 && (
              <div className="table-wrap"><table className="grid-table dsk-table">
                <thead><tr><th>Bill</th><th className="num">Outstanding</th><th className="num">Pay</th></tr></thead>
                <tbody>{bills.map((b) => {
                  const v = alloc[b._id] ?? ""; const bad = Number(v) > Number(b.outstanding) + 0.004;
                  return (
                    <tr key={b._id}>
                      <td data-label="Bill"><b className="mono-xs">{b.number}</b><div className="muted cr-small">{b.supplierBillNo} · due {fmtDate(b.dueDate)}</div></td>
                      <td data-label="Outstanding" className="num">{fmtMoney(b.outstanding)}</td>
                      <td data-label="Pay" className="num"><input className={`input pc-num${bad ? " is-invalid" : ""}`} type="number" min="0" step="any" inputMode="decimal" disabled={!draft} value={v} onChange={(e) => setAlloc((x) => ({ ...x, [b._id]: e.target.value }))} aria-label={`Pay against ${b.number}`} aria-invalid={bad || undefined} /></td>
                    </tr>
                  );
                })}</tbody>
              </table></div>
            )}
            <div style={{ padding: "10px 14px" }}>
              <dl className="pc-sum">
                <dt>Payment</dt><dd>{fmtMoney(amount)}</dd>
                <dt>Allocated to bills</dt><dd>{fmtMoney(allocated)}</dd>
                <dt className="is-total">On account</dt><dd className="is-total">{fmtMoney(r2(amount - allocated))}</dd>
              </dl>
              {problems.length > 0 && f.supplier && <ul className="pc-issues">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
              {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
              {draft && (
                <div className="dsk-actions" style={{ marginTop: 12 }}>
                  <button className="btn" disabled={busy || problems.length > 0} onClick={() => save(false)}>Save draft</button>
                  {can("accounts.post") && <button className="btn btn-signal" style={{ flex: 1, minHeight: 44 }} disabled={busy || problems.length > 0 || needAccount} title={needAccount ? "Choose the bank or cash account it was paid from" : undefined} onClick={() => save(true)}><Banknote size={14} /> {busy ? "Posting…" : "Save and post"}</button>}
                </div>
              )}
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}
