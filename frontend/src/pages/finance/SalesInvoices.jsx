import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { Plus, FileText, Download, Search, Truck, CircleAlert, Receipt, X, Mail } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, get, post, unwrap } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, StatusPill, EmptyState, TableSkeleton, Drawer, Field, TextInput, TextArea, fmtDate, fmtDateTime, fmtMoney } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { fmtWait } from "../dispatch/ShipmentProcess.jsx";
import ShipmentInvoiceForm from "../../components/sales/ShipmentInvoiceForm.jsx";
import InvoiceShipToFields from "../../components/sales/InvoiceShipToFields.jsx";
import DocumentMailButton from "../../components/DocumentMailButton.jsx";
import "../../styles/dispatch.css";
import "../../styles/shipment-invoice.css";

/**
 * Finance › Sales invoices.
 *
 * A tax invoice bills one shipment that Dispatch has sent. The quantities are
 * the shipment's; the LR number, LR date & time, transporter and vehicle are
 * the ones Dispatch recorded (read-only here). Rates, discounts, GST and HSN
 * come from the sales order lines. Each shipment is billed once.
 *
 * The list shows what each invoice is for and where its money stands: total,
 * received (receipts and applied advances), balance, and paid / partly paid /
 * overdue. Opening an invoice lists the receipts that settled it.
 */
const PAY = {
  PAID: ["ok", "Paid"], PARTIAL: ["warn", "Part paid"], PARTIAL_OVERDUE: ["bad", "Part paid · overdue"],
  UNPAID: ["info", "Unpaid"], OVERDUE: ["bad", "Overdue"], DRAFT: ["muted", "Draft"], CANCELLED: ["muted", "Cancelled"],
};
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

/* Every copy the plant prints (original for recipient, duplicate for transporter, triplicate for
   supplier) unless `copies` asks for fewer. */
async function openPdf(id, { copies, download = false } = {}) {
  const res = await api.get(`/sales/invoices/${id}/pdf`, { params: { ...(copies ? { copies } : {}), ...(download ? { download: 1 } : {}) }, responseType: "blob" });
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  if (download) {
    const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || "invoice.pdf";
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
  } else window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function PayPill({ value }) {
  const [tone, label] = PAY[value] || ["muted", value || "—"];
  return <span className={`pill pill--${tone}`}>{label}</span>;
}

/** Display only — the server computes the posted figures with the same formula. */
function preview(lines, intra) {
  let taxable = 0; let tax = 0;
  for (const l of lines) {
    const t = round2(Number(l.qty || 0) * l.rate * (1 - (l.discountPct || 0) / 100));
    taxable += t; tax += round2((t * (l.taxRate || 0)) / 100);
  }
  taxable = round2(taxable); tax = round2(tax);
  const exact = round2(taxable + tax); const grand = Math.round(exact);
  return { taxable, tax, cgst: intra ? round2(tax / 2) : 0, sgst: intra ? round2(tax - round2(tax / 2)) : 0, igst: intra ? 0 : tax, roundOff: round2(grand - exact), grand };
}

export default function SalesInvoices() {
  const { can } = useAuth();
  const mayRaise = can("accounts.post");
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [params] = useSearchParams();
  const [openId, setOpenId] = useState(params.get("invoice"));
  const [draftId, setDraftId] = useState(params.get("draft"));
  const [notice, setNotice] = useState(null);
  /* Accounts raises and posts the shipment invoices; Sales reads them. */
  const mayComplete = can("accounts.update") || can("accounts.post");
  /* Round 122: a posted invoice can be mailed to the customer (the server checks the same keys). */
  const mayMail = can("accounts.post") || can("accounts.update") || can("sales.update");
  const { data, loading, error, reload } = useResource("/sales/invoices", { page, limit: 25, q: query || undefined, status: status || undefined }, { live: ["SalesInvoice", "CustomerReceipt"] });
  const rows = data?.rows || [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  const totals = useMemo(() => rows.reduce((t, r) => ({ total: t.total + (r.grandTotal || 0), received: t.received + (r.received || 0), balance: t.balance + (r.outstanding || 0) }), { total: 0, received: 0, balance: 0 }), [rows]);

  return (
    <>
      <PageHeader eyebrow="Finance" title="Sales invoices"
        subtitle="Dispatch creates a shipment; its invoice comes with it. Accounts completes and posts it (PO, vehicle, LR, e-way bill); Dispatch then packs and clears the shipment for the gate. Printed in three copies. Rates and GST come from the sales order."
        actions={mayRaise && !creating && <button className="btn btn--ghost" onClick={() => { setCreating(true); setNotice(null); }} title="For shipments dispatched before invoices came with the plan"><Plus size={14} /> Invoice an earlier shipment</button>} />

      {mayComplete && <ToComplete onOpen={(id) => setDraftId(id)} />}
      {draftId && <ShipmentInvoiceForm id={draftId} onClose={() => setDraftId(null)} onPosted={(out) => {
        setDraftId(null);
        const inv = out?.invoice;
        setNotice(inv ? `${inv.number} posted and attached to ${out.shipment?.number || "the shipment"} — ${fmtMoney(inv.grandTotal)}${out.advancesApplied ? `; advance of ${fmtMoney(out.advancesApplied)} applied` : ""}. Dispatch packs and clears it next. Print it from the list: three copies.${out.advanceWarning ? ` ${out.advanceWarning}` : ""}` : "Invoice posted.");
        reload();
        if (inv?._id) setOpenId(inv._id);
      }} />}

      {creating && (
        <NewInvoice onClose={() => setCreating(false)} onRaised={(out) => {
          setCreating(false);
          const inv = out?.invoice;
          setNotice(inv ? `${inv.number} raised and posted for ${out.shipment?.number || "the shipment"} — ${fmtMoney(inv.grandTotal)}${out.advancesApplied ? `; advance of ${fmtMoney(out.advancesApplied)} applied` : ""}.${out.advanceWarning ? ` ${out.advanceWarning}` : ""}` : "Invoice raised.");
          reload();
          if (inv?._id) setOpenId(inv._id);
        }} />
      )}
      {notice && <div className="banner banner--ok" role="status" style={{ marginBottom: 12 }}>{notice}</div>}

      <div className="wcv-cards">
        {[["Invoiced (this page)", totals.total], ["Received", totals.received], ["Balance to collect", totals.balance]].map(([l, v]) => (
          <div key={l} className="wcv-card"><div className="wcv-card__label">{l}</div><b style={{ fontSize: 20 }}>{fmtMoney(v)}</b></div>
        ))}
      </div>

      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {[["", "All"], ["POSTED", "Posted"], ["DRAFT", "Draft"], ["CANCELLED", "Cancelled"]].map(([k, l]) => (
              <button key={l} className={`chip${status === k ? " is-on" : ""}`} onClick={() => { setPage(1); setStatus(k); }}>{l}</button>
            ))}
          </div>
          <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search invoice number</span>
            <input className="input" placeholder="Invoice number — Enter" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); setQuery(q.trim()); } }} /></label>
        </div>
        {loading && !data && <TableSkeleton rows={5} cols={8} />}
        {error && !data && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div>}
        {data && !rows.length && <EmptyState title="No invoices yet" body={mayRaise ? "Raise one with New invoice once Dispatch has sent a shipment." : "Finance raises invoices after dispatch."} />}
        {rows.length > 0 && (
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Invoice</th><th>Customer / GSTIN</th><th>Order · shipment</th><th className="num">Total</th><th className="num">Received</th><th className="num">Balance</th><th>Payment</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r._id} className="row-link" tabIndex={0} onClick={() => (r.draft ? setDraftId(r._id) : setOpenId(r._id))} onKeyDown={(e) => { if (e.key === "Enter") (r.draft ? setDraftId(r._id) : setOpenId(r._id)); }}>
                <td data-label="Invoice"><b className="mono-xs">{r.draft ? "Draft" : r.number}</b><div className="muted cr-small">{r.draft ? `with plan ${r.shipmentNumber || ""} — to complete` : <>{fmtDate(r.date)}{r.dueDate ? ` · due ${fmtDate(r.dueDate)}` : ""}</>}</div></td>
                <td data-label="Customer">{r.customer || "—"}<div className="muted cr-small mono-xs">{r.gstin || "unregistered (B2C)"}</div></td>
                <td data-label="Order · shipment" className="mono-xs">{r.salesOrder?.number || "—"}{r.shipmentNumber && <div className="muted cr-small">{r.shipmentNumber}{r.lrNumber ? ` · LR ${r.lrNumber}` : ""}</div>}</td>
                <td data-label="Total" className="num">{r.draft ? "—" : fmtMoney(r.grandTotal)}</td>
                <td data-label="Received" className="num">{r.draft ? "—" : fmtMoney(r.received)}</td>
                <td data-label="Balance" className="num"><b>{r.draft ? "—" : fmtMoney(r.outstanding)}</b></td>
                <td data-label="Payment"><PayPill value={r.paymentStatus} /></td>
                <td data-label="" style={{ whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                  {r.status !== "CANCELLED" && !r.draft && <>
                    <button className="btn btn--ghost btn--sm" onClick={() => openPdf(r._id).catch(() => {})} aria-label={`Print ${r.number} — three copies`} title="Original, duplicate and triplicate"><FileText size={13} /> Print</button>
                    <button className="btn btn--ghost btn--sm" onClick={() => openPdf(r._id, { download: true }).catch(() => {})} aria-label={`Download ${r.number}`}><Download size={13} /></button>
                    {r.status === "POSTED" && mayMail && <DocumentMailButton path={`/sales/invoices/${r._id}/mail`} label="Mail" icon={<Mail size={13} />} className="btn btn--ghost btn--sm" title={`Email ${r.number} to the customer`} />}
                  </>}
                  {r.draft && mayComplete && <button className="btn btn--sm" onClick={() => setDraftId(r._id)}>Complete</button>}
                  {!r.draft && r.status === "POSTED" && r.origin === "DISPATCH_PLAN" && mayComplete && <button className="btn btn--ghost btn--sm" onClick={() => setDraftId(r._id)} title="Vehicle, LR, e-way bill — until the vehicle leaves">Transport</button>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {data && data.total > data.limit && (
          <div className="queue-bar" style={{ justifyContent: "space-between" }}>
            <span className="muted">{data.total} invoices · page {page} of {pages}</span>
            <span><button className="btn btn--ghost btn--sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
              <button className="btn btn--ghost btn--sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button></span>
          </div>
        )}
      </Panel>
      {openId && <InvoiceDrawer id={openId} onClose={() => setOpenId(null)} />}
    </>
  );
}

function InvoiceDrawer({ id, onClose }) {
  const { data: v, loading, error } = useResource(`/sales/invoices/${id}`, null, { live: ["SalesInvoice", "CustomerReceipt"] });
  const { can } = useAuth();
  const mayMail = can("accounts.post") || can("accounts.update") || can("sales.update");
  const p = v?.payment;
  return (
    <Drawer open onClose={onClose} title={v?.number || "Invoice"} subtitle={v ? `${v.billTo?.name || ""} · ${fmtDate(v.date)}` : ""} width={620}
      footer={v && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}><button className="btn" onClick={() => openPdf(id).catch(() => {})}><FileText size={14} /> Print — 3 copies</button>
        <button className="btn btn--ghost" onClick={() => openPdf(id, { copies: 1 }).catch(() => {})}>Original only</button>
        {v.status === "POSTED" && mayMail && <DocumentMailButton path={`/sales/invoices/${id}/mail`} label="Email customer" icon={<Mail size={14} />} className="btn btn--primary" />}
        {v.salesOrder?._id && p?.balance > 0.004 && <Link className="btn btn--ghost" to={`/sales/receipts/new?salesOrder=${v.salesOrder._id}`}><Receipt size={14} /> Record receipt</Link>}</div>}>
      {loading && !v && <TableSkeleton rows={4} cols={2} />}
      {error && !v && <div className="dsk-error" role="alert"><CircleAlert size={15} aria-hidden="true" /> {error.message}</div>}
      {v && (
        <>
          <div className="wcv-cards" style={{ marginBottom: 10 }}>
            <div className="wcv-card"><div className="wcv-card__label">Invoice value</div><b>{fmtMoney(p?.total)}</b></div>
            {p?.advanceAdjusted > 0 && <div className="wcv-card"><div className="wcv-card__label">Less advance</div><b>− {fmtMoney(p.advanceAdjusted)}</b></div>}
            {p?.advanceAdjusted > 0 && <div className="wcv-card"><div className="wcv-card__label">Net payable</div><b>{fmtMoney(p.netPayable)}</b></div>}
            <div className="wcv-card"><div className="wcv-card__label">Received</div><b>{fmtMoney(p?.received)}</b></div>
            <div className="wcv-card is-total"><div className="wcv-card__label">Balance</div><b>{fmtMoney(p?.balance)}</b><PayPill value={p?.status} /></div>
          </div>
          <dl className="kv">
            <dt>Sales order</dt><dd className="mono-xs">{v.salesOrderNumber || "—"}</dd>
            <dt>Shipment</dt><dd>{v.shipment ? <Link className="mono-xs" to={`/dispatch/desk/shipments/${v.shipment._id}`}>{v.shipment.number}</Link> : "—"}</dd>
            <dt>Bill To</dt><dd style={{ whiteSpace: "pre-line" }}>{(v.billTo?.addressLines || []).join("\n") || "—"}</dd>
            <dt>Ship To</dt><dd style={{ whiteSpace: "pre-line" }}>{((v.shipTo || v.billTo)?.addressLines || []).join("\n") || "—"}</dd>
            <dt>Buyer GSTIN</dt><dd className="mono-xs">{v.billTo?.gstin || "unregistered (B2C)"}</dd>
            <dt>Place of supply</dt><dd>{v.placeOfSupply?.code ? `${v.placeOfSupply.code} — ${v.placeOfSupply.name}` : "—"} · {v.supplyType === "INTRA" ? "CGST + SGST" : "IGST"}</dd>
            <dt>LR no.</dt><dd>{v.lrNumber || "—"}</dd>
            <dt>LR date & time</dt><dd>{v.lrDate ? fmtDateTime(v.lrDate) : "—"}</dd>
            <dt>Transporter / vehicle</dt><dd>{[v.transporter, v.vehicleNumber].filter(Boolean).join(" · ") || "—"}</dd>
            <dt>E-way bill</dt><dd>{v.ewayBillNumber || "—"}</dd>
            <dt>Due</dt><dd>{fmtDate(p?.dueDate)}</dd>
          </dl>
          <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Receipts against this invoice</h3>
          {!p?.receipts?.length ? <p className="muted">Nothing received yet.</p> : (
            <div className="table-wrap"><table className="grid-table dsk-table">
              <thead><tr><th>Receipt</th><th>Mode / ref.</th><th className="num">Amount</th><th>Status</th></tr></thead>
              <tbody>{p.receipts.map((r) => (
                <tr key={r._id}>
                  <td data-label="Receipt"><Link className="mono-xs" to={`/sales/receipts/${r._id}`}>{r.number}</Link><div className="muted cr-small">{fmtDate(r.date)}{r.advance ? ` · advance adjusted${r.quotationNumber ? ` (${r.quotationNumber})` : ""}` : ""}</div></td>
                  <td data-label="Mode / ref.">{r.mode}{r.referenceNo ? ` · ${r.referenceNo}` : ""}</td>
                  <td data-label="Amount" className="num">{fmtMoney(r.amount)}</td>
                  <td data-label="Status"><StatusPill value={r.applied ? "POSTED" : r.status} /></td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </>
      )}
    </Drawer>
  );
}

function NewInvoice({ onClose, onRaised }) {
  const reduce = useReducedMotion();
  const { data: orders, loading: ordersLoading } = useResource("/sales/invoices/orders");
  const [soId, setSoId] = useState("");
  const [shipmentId, setShipmentId] = useState("");
  const [draft, setDraft] = useState(null);
  const [form, setForm] = useState(null);
  const [terms, setTerms] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => { get("/settings/terms", { module: "SALES_INVOICE" }, { silent: true }).then(({ data }) => setTerms(data || [])).catch(() => setTerms([])); }, []);
  useEffect(() => {
    if (!soId) { setDraft(null); setForm(null); return; }
    setError(null);
    api.get(`/sales/invoices/orders/${soId}/draft`, { params: shipmentId ? { shipment: shipmentId } : {} })
      .then((r) => {
        const d = unwrap(r);
        setDraft(d);
        if (!shipmentId && d.shipment?._id) setShipmentId(d.shipment._id);
        setForm((f) => ({
          customerPoNumber: f?.customerPoNumber ?? d.salesOrder.customerPoNumber ?? "",
          customerPoDate: f?.customerPoDate ?? isoDate(d.salesOrder.customerPoDate),
          placeOfSupplyCode: f?.placeOfSupplyCode || d.placeOfSupplyCode || "",
          termsTemplate: f?.termsTemplate || "", remarks: f?.remarks || "",
          shipToAddress: f?.shipToAddress || "", shipToStateCode: f?.shipToStateCode || "", shipToPincode: f?.shipToPincode || "",
        }));
      })
      .catch((err) => setError(err.message));
  }, [soId, shipmentId]);

  const lines = (draft?.lines || []).filter((l) => l.invoiceNow > 0);
  const intra = !form?.placeOfSupplyCode || !draft?.companyStateCode || form.placeOfSupplyCode === draft.companyStateCode;
  const calc = useMemo(() => (draft ? preview(lines.map((l) => ({ ...l, qty: l.invoiceNow })), intra) : null), [draft, lines, intra]);
  const hsnBlocked = lines.filter((l) => l.hsnError);
  const t = draft?.transport;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const raise = async () => {
    setBusy(true); setError(null);
    try {
      const { data } = await post(`/sales/invoices/orders/${soId}`, {
        shipment: shipmentId, customerPoNumber: form.customerPoNumber.trim(), customerPoDate: form.customerPoDate,
        shipToAddress: form.shipToAddress, shipToStateCode: form.shipToStateCode, shipToPincode: form.shipToPincode,
        placeOfSupplyCode: form.placeOfSupplyCode, termsTemplate: form.termsTemplate || undefined, remarks: form.remarks || undefined,
      }, { silent: true });
      onRaised(data);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  return (
    <motion.div initial={reduce ? false : { opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
      <Panel title="New tax invoice" actions={<button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button>}>
        <div className="dsk-form-grid">
          <Field label="Sales order" hint={ordersLoading ? "Loading…" : `${(orders || []).length} order(s) ready to invoice. An order appears here once Dispatch posts its challan — a work order "sent to accounts" but not yet dispatched is not here yet; the tax invoice is raised against the dispatch.`}>
            <select className="input" value={soId} onChange={(e) => { setSoId(e.target.value); setShipmentId(""); setForm(null); }}>
              <option value="">Choose…</option>
              {(orders || []).map((o) => <option key={o._id} value={o._id}>{o.number} — {o.customer || "—"} · {o.shipments} shipment{o.shipments === 1 ? "" : "s"}</option>)}
            </select>
          </Field>
          {draft && (
            <Field label="Shipment (dispatched)">
              <select className="input" value={shipmentId} onChange={(e) => { setShipmentId(e.target.value); set({ shipToAddress: "", shipToStateCode: "", shipToPincode: "" }); }}>
                <option value="">Choose…</option>
                {draft.shipments.map((s) => <option key={s._id} value={s._id}>{s.number} · {fmtDate(s.dispatchedAt)} · {s.quantity} unit{s.quantity === 1 ? "" : "s"}{s.lrNumber ? ` · LR ${s.lrNumber}` : ""}</option>)}
              </select>
            </Field>
          )}
          {draft && (
            <Field label="Customer"><TextInput readOnly value={`${draft.customer?.name || "—"} · ${draft.customer?.gstin || "unregistered (B2C)"}`} /></Field>
          )}
        </div>
        {draft?.customer?.gstinError && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {draft.customer.gstinError} Fix it on the customer master first.</div>}

        {draft && form && shipmentId && (
          <>
            <div className="table-wrap"><table className="grid-table dsk-table">
              <thead><tr><th>Item</th><th>HSN</th><th className="num">Rate</th><th className="num">Disc %</th><th className="num">GST %</th><th className="num">Ordered</th><th className="num">Invoiced before</th><th className="num">This invoice</th></tr></thead>
              <tbody>{lines.map((l) => (
                <tr key={l.soLine}>
                  <td data-label="Item"><ItemCell name={l.description} sku={l.item?.sku} /></td>
                  <td data-label="HSN">{l.hsnError ? <span className="dsk-warn" title={l.hsnError}>{l.hsn || "missing"} ✘</span> : l.hsn}</td>
                  <td data-label="Rate" className="num">{fmtMoney(l.rate)}</td>
                  <td data-label="Disc %" className="num">{l.discountPct || "—"}</td>
                  <td data-label="GST %" className="num">{l.taxRate}</td>
                  <td data-label="Ordered" className="num">{l.ordered} {l.uom}</td>
                  <td data-label="Invoiced before" className="num">{l.invoiced}</td>
                  <td data-label="This invoice" className="num"><b>{l.invoiceNow}</b></td>
                </tr>
              ))}</tbody>
            </table></div>
            <p className="muted cr-small">Quantities are the shipment's. Rates, discounts, GST and HSN come from the sales order — change them by amending the order.</p>
            {hsnBlocked.length > 0 && <div className="dsk-error" role="alert">{hsnBlocked.map((l) => <div key={l.soLine}>{l.hsnError}</div>)}</div>}

            <h3 style={{ fontSize: 14, margin: "12px 0 4px" }}><Truck size={14} aria-hidden="true" /> Transport — recorded by Dispatch</h3>
            <dl className="kv">
              <dt>LR no.</dt><dd>{t?.lrNumber || "—"}</dd>
              <dt>LR date & time</dt><dd>{t?.lrDate ? fmtDateTime(t.lrDate) : "—"}</dd>
              <dt>Transporter / vehicle</dt><dd>{[t?.transporter, t?.vehicleNumber].filter(Boolean).join(" · ") || "—"}</dd>
              <dt>E-way bill</dt><dd>{t?.ewayBillNumber || "—"}</dd>
            </dl>
            {!t?.lrNumber && t?.mode === "TRANSPORTER" && <p className="dsk-warn cr-small">Dispatch has not recorded an LR for this shipment.</p>}

            <div className="dsk-form-grid">
              <Field label="Customer PO no. *"><TextInput value={form.customerPoNumber} onChange={(e) => set({ customerPoNumber: e.target.value })} /></Field>
              <Field label="PO date *"><TextInput type="date" max={isoDate(new Date())} value={form.customerPoDate} onChange={(e) => set({ customerPoDate: e.target.value })} /></Field>
              <Field label="Place of supply *" hint={draft.companyStateCode ? (intra ? "Same state — CGST + SGST" : "Other state — IGST") : undefined}>
                <select className="input" value={form.placeOfSupplyCode} onChange={(e) => set({ placeOfSupplyCode: e.target.value })}>
                  <option value="">Choose state…</option>
                  {Object.entries(draft.states || {}).map(([c, n]) => <option key={c} value={c}>{c} — {n}</option>)}
                </select>
              </Field>
              <Field label="Terms and conditions">
                <select className="input" value={form.termsTemplate} onChange={(e) => set({ termsTemplate: e.target.value })}>
                  <option value="">Module default</option>
                  {terms.map((x) => <option key={x._id} value={x._id}>{x.title}{x.isDefault ? " (default)" : ""}</option>)}
                </select>
              </Field>
            </div>
            <InvoiceShipToFields values={form} states={draft.states} defaultAddress={draft.defaultShipTo} onChange={set} />
            <Field label="Remarks"><TextArea rows={2} value={form.remarks} onChange={(e) => set({ remarks: e.target.value })} /></Field>

            {calc && (
              <dl className="kv" style={{ maxWidth: 360, marginLeft: "auto" }}>
                <dt>Taxable value</dt><dd className="cell-num">{fmtMoney(calc.taxable)}</dd>
                {intra ? <><dt>CGST</dt><dd className="cell-num">{fmtMoney(calc.cgst)}</dd><dt>SGST</dt><dd className="cell-num">{fmtMoney(calc.sgst)}</dd></> : <><dt>IGST</dt><dd className="cell-num">{fmtMoney(calc.igst)}</dd></>}
                {calc.roundOff !== 0 && <><dt>Round off</dt><dd className="cell-num">{fmtMoney(calc.roundOff)}</dd></>}
                <dt><b>Grand total</b></dt><dd className="cell-num"><b>{fmtMoney(calc.grand)}</b></dd>
              </dl>
            )}
            <div className="dsk-actions" style={{ justifyContent: "flex-end", marginTop: 10 }}>
              <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
              <button className="btn btn--primary" disabled={busy || !lines.length || hsnBlocked.length > 0 || Boolean(draft.customer?.gstinError) || !form.placeOfSupplyCode} onClick={raise}>
                {busy ? "Raising…" : "Raise and post invoice"}
              </button>
            </div>
          </>
        )}
        {error && <div className="dsk-error" role="alert"><CircleAlert size={15} aria-hidden="true" /> {error}</div>}
      </Panel>
    </motion.div>
  );
}

/**
 * Accounts' queue: invoices generated with a shipment, to complete and post; posted ones whose
 * vehicle / LR is still to come (needed before Dispatch can clear the shipment); and shipments
 * planned before invoices came with the plan ("Prepare invoice").
 */
function ToComplete({ onOpen }) {
  const { data, reload } = useResource("/sales/invoices/to-complete", undefined, { live: ["SalesInvoice", "Shipment"] });
  const [busy, setBusy] = useState(null);
  const drafts = data?.drafts || [];
  const pending = data?.transportPending || [];
  const older = data?.withoutInvoice || [];
  if (!drafts.length && !pending.length && !older.length) return null;
  const prepare = async (shipmentId) => {
    setBusy(shipmentId);
    try { const { data: v } = await post(`/sales/invoices/shipments/${shipmentId}/draft`, {}, { notify: "Invoice prepared" }); reload(); onOpen(v.invoice._id); }
    catch { /* toast shown */ } finally { setBusy(null); }
  };
  const lineText = (ls) => ls.map((l) => `${l.item} × ${l.quantity}`).join(", ");
  /* How long each has waited on Accounts (round 109): the oldest first, as the list is ordered. */
  const waited = (since) => {
    if (!since) return null;
    const h = (Date.now() - new Date(since).getTime()) / 3_600_000;
    return <span className={`shi-wait-age${h >= 24 ? " is-late" : ""}`}>waiting {fmtWait(h)}</span>;
  };
  return (
    <div className="shi-queue"><Panel padded={false}>
      <div className="queue-bar"><h2><Truck size={15} aria-hidden="true" /> Shipment invoices — {drafts.length} to raise{pending.length ? `, ${pending.length} with transport to add` : ""}{older.length ? `, ${older.length} planned earlier` : ""}</h2></div>
      {drafts.map((d) => (
        <div key={d._id} className="shi-queue__row">
          <div><b className="mono-xs">{d.shipment.number}</b> <StatusPill value={d.shipment.status} /><div className="muted cr-small">{d.salesOrder?.number} · {d.customer}</div></div>
          <div className="cr-small">{lineText(d.lines)}</div>
          <div className="cr-small">
            <span className="shi-pill">Invoice to raise</span>{" "}{waited(d.since)}
            {d.postingError && <span className="dsk-warn"> {d.postingError}</span>}
          </div>
          <button className="btn btn--primary btn--sm" onClick={() => onOpen(d._id)}>Complete &amp; post</button>
        </div>
      ))}
      {pending.map((d) => (
        <div key={d._id} className="shi-queue__row">
          <div><b className="mono-xs">{d.number}</b> <span className="muted cr-small">· {d.shipment.number}</span><div className="muted cr-small">{d.salesOrder?.number} · {d.customer}</div></div>
          <div className="cr-small">{lineText(d.lines)}</div>
          <div className="cr-small"><span className="shi-pill shi-pill--wait">Posted — to add: {d.transportMissing.join(", ")}</span> {waited(d.since)}</div>
          <button className="btn btn--sm" onClick={() => onOpen(d._id)}>Add transport</button>
        </div>
      ))}
      {older.map((o) => (
        <div key={o.shipment._id} className="shi-queue__row">
          <div><b className="mono-xs">{o.shipment.number}</b> <StatusPill value={o.shipment.status} /><div className="muted cr-small">{o.salesOrder?.number} · {o.customer}</div></div>
          <div className="cr-small">{lineText(o.lines)}</div>
          <div className="cr-small muted">Planned before invoices came with the shipment</div>
          <button className="btn btn--sm" disabled={busy === o.shipment._id} onClick={() => prepare(o.shipment._id)}>{busy === o.shipment._id ? "Preparing…" : "Prepare invoice"}</button>
        </div>
      ))}
    </Panel></div>
  );
}
