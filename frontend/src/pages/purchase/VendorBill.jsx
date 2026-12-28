import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, CircleAlert, CheckCircle2, RefreshCw, ShieldAlert, XCircle, BookCheck, Banknote, Mail, Send, SlidersHorizontal, Paperclip, BookOpen } from "lucide-react";
import { get, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, Field, TextInput, TextArea, Modal, EmptyState, TableSkeleton, StatusPill, fmtDate, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { P2P, MATCH_LABEL, errText, idOf, r2, r3 } from "./p2p.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * Purchase / Finance › Vendor bill.
 *
 *   New (from receipts)  pick a PO with posted GRN receipts, confirm received
 *                        quantities and supplier invoice rates, record rate variance,
 *                        and send straight to Accounts (auto-emails accounts@nemrgroup.com).
 *                        PO payment-term bills (advance / partial / full delivery / credit)
 *                        are created directly from the Purchase Order page or PO Payment Terms Tracker.
 *   Detail               Purchase/Finance can update rate variance on GRN bills, review
 *                        PO payment-term milestones, forward/auto-email to Accounts, post,
 *                        pay, and attach Payment & Invoice Evidence (visible in Supplier Ledger).
 */
export default function VendorBill() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const match = params.get("match");
  if (id && id !== "new") return <BillDetail key={id} id={id} />;
  return match ? <MatchedDraft key={match} id={match} /> : <NewBill />;
}

function MatchedDraft({ id }) {
  const navigate = useNavigate();
  const { data, error } = useResource("/procurement/invoice-matches/" + id);
  const [busy, setBusy] = useState(false);
  const [failure, fail] = useState("");
  const m = data?.match;
  if (error) return <p role="alert">{errText(error)}</p>;
  if (!m) return <TableSkeleton rows={3} cols={2} />;
  async function create() {
    setBusy(true);
    try {
      const result = await P2P.billFromReceipts({ matchId: id });
      navigate("/purchase/bills/" + result.data._id, { replace: true });
    } catch (e) { fail(errText(e)); setBusy(false); }
  }
  return <Panel title={"Vendor bill · " + m.poNumber}>
    <Link to={"/purchase/orders/" + idOf(m.purchaseOrder)}>Review purchase order</Link>
    <h3>{m.number} · Invoice {m.invoiceNo} · {fmtDate(m.invoiceDate)}</h3>
    <p>{m.lines.length} lines · Freight {fmtMoney(m.freight)} · Other charges {fmtMoney(m.otherCharges)} · GST {fmtMoney(m.taxTotal)}</p>
    <p>Printed {fmtMoney(m.invoiceTotal)} · Calculated on match {fmtMoney(m.computedTotal)}</p>
    {m.exceptions?.map((i, n) => <p key={n}>{i.message}</p>)}
    <p>Only allocated, accepted stock can be billed. Accounts must clear bill exceptions before posting.</p>
    {failure && <p role="alert">{failure}</p>}
    {m.vendorBill ? <Link to={"/purchase/bills/" + idOf(m.vendorBill)}>Open vendor bill</Link> :
      <button className="btn btn--primary" disabled={busy || !["MATCHED", "APPROVED"].includes(m.status)} onClick={create}>Create draft from match</button>}
  </Panel>;
}

function Accounts({ id, busy, act }) {
  const path = "/procurement/vendor-bills/" + id + "/accounts";
  const { data, error, reload } = useResource(path);
  const [mailNote, setMailNote] = useState("");
  const [handoff, setHandoff] = useState(null);
  useEffect(() => { setHandoff(null); setMailNote(""); }, [id]);
  if (error) return <p role="alert">{errText(error)}</p>;
  const info = data || handoff ? { ...(data || {}), ...(handoff || {}) } : null;
  if (!info) return null;
  const send = (explicitEmail) => {
    if (explicitEmail && !window.confirm("Email this bill summary to " + info.recipient + " through the mail centre?")) return;
    act(async () => {
      try {
        const res = await post(path, explicitEmail ? { email: true } : { autoEmail: true }, { silent: true });
        if (res?.data) setHandoff((prev) => ({ ...(prev || {}), ...res.data }));
        if (res?.data?.mailNote) setMailNote(res.data.mailNote);
      } finally { reload(); }
    }, explicitEmail ? `Emailed ${info.recipient}` : `Sent to Accounts (${info.recipient || "ERP inbox"})`);
  };
  return <Panel title="Accounts review & email handoff">
    <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
      {info.sentAt
        ? <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><CheckCircle2 size={15} style={{ color: "var(--ok, #16a34a)" }} /><span>Forwarded {fmtDate(info.sentAt)}</span></span>
        : <button className="btn btn-signal" disabled={busy} onClick={() => send(false)}><Send size={14} /> Send to Accounts</button>}
      {info.mailedAt
        ? <span className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><Mail size={14} /><span>Emailed {info.recipient} on {fmtDate(info.mailedAt)}</span></span>
        : info.recipient
          ? <button className="btn" disabled={busy} onClick={() => send(true)}><Mail size={14} /> Email Accounts · {info.recipient}</button>
          : <p className="muted" style={{ margin: 0 }}>Ask your administrator to configure this plant’s Accounts email. You can still forward in the ERP.</p>}
    </div>
    {mailNote && !info.mailedAt && <p className="muted cr-small" style={{ margin: "6px 0 0" }}>{mailNote}</p>}
  </Panel>;
}

function NewBill() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const focusGrn = params.get("grn") || "";
  const [orders, setOrders] = useState(null);
  const [poId, setPoId] = useState(params.get("po") || "");
  const [po, setPo] = useState(null);
  const [receipts, setReceipts] = useState(null);
  const [qty, setQty] = useState({}); // grnLineId → string
  const [rate, setRate] = useState({}); // grnLineId → string
  const [f, setF] = useState({ supplierBillNo: "", supplierBillDate: new Date().toISOString().slice(0, 10), dueDate: "", invoiceTotal: "", freight: "", otherCharges: "", varianceReason: "", remarks: "" });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  const [query, search] = useState("");
  const [listError, listFail] = useState("");
  const [matches, setMatches] = useState([]);
  useEffect(() => {
    let current = true;
    setOrders(null); listFail("");
    const timer = setTimeout(() => get("/procurement/vendor-bills/eligible-orders", { q: query }, { silent: true })
      .then((r) => { if (current) setOrders(r.data); })
      .catch((e) => { if (current) listFail(errText(e)); }), 250);
    return () => { current = false; clearTimeout(timer); };
  }, [query]);
  useEffect(() => {
    setPo(null); setReceipts(null); setQty({}); setRate({}); setErr(null); setMatches([]);
    if (!poId) return;
    let current = true;
    Promise.all([get(`/purchase/orders/${poId}`, undefined, { silent: true }), P2P.billable(poId),
      get("/procurement/invoice-matches", { purchaseOrder: poId, status: "APPROVED,MATCHED,ON_HOLD", limit: 500 }, { silent: true })]).then(([a, b, c]) => {
      if (!current) return;
      setMatches(c.data || []);
      const reserved = new Set((c.data || []).flatMap((m) => m.lines.flatMap((l) => l.allocations.map((x) => idOf(x.grnLine)))));
      setPo(a.data);
      const list = (b.data || []).map((g) => ({ ...g, lines: g.lines.map((l) => (reserved.has(idOf(l._id)) ? { ...l, billable: 0, reserved: true } : l)) }));
      setReceipts(list);
      const hasFocused = focusGrn && list.some((g) => idOf(g._id) === focusGrn);
      const q = {}; const rt = {};
      for (const g of b.data || []) for (const l of g.lines) {
        const selectThisGrn = !hasFocused || idOf(g._id) === focusGrn;
        if (selectThisGrn && l.billable > 0 && !reserved.has(idOf(l._id))) q[idOf(l._id)] = String(l.billable);
        const pl = (a.data?.lines || []).find((x) => idOf(x._id) === idOf(l.purchaseOrderLine)) || (a.data?.lines || []).find((x) => idOf(x.item) === idOf(l.item));
        rt[idOf(l._id)] = String(pl?.rate ?? "");
      }
      setQty(q); setRate(rt);
    }).catch((e) => { if (current) setErr(errText(e)); });
    return () => { current = false; };
  }, [poId, focusGrn]);

  const poLineOf = (l) => (po?.lines || []).find((x) => idOf(x._id) === idOf(l.purchaseOrderLine)) || (po?.lines || []).find((x) => idOf(x.item) === idOf(l.item));
  const picked = useMemo(() => (receipts || []).flatMap((g) => g.lines.filter((l) => Number(qty[idOf(l._id)]) > 0).map((l) => ({ g, l }))), [receipts, qty]);
  /* Display only — the server computes the bill with the PO's tax snapshot. */
  const est = useMemo(() => picked.reduce((t, { l }) => {
    const pl = poLineOf(l);
    const qVal = Number(qty[idOf(l._id)]) || 0;
    const invRate = Number(rate[idOf(l._id)] || 0);
    const poRate = Number(pl?.rate || 0);
    const disc = 1 - Number(pl?.discountPct || 0) / 100;
    const net = qVal * invRate * disc;
    const variance = (invRate - poRate) * disc * qVal;
    return {
      taxable: t.taxable + net,
      tax: t.tax + net * Number(pl?.taxRate || 0) / 100,
      variance: r2(t.variance + variance),
    };
  }, { taxable: 0, tax: 0, variance: 0 }), [picked, qty, rate, po]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasRateVariance = Math.abs(est.variance) > 0.005 || picked.some(({ l }) => {
    const pl = poLineOf(l);
    const rr = rate[idOf(l._id)];
    return rr !== "" && pl && Math.abs(Number(rr) - Number(pl.rate)) > 0.0001;
  });

  const problems = [
    !poId && "Choose the purchase order.",
    !f.supplierBillNo.trim() && "Enter the supplier's invoice number.",
    !picked.length && "Choose the received quantities this invoice is for.",
    ...picked.filter(({ l }) => Number(qty[idOf(l._id)]) > l.billable + 0.0005).map(({ l }) => `${l.item?.sku}: only ${fmtNum(l.billable)} is accepted and not yet billed.`),
  ].filter(Boolean);

  const save = async (sendToAccounts = false) => {
    setBusy(true); setErr(null);
    try {
      const { data } = await P2P.billFromReceipts({
        purchaseOrder: poId,
        supplierBillNo: f.supplierBillNo.trim(),
        supplierBillDate: f.supplierBillDate || undefined,
        dueDate: f.dueDate || undefined,
        invoiceTotal: f.invoiceTotal === "" ? undefined : Number(f.invoiceTotal),
        freight: Number(f.freight) || 0,
        otherCharges: Number(f.otherCharges) || 0,
        varianceReason: f.varianceReason?.trim() || undefined,
        remarks: f.remarks || undefined,
        sendToAccounts,
        lines: picked.map(({ g, l }) => {
          const pl = poLineOf(l);
          const rr = rate[idOf(l._id)];
          return { grn: g._id, grnLine: l._id, quantity: r3(qty[idOf(l._id)]), ...(rr !== "" && Number(rr) !== Number(pl?.rate) ? { rate: Number(rr) } : {}) };
        }),
      });
      const mailInfo = data?.handoff?.mailStatus === "SENT"
        ? ` · auto-emailed ${data.handoff.recipient}`
        : sendToAccounts ? " · forwarded to Accounts" : "";
      toast.success(`${data.number} entered — match ${MATCH_LABEL[data.match?.status] || data.match?.status}${mailInfo}`);
      navigate(`/purchase/bills/${data._id}`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <Link to="/purchase/bills" className="dsk-back muted"><ArrowLeft size={14} /> Vendor bills</Link>
      <PageHeader eyebrow="Purchase · Finance" title="Vendor bill from receipts"
        subtitle="Enter a supplier invoice against posted GRN receipts, or generate payment-term bills directly from any approved Purchase Order (advance, partial, or full delivery)." />
      <div className="pc-grid">
        <div className="stack">
          <Panel title="Purchase order">
            <TextInput aria-label="Search PO number" placeholder="Search PO number" value={query} onChange={(e) => search(e.target.value)} />
            {listError && <p role="alert">{listError}</p>}
            {orders?.length === 0 && <p>No outstanding receipts found. Check the plant, PO number and posted GRN.</p>}
            <Field label="PO with received, unbilled goods *">
              <select className="select" aria-label="Purchase order" value={poId} onChange={(e) => setPoId(e.target.value)}>
                <option value="">{orders ? "Choose…" : "Loading…"}</option>
                {(orders || []).map((o) => <option key={o._id} value={o._id}>{o.number} — {o.supplier?.name}</option>)}
                {poId && orders && !orders.some((o) => o._id === poId) && <option value={poId}>{po?.number || poId}</option>}
              </select>
            </Field>
            {matches.map((m) => <p key={m._id}>Invoice {m.invoiceNo} · {m.status} · {m.vendorBill
              ? <Link to={"/purchase/bills/" + idOf(m.vendorBill)}>Open vendor bill</Link>
              : m.status === "ON_HOLD"
                ? <Link to={"/purchase/orders/" + poId}>Resolve hold</Link>
                : <Link to={"/purchase/bills/new?match=" + m._id}>Create bill from match</Link>}</p>)}
            {po && <p className="muted" style={{ margin: 0 }}>{po.supplier?.name} · {po.supplyType === "INTRA" ? "CGST + SGST" : po.supplyType === "INTER" ? "IGST" : "GST"} · PO total {fmtMoney(po.grandTotal)}</p>}
          </Panel>
          <Panel title="Received and accepted, not yet billed" padded={false}>
            {poId && !receipts && !err && <TableSkeleton rows={3} cols={6} />}
            {receipts && !receipts.length && <EmptyState title="Nothing to bill" body="Every accepted quantity on this PO's posted GRNs is already billed — or no GRN is posted yet." />}
            {(receipts || []).map((g) => (
              <div key={g._id} className="pc-group">
                <div className="pc-group__head">
                  <b className="mono-xs">{g.number}{focusGrn && idOf(g._id) === focusGrn ? " · selected GRN" : ""}</b>
                  <span className="muted cr-small">{fmtDate(g.date)}{g.gateEntryNumber ? ` · gate ${g.gateEntryNumber}` : ""}</span>
                </div>
                <div className="table-wrap"><table className="grid-table dsk-table">
                  <thead><tr><th>Item</th><th className="num">Accepted</th><th className="num">Billed</th><th className="num">Bill now</th><th className="num">Invoice rate</th><th className="num">Rate variance</th></tr></thead>
                  <tbody>{g.lines.map((l) => {
                    const lid = idOf(l._id); const pl = poLineOf(l);
                    const bad = Number(qty[lid] || 0) > l.billable + 0.0005;
                    const invRate = rate[lid] === "" || rate[lid] == null ? Number(pl?.rate || 0) : Number(rate[lid]);
                    const poRate = Number(pl?.rate || 0);
                    const off = rate[lid] !== "" && pl && Math.abs(invRate - poRate) > 0.0001;
                    const qVal = Number(qty[lid] || 0);
                    const disc = 1 - Number(pl?.discountPct || 0) / 100;
                    const lineVar = r2((invRate - poRate) * disc * qVal);
                    return (
                      <tr key={lid}>
                        <td data-label="Item"><ItemCell item={l.item} /></td>
                        <td data-label="Accepted" className="num">{fmtNum(l.accepted)}</td>
                        <td data-label="Billed" className="num">{fmtNum(l.billed)}</td>
                        <td data-label="Bill now" className="num"><input className={`input pc-num${bad ? " is-invalid" : ""}`} type="number" min="0" max={l.billable} step="any" inputMode="decimal" disabled={!(l.billable > 0)} value={qty[lid] ?? ""} onChange={(e) => setQty((x) => ({ ...x, [lid]: e.target.value }))} aria-label={`Bill quantity ${l.item?.sku}`} aria-invalid={bad || undefined} />{l.reserved && <span>Use match above</span>}</td>
                        <td data-label="Invoice rate" className="num"><input className={`input pc-num${off ? " is-invalid" : ""}`} type="number" min="0" step="any" inputMode="decimal" disabled={l.reserved} value={rate[lid] ?? ""} onChange={(e) => setRate((x) => ({ ...x, [lid]: e.target.value }))} aria-label={`Invoice rate ${l.item?.sku}`} />
                          {pl && <div className="muted cr-small">PO {fmtMoney(pl.rate)} · GST {pl.taxRate}%</div>}</td>
                        <td data-label="Rate variance" className="num cell-num" style={{ color: lineVar > 0.005 ? "var(--alert, #dc2626)" : lineVar < -0.005 ? "var(--ok, #16a34a)" : undefined, fontWeight: Math.abs(lineVar) > 0.005 ? 600 : undefined }}>
                          {Math.abs(lineVar) > 0.005 ? `${lineVar > 0 ? "+" : ""}${fmtMoney(lineVar)}` : "—"}
                        </td>
                      </tr>
                    );
                  })}</tbody>
                </table></div>
              </div>
            ))}
          </Panel>
        </div>
        <div className="pc-sticky stack">
          <Panel title="Supplier's invoice">
            <Field label="Invoice number *" hint="The same number from the same supplier is refused, whatever its case or spacing."><TextInput value={f.supplierBillNo} onChange={(e) => setF({ ...f, supplierBillNo: e.target.value })} /></Field>
            <div className="dsk-form-grid">
              <Field label="Invoice date"><TextInput type="date" value={f.supplierBillDate} onChange={(e) => setF({ ...f, supplierBillDate: e.target.value })} /></Field>
              <Field label="Due date" hint="Default: invoice date + payment terms"><TextInput type="date" value={f.dueDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} /></Field>
              <Field label="Invoice total (₹)" hint="As printed — compared with the computed total"><TextInput type="number" min="0" step="any" inputMode="decimal" value={f.invoiceTotal} onChange={(e) => setF({ ...f, invoiceTotal: e.target.value })} /></Field>
              <Field label="Other charges (₹)"><TextInput type="number" step="any" value={f.otherCharges} onChange={(e) => setF({ ...f, otherCharges: e.target.value })} /></Field>
              <Field label="Freight (₹)"><TextInput type="number" min="0" step="any" inputMode="decimal" value={f.freight} onChange={(e) => setF({ ...f, freight: e.target.value })} /></Field>
            </div>
            {hasRateVariance && (
              <Field label="Rate variance reason (sent to Accounts)" hint="Shown to Finance in Vendor bills so Accounts can review and accept the rate difference.">
                <TextArea rows={2} value={f.varianceReason} onChange={(e) => setF({ ...f, varianceReason: e.target.value })} placeholder="Supplier billed revised copper/raw material rate — confirm with Accounts" />
              </Field>
            )}
            <Field label="Remarks"><TextArea rows={2} value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} /></Field>
            <dl className="pc-sum">
              <dt>Taxable (estimate)</dt><dd>{fmtMoney(est.taxable)}</dd>
              <dt>GST (estimate)</dt><dd>{fmtMoney(est.tax)}</dd>
              {hasRateVariance && (
                <>
                  <dt style={{ color: est.variance > 0 ? "var(--alert, #dc2626)" : "var(--ok, #16a34a)" }}>Rate variance vs PO</dt>
                  <dd style={{ color: est.variance > 0 ? "var(--alert, #dc2626)" : "var(--ok, #16a34a)", fontWeight: 600 }}>{est.variance > 0 ? "+" : ""}{fmtMoney(est.variance)}</dd>
                </>
              )}
              <dt className="is-total">About</dt><dd className="is-total">{fmtMoney(Math.round(est.taxable + est.tax + Number(f.otherCharges || 0) + Number(f.freight || 0)))}</dd>
            </dl>
            {problems.length > 0 && poId && <ul className="pc-issues">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
            {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
            <div className="stack" style={{ gap: 8, marginTop: 12 }}>
              <button className="btn btn-signal" style={{ width: "100%", minHeight: 44 }} disabled={busy || problems.length > 0} onClick={() => save(true)}>
                <Send size={14} /> {busy ? "Creating & sending…" : "Create bill & send to Accounts"}
              </button>
              <button className="btn" style={{ width: "100%", minHeight: 38 }} disabled={busy || problems.length > 0} onClick={() => save(false)}>
                {busy ? "Entering…" : "Enter bill (draft)"}
              </button>
            </div>
            <p className="hint" style={{ marginBottom: 0 }}>Sending to Accounts forwards this bill to Finance for acceptance and auto-emails <code>accounts@nemrgroup.com</code>.</p>
          </Panel>
        </div>
      </div>
    </>
  );
}

function PostedPayments({ id, files }) {
  const { data, loading, error, reload } = useResource(`/purchase/bills/${id}/payments`, undefined, { live: ["SupplierPayment"] });
  return <Panel title="Posted payments against this bill">
    {error ? <button className="btn" onClick={reload}>Retry payment history</button>
      : loading ? <TableSkeleton rows={2} cols={4} />
      : !data?.length ? <p>No posted payments found.</p>
      : <div className="table-wrap"><table className="grid-table">
        <thead><tr><th>Date</th><th>Payment</th><th>Mode / reference</th><th>Evidence on bill</th><th className="num">Applied</th></tr></thead>
        <tbody>{data.map(payment => <tr key={payment._id}>
          <td>{fmtDate(payment.date)}</td>
          <td><Link to={`/accounts/supplier-payments/${payment._id}`}>{payment.number}</Link></td>
          <td>{payment.mode} {payment.referenceNo}</td>
          <td>{payment.attachments?.map(file => files?.find(f => f._id === file)?.originalName || "Check attachments").join(", ") || "—"}</td>
          <td className="num">{fmtMoney(payment.amount)}</td>
        </tr>)}</tbody>
      </table></div>}
  </Panel>;
}

function BillDetail({ id }) {
  const toast = useToast();
  const { can } = useAuth();
  const reduce = useReducedMotion();
  const { data: bill, loading, error, reload } = useResource(`/purchase/bills/${id}`, undefined, { live: ["VendorBill", "SupplierPayment"] });
  const { data: files, reload: reloadFiles } = useResource("/files", { entityType: "VendorBill", entityId: id });
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(null); // 'override' | 'cancel' | 'variance'
  const [reason, setReason] = useState("");
  const [accept, setAccept] = useState(""); // 'INVOICE' | 'COMPUTED' on a total mismatch
  const [varRates, setVarRates] = useState({});
  const [varInvTotal, setVarInvTotal] = useState("");
  const [varReason, setVarReason] = useState("");
  const [varSendAccounts, setVarSendAccounts] = useState(true);
  const [err, setErr] = useState(null);
  const act = async (fn, msg) => {
    setBusy(true); setErr(null);
    try { await fn(); if (msg) toast.success(msg); setAsk(null); setReason(""); reload(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  if (loading && !bill) return <TableSkeleton rows={6} cols={5} />;
  if (error && !bill) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!bill) return null;
  const m = bill.match || {};
  const isPoTermBill = bill.billingMode === "PO_PAYMENT_TERM";
  /* Not posted yet: nothing is claimed on the receipts, so the bill can still be accepted, corrected or cancelled. */
  const open = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED"].includes(bill.status);
  const draft = ["DRAFT", "APPROVED"].includes(bill.status);
  const cancellable = ["DRAFT", "APPROVED", "REJECTED"].includes(bill.status);
  const mayBillEdit = can("purchase.create", "accounts.create");
  const mayPost = can("accounts.post") && draft && ["MATCHED", "OVERRIDDEN"].includes(m.status || (bill.purchaseOrder ? "" : "MATCHED"));
  const qtyIssue = (m.issues || []).some((i) => ["QTY", "NO_RECEIPT", "GRN_NOT_POSTED"].includes(i.code));
  const totalIssue = (m.issues || []).some((i) => i.code === "TOTAL");
  const computed = Math.round((Number(bill.grandTotal) - Number(m.adjustment || 0)) * 100) / 100;
  const intra = bill.supplyType === "INTRA";
  const priceVariance = r2(m.priceVariance ?? (bill.lines || []).reduce((s, l) => s + Number(l.rateVariance || 0), 0));

  const openVarianceModal = () => {
    setVarRates(Object.fromEntries((bill.lines || []).map((l) => [l._id, String(l.rate ?? "")])));
    setVarInvTotal(bill.invoiceTotal != null ? String(bill.invoiceTotal) : "");
    setVarReason(m.varianceReason || "");
    setVarSendAccounts(true);
    setErr(null);
    setAsk("variance");
  };

  const saveVariance = () => act(async () => {
    await P2P.updateBillRateVariance(id, {
      lines: (bill.lines || []).map((l) => ({ billLine: l._id, rate: Number(varRates[l._id] ?? l.rate) })),
      invoiceTotal: varInvTotal === "" ? null : Number(varInvTotal),
      varianceReason: varReason.trim(),
      sendToAccounts: varSendAccounts,
    });
  }, varSendAccounts ? "Rate variance updated & sent to Accounts" : "Rate variance updated on bill");

  return (
    <>
      <Link to="/purchase/bills" className="dsk-back muted"><ArrowLeft size={14} /> Vendor bills</Link>
      <PageHeader eyebrow={isPoTermBill ? "Vendor bill · PO payment term" : "Vendor bill"} title={bill.number}
        subtitle={`${bill.supplier?.name || ""} · supplier invoice ${bill.supplierBillNo || "—"} of ${fmtDate(bill.supplierBillDate)}${bill.dueDate ? ` · due ${fmtDate(bill.dueDate)}` : ""}`}
        actions={<div className="dsk-actions">
          <StatusPill value={bill.status} />
          {bill.supplier && can("accounts.read") && (
            <Link className="btn btn--ghost" to={`/accounts/party-ledger?side=suppliers&party=${idOf(bill.supplier)}`}>
              <BookOpen size={14} /> Supplier ledger
            </Link>
          )}
          {open && bill.purchaseOrder && !isPoTermBill && !bill.sourceMatch && mayBillEdit && (
            <button className="btn btn--ghost" disabled={busy} onClick={openVarianceModal}><SlidersHorizontal size={14} /> Update rate variance</button>
          )}
          {open && bill.purchaseOrder && <button className="btn btn--ghost" disabled={busy} onClick={() => act(() => P2P.matchBill(id), "Match re-checked")}><RefreshCw size={14} /> Re-check match</button>}
          {open && m.status === "EXCEPTION" && !qtyIssue && can("accounts.approve", "admin.update") && <button className="btn btn-signal" onClick={() => { setAccept(""); setAsk("override"); }}><ShieldAlert size={14} /> Accept mismatch</button>}
          {bill.status === "DRAFT" && can("purchase.create") && <button className="btn btn--ghost" disabled={busy || m.status === "EXCEPTION"} title={m.status === "EXCEPTION" ? "Clear the match exceptions first — accounts accepts the difference, or cancel the bill" : undefined} onClick={() => act(() => post(`/purchase/bills/${id}/submit`, {}, { silent: true }), "Submitted — approval runs where a policy applies")}>Submit for approval</button>}
          {cancellable && mayBillEdit && <button className="btn btn-danger" onClick={() => setAsk("cancel")}><XCircle size={14} /> Cancel bill</button>}
          {mayPost && <button className="btn btn-signal" disabled={busy} onClick={() => act(() => post(`/purchase/bills/${id}/post`, {}, { silent: true }), `${bill.number} posted — payable recorded`)}><BookCheck size={14} /> Post</button>}
          {bill.status === "POSTED" && bill.outstanding > 0 && can("accounts.create", "accounts.post") && <Link className="btn btn-signal" to={`/accounts/supplier-payments/new?supplier=${idOf(bill.supplier)}&bill=${id}`}><Banknote size={14} /> Record part or full payment</Link>}
        </div>} />
      {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}

      {bill.purchaseOrder && (isPoTermBill ? (
        <motion.div initial={reduce ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className={`banner ${m.status === "EXCEPTION" ? "tone-alert" : "tone-ok"}`} role="status" style={{ marginBottom: 14 }}>
          <b>{m.status === "EXCEPTION" ? <ShieldAlert size={15} style={{ verticalAlign: -3 }} /> : <CheckCircle2 size={15} style={{ verticalAlign: -3 }} />} PO Payment Term Bill · <Link to={`/purchase/orders/${idOf(bill.purchaseOrder)}`} style={{ textDecoration: "underline" }}>{bill.purchaseOrder?.number || "Open PO"}</Link></b>
          {bill.paymentTerm?.label && <span> · <strong>{bill.paymentTerm.label}</strong></span>}
          {bill.paymentTerm?.percentage != null && <span> ({bill.paymentTerm.percentage}% of PO {fmtMoney(bill.paymentTerm.poGrandTotal)})</span>}
          {bill.dueDate && <span> · Due {fmtDate(bill.dueDate)}</span>}
          {bill.paymentTerm?.termText && <div className="cr-small">PO Payment Terms: {bill.paymentTerm.termText}</div>}
          {(m.issues || []).length > 0 && <ul className="pc-issues" style={{ background: "transparent", padding: "4px 0 0 18px" }}>{m.issues.map((i, k) => <li key={k}><b>{i.code}</b> — {i.message}</li>)}</ul>}
        </motion.div>
      ) : (
        <motion.div initial={reduce ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className={`banner ${m.status === "EXCEPTION" ? "tone-alert" : m.status === "OVERRIDDEN" ? "tone-warn" : "tone-ok"}`} role="status" style={{ marginBottom: 14 }}>
          <b>{m.status === "MATCHED" ? <CheckCircle2 size={15} style={{ verticalAlign: -3 }} /> : <ShieldAlert size={15} style={{ verticalAlign: -3 }} />} PO–GRN–invoice: {MATCH_LABEL[m.status] || "not checked"}</b>
          {Math.abs(priceVariance) > 0.005 && <span> · Rate variance: <strong>{priceVariance > 0 ? "+" : ""}{fmtMoney(priceVariance)}</strong></span>}
          {m.checkedAt && <span className="muted"> · checked {fmtDate(m.checkedAt)}</span>}
          {m.varianceReason && <div className="cr-small">Rate variance note: {m.varianceReason}</div>}
          {m.status === "OVERRIDDEN" && m.overrideReason && <div>Accepted by accounts: {m.overrideReason}</div>}
          {m.acceptedValue && <div className="cr-small">Bill carries {m.acceptedValue === "INVOICE" ? "the supplier's invoice total" : "the computed total"} {fmtMoney(m.acceptedTotal)} (computed {fmtMoney(m.computedTotal)}{Number(m.adjustment) ? `, difference ${fmtMoney(m.adjustment)} posted as landed cost` : ""}).</div>}
          {(m.issues || []).length > 0 && <ul className="pc-issues" style={{ background: "transparent", padding: "4px 0 0 18px" }}>{m.issues.map((i, k) => <li key={k}><b>{i.code}</b> — {i.message}</li>)}</ul>}
          {qtyIssue && open && <div className="cr-small">A quantity mismatch cannot be accepted: cancel this bill and enter it for what was received.</div>}
        </motion.div>
      ))}

      <div className="pc-kpis">
        <div className="pc-kpi"><div className="pc-kpi__label">Bill total</div><div className="pc-kpi__value">{fmtMoney(bill.grandTotal)}</div></div>
        {Math.abs(priceVariance) > 0.005 && (
          <div className="pc-kpi"><div className="pc-kpi__label">Rate variance vs PO</div><div className="pc-kpi__value" style={{ color: priceVariance > 0 ? "var(--alert, #dc2626)" : "var(--ok, #16a34a)" }}>{priceVariance > 0 ? "+" : ""}{fmtMoney(priceVariance)}</div></div>
        )}
        <div className="pc-kpi"><div className="pc-kpi__label">Paid</div><div className="pc-kpi__value">{fmtMoney(bill.amountPaid)}</div></div>
        <div className="pc-kpi is-liability"><div className="pc-kpi__label">Remaining payable</div><div className="pc-kpi__value">{fmtMoney(bill.outstanding)}</div></div>
      </div>

      {["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(bill.status) && mayBillEdit && <Accounts id={id} busy={busy} act={act} />}
      <Panel title="Lines" padded={false}>
        <div className="table-wrap"><table className="grid-table dsk-table">
          <thead><tr><th>Item / receipt</th><th className="num">Qty</th><th className="num">PO rate</th><th className="num">Invoice rate</th><th className="num">Rate variance</th><th className="num">Taxable</th><th className="num">GST</th><th className="num">Total</th></tr></thead>
          <tbody>{(bill.lines || []).map((l) => {
            const rv = r2(l.rateVariance || 0);
            return (
              <tr key={l._id}>
                <td data-label="Item"><ItemCell name={l.description || l.item?.name} sku={l.item?.sku} /><div className="muted cr-small">{String(l.remarks || "").split(" · ")[0]}{l.hsnSac ? ` · HSN ${l.hsnSac}` : ""}</div></td>
                <td data-label="Qty" className="num">{fmtNum(l.quantity)}</td>
                <td data-label="PO rate" className="num muted">{l.poRate != null ? fmtMoney(l.poRate) : "—"}</td>
                <td data-label="Invoice rate" className="num">{fmtMoney(l.rate)}</td>
                <td data-label="Rate variance" className="num cell-num" style={{ color: rv > 0.005 ? "var(--alert, #dc2626)" : rv < -0.005 ? "var(--ok, #16a34a)" : undefined, fontWeight: Math.abs(rv) > 0.005 ? 600 : undefined }}>
                  {Math.abs(rv) > 0.005 ? `${rv > 0 ? "+" : ""}${fmtMoney(rv)}` : "—"}
                </td>
                <td data-label="Taxable" className="num">{fmtMoney(l.taxableValue ?? l.quantity * l.rate)}</td>
                <td data-label="GST" className="num">{l.taxRate}%<div className="muted cr-small">{intra ? `${fmtMoney(l.cgstAmount)} + ${fmtMoney(l.sgstAmount)}` : fmtMoney(l.igstAmount ?? l.taxAmount)}</div></td>
                <td data-label="Total" className="num">{fmtMoney(l.lineTotal)}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
        <div style={{ padding: "10px 14px", display: "flex", justifyContent: "flex-end" }}>
          <dl className="pc-sum" style={{ minWidth: 260 }}>
            <dt>Taxable</dt><dd>{fmtMoney(bill.subTotal)}</dd>
            {intra ? (<><dt>CGST</dt><dd>{fmtMoney(bill.cgstTotal)}</dd><dt>SGST</dt><dd>{fmtMoney(bill.sgstTotal)}</dd></>) : (<><dt>IGST</dt><dd>{fmtMoney(bill.igstTotal ?? bill.taxTotal)}</dd></>)}
            {Number(bill.freight) > 0 && (<><dt>Freight</dt><dd>{fmtMoney(bill.freight)}</dd></>)}
            {Number(bill.otherCharges || 0) !== 0 && (<><dt>Other charges</dt><dd>{fmtMoney(bill.otherCharges)}</dd></>)}
            {Math.abs(priceVariance) > 0.005 && (<><dt>Rate variance (vs PO)</dt><dd style={{ color: priceVariance > 0 ? "var(--alert, #dc2626)" : "var(--ok, #16a34a)" }}>{priceVariance > 0 ? "+" : ""}{fmtMoney(priceVariance)}</dd></>)}
            {Number(m.adjustment) ? (<><dt>Accepted difference</dt><dd>{fmtMoney(m.adjustment)}</dd></>) : null}
            <dt>Round off</dt><dd>{fmtMoney(bill.roundOff)}</dd>
            <dt className="is-total">Total</dt><dd className="is-total">{fmtMoney(bill.grandTotal)}</dd>
          </dl>
        </div>
      </Panel>

      {can("accounts.read") && ["POSTED", "CLOSED"].includes(bill.status) && <PostedPayments id={id} files={files} />}
      <Panel
        title={`Payment & invoice evidence${files?.length ? ` · ${files.length}` : ""}`}
        actions={bill.supplier && can("accounts.read") ? (
          <Link className="btn btn-sm btn-ghost" to={`/accounts/party-ledger?side=suppliers&party=${idOf(bill.supplier)}`}>
            <Paperclip size={13} /> View in supplier ledger
          </Link>
        ) : undefined}
      >
        <p className="muted cr-small" style={{ marginTop: 0, marginBottom: 10 }}>
          Attach the supplier&apos;s tax invoice / proforma, NEFT/RTGS/UTR payment receipt, or remittance advice here. Every uploaded file is automatically linked in the Supplier Ledger.
        </p>
        <FileUpload
          category="vendor-bills"
          entityType="VendorBill"
          entityId={id}
          existing={files || []}
          onUploaded={reloadFiles}
          canDelete={can("accounts.create", "accounts.update", "purchase.create")}
        />
      </Panel>

      <Modal open={ask === "override" || ask === "cancel"} onClose={() => setAsk(null)} title={ask === "override" ? "Accept the mismatch" : "Cancel this bill"}
        footer={<><button className="btn" onClick={() => setAsk(null)}>Back</button>
          <button className={`btn ${ask === "override" ? "btn-signal" : "btn-danger"}`} disabled={busy || reason.trim().length < (ask === "override" ? 10 : 5) || (ask === "override" && totalIssue && !accept)}
            onClick={() => (ask === "override" ? act(() => P2P.overrideMatch(id, reason.trim(), totalIssue ? accept : undefined), "Mismatch accepted — the bill can be posted") : act(() => P2P.cancelBill(id, reason.trim()), `${bill.number} cancelled`))}>
            {ask === "override" ? "Accept and allow posting" : "Cancel bill"}</button></>}>
        <p className="muted" style={{ marginTop: 0 }}>{ask === "override"
          ? "Price, tax or total differences only. You cannot accept a bill you entered yourself; the reason and your name are kept on the bill and in the audit log."
          : "Only a bill that is not posted can be cancelled. Nothing was billed yet, so the receipts stay available for the correct bill. A posted bill is reversed with a debit note."}</p>
        {ask === "override" && totalIssue && (
          <fieldset className="field" style={{ border: 0, padding: 0, margin: "0 0 10px" }}>
            <legend className="cr-small" style={{ fontWeight: 600, marginBottom: 6 }}>Value the bill carries — what is posted, paid and shown on the PO *</legend>
            <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 36 }}>
              <input type="radio" name="accept" checked={accept === "INVOICE"} onChange={() => setAccept("INVOICE")} />
              Supplier&apos;s invoice total <b>{fmtMoney(bill.invoiceTotal)}</b> <span className="muted cr-small">— difference {fmtMoney(Number(bill.invoiceTotal || 0) - computed)} kept on the bill</span>
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 36 }}>
              <input type="radio" name="accept" checked={accept === "COMPUTED"} onChange={() => setAccept("COMPUTED")} />
              Computed total <b>{fmtMoney(computed)}</b> <span className="muted cr-small">— PO rates × received + GST and charges</span>
            </label>
          </fieldset>
        )}
        <Field label="Reason *" hint={`At least ${ask === "override" ? 10 : 5} characters.`}><TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
      </Modal>

      <Modal open={ask === "variance"} onClose={() => setAsk(null)} title={`Update rate variance — ${bill.number}`}
        footer={<><button className="btn" onClick={() => setAsk(null)} disabled={busy}>Cancel</button>
          <button className="btn btn-signal" disabled={busy} onClick={saveVariance}>
            {busy ? "Saving…" : varSendAccounts ? "Update & send to Accounts" : "Save rate variance"}
          </button></>}>
        <p className="muted" style={{ marginTop: 0 }}>
          Update the supplier&apos;s billed unit rate where it differs from the PO rate. Received quantities stay locked to the GRN, GST recalculates automatically, and Finance sees the rate variance to review and accept.
        </p>
        <div className="table-wrap" style={{ marginBottom: 12 }}>
          <table className="grid-table">
            <thead><tr><th>Item</th><th className="right">Qty</th><th className="right">PO rate</th><th className="right">Invoice rate</th><th className="right">Variance</th></tr></thead>
            <tbody>
              {(bill.lines || []).map((l) => {
                const poR = l.poRate != null ? Number(l.poRate) : Number(l.rate || 0);
                const curR = Number(varRates[l._id] ?? l.rate ?? 0);
                const dv = r2((curR - poR) * (1 - Number(l.discountPct || 0) / 100) * Number(l.quantity || 0));
                return (
                  <tr key={l._id}>
                    <td><ItemCell name={l.description || l.item?.name} sku={l.item?.sku} /></td>
                    <td className="right cell-num">{fmtNum(l.quantity)}</td>
                    <td className="right cell-num muted">{fmtMoney(poR)}</td>
                    <td className="right">
                      <input className="input num-input" style={{ width: 110, height: 28 }} type="number" min="0" step="any"
                        value={varRates[l._id] ?? ""} onChange={(e) => setVarRates((prev) => ({ ...prev, [l._id]: e.target.value }))} />
                    </td>
                    <td className="right cell-num" style={{ color: dv > 0.005 ? "var(--alert, #dc2626)" : dv < -0.005 ? "var(--ok, #16a34a)" : undefined }}>
                      {Math.abs(dv) > 0.005 ? `${dv > 0 ? "+" : ""}${fmtMoney(dv)}` : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Field label="Printed invoice total (₹, optional)"><TextInput type="number" min="0" step="any" value={varInvTotal} onChange={(e) => setVarInvTotal(e.target.value)} /></Field>
        <Field label="Rate variance reason for Accounts"><TextArea rows={2} value={varReason} onChange={(e) => setVarReason(e.target.value)} placeholder="Explain why supplier rate differs from PO rate" /></Field>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginTop: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={varSendAccounts} onChange={(e) => setVarSendAccounts(e.target.checked)} />
          <span>Forward updated rate variance to Accounts &amp; auto-email <code>accounts@nemrgroup.com</code></span>
        </label>
        {err && <div className="pc-inline-err" role="alert" style={{ marginTop: 8 }}><CircleAlert size={15} /> {err}</div>}
      </Modal>
    </>
  );
}
