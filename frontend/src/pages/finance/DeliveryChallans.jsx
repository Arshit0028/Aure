import { api as __api } from "../../api/client.js";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { FileText, Plus, Printer, RefreshCw, Send, XCircle } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, Modal, Field, Select, TextInput, TextArea, EmptyState, StatusPill, fmtDate, fmtNum, fmtMoney } from "../../components/primitives.jsx";

/**
 * Finance › Delivery challans (backend services/deliveryChallans.js).
 *
 * Raised for a gate pass (RGP / NRGP — the challan job work and repairs travel with), a tax
 * invoice, a sales order, or by hand. A dispatch already carries its own challan when it posts, so
 * picking a dispatch — or an invoice raised from one — offers that challan to print instead of
 * making a second. One live challan per gate pass and per invoice; a sales order's lines cannot go
 * beyond what is ordered less dispatched less other challans. No challan moves stock: the gate pass
 * or the dispatch did, and the challan says which.
 */

const SOURCES = [
  { key: "GATE_PASS", label: "Gate pass (RGP / NRGP)", hint: "Material sent out on a gate pass — job work, repair, sample." },
  { key: "SALES_INVOICE", label: "Tax invoice", hint: "A challan to go with a posted invoice." },
  { key: "SALES_ORDER", label: "Sales order", hint: "Goods for an order sent outside the dispatch desk." },
  { key: "SHIPMENT", label: "Dispatch", hint: "A dispatch already has its challan — print it from here." },
  { key: "MANUAL", label: "Manual", hint: "Party and goods typed in." },
];
const PURPOSES = [
  ["SUPPLY", "Supply of goods"], ["JOB_WORK", "Sent for job work"], ["REPAIR", "Sent for repair"], ["SUPPLY_ON_APPROVAL", "Supply on approval"],
  ["STOCK_TRANSFER", "Stock transfer"], ["SAMPLE", "Sample"], ["EXHIBITION", "Exhibition"], ["RETURN_TO_PARTY", "Return to party"], ["OTHER", "Other"],
];
const PURPOSE_LABEL = Object.fromEntries(PURPOSES);
const VIEWS = [{ key: "ALL", label: "All" }, { key: "DRAFT", label: "Draft" }, { key: "POSTED", label: "Issued" }, { key: "CANCELLED", label: "Cancelled" }];
const newKey = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const once = () => ({ silent: true, headers: { "Idempotency-Key": newKey() } });
const statusLabel = (s) => (s === "POSTED" ? "ISSUED" : s);
const emptyManualLine = () => ({ key: newKey(), item: "", description: "", hsn: "", uom: "NOS", quantity: "", rate: "" });

async function openPdf(path, toast) {
  try {
    const res = await __api.get(path, { responseType: "blob" });
    window.open(URL.createObjectURL(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" })), "_blank", "noopener");
  } catch (err) { toast.error(err?.message || "Could not open the PDF"); }
}

export default function DeliveryChallans() {
  const toast = useToast();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState("ALL");
  const [source, setSource] = useState("");
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const openId = params.get("id");
  const { data, loading, reload } = useResource("/delivery-challans", { status: view, source: source || undefined, q: q || undefined });
  const rows = Array.isArray(data) ? data : [];
  const mayWrite = can("accounts.create", "accounts.update");

  return (
    <>
      <PageHeader
        eyebrow="Finance"
        title="Delivery challans"
        subtitle="Challans for goods leaving on a gate pass, with an invoice or an order, or by hand. Stock moves on the gate pass or dispatch — never twice."
        actions={<>
          <button className="btn btn-ghost" onClick={reload} disabled={loading}><RefreshCw size={14} /> Refresh</button>
          {mayWrite && <button className="btn btn-signal" onClick={() => setCreating(true)}><Plus size={14} /> New challan</button>}
        </>}
      />
      <div className="row" style={{ gap: 10, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
        <div className="tabs">{VIEWS.map((v) => <button key={v.key} className={`tab${view === v.key ? " active" : ""}`} onClick={() => setView(v.key)}>{v.label}</button>)}</div>
        <select className="input" style={{ maxWidth: 200 }} value={source} onChange={(e) => setSource(e.target.value)} aria-label="Source">
          <option value="">Any source</option>{SOURCES.filter((s) => s.key !== "SHIPMENT").map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        <input className="input" style={{ maxWidth: 260 }} placeholder="Challan, party or document no." value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search challans" />
      </div>
      {loading && !data ? <Skeleton height={240} /> : (
        <Panel title={`${rows.length} challan(s)`} padded={false}>
          {!rows.length ? <div style={{ padding: 24 }}><EmptyState title="No delivery challans here" body={mayWrite ? "Use New challan — from a gate pass, an invoice, an order, or by hand." : "Try another view."} /></div> : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead><tr><th>Challan</th><th>Consignee</th><th>For</th><th>Purpose</th><th className="right">Qty</th><th className="right">Value</th><th>Status</th></tr></thead>
                <tbody>
                  {rows.map((d) => (
                    <tr key={d._id} className="is-clickable" onClick={() => setParams({ id: d._id })}>
                      <td><div className="cell-key mono">{d.number}</div><div className="muted" style={{ fontSize: 12 }}>{fmtDate(d.date)}</div></td>
                      <td>{d.party?.name || "—"}{d.party?.gstin && <div className="muted mono" style={{ fontSize: 11 }}>{d.party.gstin}</div>}</td>
                      <td className="muted" style={{ fontSize: 12 }}>{d.gatePassNumber || d.salesInvoiceNumber || d.salesOrderNumber || "Manual"}</td>
                      <td className="muted">{PURPOSE_LABEL[d.purpose] || d.purpose}{d.returnable ? " · returnable" : ""}</td>
                      <td className="right cell-num">{fmtNum(d.totalQty)}</td>
                      <td className="right cell-num">{fmtMoney(d.totalValue)}</td>
                      <td><StatusPill value={statusLabel(d.status)} tone={d.status === "POSTED" ? "ok" : undefined} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}
      {creating && <NewChallan onClose={() => setCreating(false)} onCreated={(doc) => { setCreating(false); reload(); setParams({ id: doc._id }); }} />}
      {openId && <ChallanDetail id={openId} onClose={() => setParams({})} onChanged={reload} />}
    </>
  );
}

/** Choose the source, pick the document (or see the challan it already has), then fill in the draft. */
function NewChallan({ onClose, onCreated }) {
  const toast = useToast();
  const [step, setStep] = useState("source");
  const [source, setSource] = useState(null);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const requestKey = useMemo(newKey, []);
  const { data: candidates, loading } = useResource(source && source !== "MANUAL" ? "/delivery-challans/sources" : null, { type: source, q: search || undefined }, { skip: !source || source === "MANUAL" });
  const { data: customers } = useResource("/masters/customers", { limit: 200 }, { skip: source !== "MANUAL" });
  const { data: suppliers } = useResource("/masters/suppliers", { limit: 200 }, { skip: source !== "MANUAL" });
  const { data: items } = useResource("/masters/items", { limit: 300 }, { skip: source !== "MANUAL" });

  const choose = (key) => {
    setSource(key); setError(null);
    if (key === "MANUAL") { setForm({ source: "MANUAL", purpose: "SUPPLY", party: {}, customer: "", supplier: "", lines: [emptyManualLine()], returnable: false }); setStep("form"); }
    else setStep("pick");
  };
  const use = async (row) => {
    setBusy(true); setError(null);
    try {
      const { data: p } = await get("/delivery-challans/prepare", { source, id: row.id }, { silent: true });
      setForm({ ...p, lines: p.lines.map((l) => ({ ...l, key: newKey() })) });
      setStep("form");
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  };
  const setLine = (key, patch) => setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) }));
  const total = (form?.lines || []).reduce((s, l) => s + Number(l.quantity || 0) * Number(l.rate || 0), 0);

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const body = {
        source: form.source, requestKey, purpose: form.purpose,
        salesOrder: form.salesOrder, salesInvoice: form.salesInvoice, gatePass: form.gatePass,
        customer: form.source === "MANUAL" ? form.customer || undefined : undefined, supplier: form.source === "MANUAL" ? form.supplier || undefined : undefined,
        party: form.source === "MANUAL" ? form.party : undefined,
        returnable: form.source === "MANUAL" ? form.returnable : undefined, expectedReturnDate: form.source === "MANUAL" && form.returnable ? form.expectedReturnDate : undefined,
        lines: form.lines.filter((l) => Number(l.quantity) > 0).map((l) => (form.source === "MANUAL"
          ? { item: l.item || undefined, description: l.description, hsn: l.hsn, uom: l.uom, quantity: Number(l.quantity), rate: l.rate === "" ? 0 : Number(l.rate) }
          : { item: l.item, salesOrderLine: l.salesOrderLine, gatePassLine: l.gatePassLine, quantity: Number(l.quantity) })),
        vehicleNumber: form.vehicleNumber, transporter: form.transporter, lrNumber: form.lrNumber, lrDate: form.lrDate || undefined, ewayBillNumber: form.ewayBillNumber, remarks: form.remarks,
      };
      const { data: doc } = await post("/delivery-challans", body, { silent: true });
      toast.success(`${doc.number} saved as a draft — check it, then issue it`);
      onCreated(doc);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="New delivery challan" width={880}
      footer={<>
        <button className="btn" onClick={step === "source" ? onClose : () => { setStep(step === "form" && source !== "MANUAL" ? "pick" : "source"); setError(null); }}>{step === "source" ? "Cancel" : "Back"}</button>
        {step === "form" && <button className="btn btn-signal" disabled={busy || !form?.lines?.some((l) => Number(l.quantity) > 0)} onClick={save}>{busy ? "Saving…" : "Save draft"}</button>}
      </>}>
      {error && <div className="banner tone-risk" role="alert" style={{ marginBottom: 10 }}>{error}</div>}

      {step === "source" && (
        <div className="stack" style={{ gap: 8 }}>
          {SOURCES.map((s) => (
            <button key={s.key} className="btn btn-ghost" style={{ justifyContent: "flex-start", textAlign: "left", height: "auto", padding: "10px 12px" }} onClick={() => choose(s.key)}>
              <div><strong>{s.label}</strong><div className="muted" style={{ fontSize: 12 }}>{s.hint}</div></div>
            </button>
          ))}
        </div>
      )}

      {step === "pick" && (
        <>
          <input className="input" placeholder="Search by number or party" value={search} onChange={(e) => setSearch(e.target.value)} style={{ marginBottom: 10 }} aria-label="Search documents" />
          {source === "SALES_ORDER" && <div className="banner tone-warn" style={{ marginBottom: 10 }}>Goods for an order normally leave through Dispatch, which issues its own challan and moves the stock. Use this only for goods sent outside the dispatch desk — the challan does not move stock.</div>}
          {loading && !candidates ? <Skeleton height={120} /> : (candidates || []).length === 0 ? <div className="muted">Nothing found.</div> : (
            <table className="grid-table"><tbody>
              {candidates.map((c) => (
                <tr key={c.id}>
                  <td><div className="mono">{c.number}</div><div className="muted" style={{ fontSize: 12 }}>{c.label}{c.status ? ` · ${String(c.status).toLowerCase()}` : ""}</div></td>
                  <td className="right">
                    {c.challan ? (
                      <span className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                        <span className="muted" style={{ fontSize: 12 }}>has {c.challan}</span>
                        {c.printPath && <button className="btn btn-sm btn-ghost" onClick={() => openPdf(c.printPath, toast)}><Printer size={12} /> Print it</button>}
                        {!c.printPath && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => use(c)}>Why not?</button>}
                      </span>
                    ) : source === "SHIPMENT" ? <span className="muted" style={{ fontSize: 12 }}>no challan yet — issued when dispatched</span>
                      : <button className="btn btn-sm btn-signal" disabled={busy} onClick={() => use(c)}>Use</button>}
                  </td>
                </tr>
              ))}
            </tbody></table>
          )}
        </>
      )}

      {step === "form" && form && (
        <div className="stack" style={{ gap: 10 }}>
          {form.source !== "MANUAL" && (
            <div className="banner tone-info">
              {form.gatePassNumber ? `For gate pass ${form.gatePassNumber}` : form.salesInvoiceNumber ? `For tax invoice ${form.salesInvoiceNumber}` : `For sales order ${form.salesOrderNumber}`} · consignee {form.party?.name}{form.party?.gstin ? ` (${form.party.gstin})` : ""}
              {form.returnable ? ` · returnable, due back ${fmtDate(form.expectedReturnDate)}` : ""}
            </div>
          )}
          {form.source === "MANUAL" && (
            <>
              <div className="field-row">
                <Field label="Customer"><Select value={form.customer} onChange={(e) => setForm({ ...form, customer: e.target.value, supplier: "" })} options={(customers || []).map((c) => ({ value: c._id, label: c.name }))} /></Field>
                <Field label="…or supplier"><Select value={form.supplier} onChange={(e) => setForm({ ...form, supplier: e.target.value, customer: "" })} options={(suppliers || []).map((s) => ({ value: s._id, label: s.name }))} /></Field>
              </div>
              <div className="field-row">
                <Field label="Consignee name" hint="From the master when one is chosen; type it otherwise."><TextInput value={form.party.name || ""} onChange={(e) => setForm({ ...form, party: { ...form.party, name: e.target.value } })} /></Field>
                <Field label="GSTIN"><TextInput value={form.party.gstin || ""} onChange={(e) => setForm({ ...form, party: { ...form.party, gstin: e.target.value.toUpperCase() } })} /></Field>
              </div>
              <Field label="Address"><TextInput value={form.party.address || ""} onChange={(e) => setForm({ ...form, party: { ...form.party, address: e.target.value } })} /></Field>
            </>
          )}
          <div className="field-row">
            <Field label="Purpose"><Select value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} options={PURPOSES.map(([value, label]) => ({ value, label }))} /></Field>
            {form.source === "MANUAL" && <Field label="Returnable"><label className="row" style={{ gap: 6, height: 34 }}><input type="checkbox" checked={form.returnable} onChange={(e) => setForm({ ...form, returnable: e.target.checked })} /> Goods to come back</label></Field>}
            {form.source === "MANUAL" && form.returnable && <Field label="Due back"><TextInput type="date" value={form.expectedReturnDate || ""} onChange={(e) => setForm({ ...form, expectedReturnDate: e.target.value })} /></Field>}
          </div>

          <div className="eyebrow">Goods</div>
          <div className="table-wrap">
            <table className="grid-table">
              <thead><tr><th>Description</th><th>HSN</th><th className="right">Qty</th><th>UOM</th><th className="right">Rate</th><th className="right">Value</th>{form.source === "MANUAL" && <th />}</tr></thead>
              <tbody>
                {form.lines.map((l) => (
                  <tr key={l.key}>
                    <td style={{ minWidth: 200 }}>
                      {form.source === "MANUAL" ? (
                        <>
                          <Select value={l.item} onChange={(e) => { const it = (items || []).find((i) => i._id === e.target.value); setLine(l.key, { item: e.target.value, description: it?.name || l.description, hsn: it?.hsnSac || it?.hsnCode || l.hsn }); }} options={(items || []).map((i) => ({ value: i._id, label: `${i.sku} — ${i.name}` }))} />
                          <input className="input" style={{ marginTop: 4, height: 28 }} placeholder="or describe the goods" value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} />
                        </>
                      ) : <><strong>{l.sku}</strong> {l.description}{l.max != null && <div className="muted" style={{ fontSize: 11 }}>up to {fmtNum(l.max)}{l.dispatched ? ` · ${fmtNum(l.dispatched)} dispatched` : ""}{l.challaned ? ` · ${fmtNum(l.challaned)} on other challans` : ""}</div>}</>}
                    </td>
                    <td>{form.source === "MANUAL" ? <input className="input" style={{ width: 80, height: 28 }} value={l.hsn} onChange={(e) => setLine(l.key, { hsn: e.target.value })} /> : l.hsn}</td>
                    <td className="right"><input className="input num-input" style={{ width: 80, height: 28 }} type="number" min="0" step="any" max={l.max} value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} /></td>
                    <td>{form.source === "MANUAL" ? <input className="input" style={{ width: 60, height: 28 }} value={l.uom} onChange={(e) => setLine(l.key, { uom: e.target.value })} /> : l.uom}</td>
                    <td className="right">{form.source === "MANUAL" ? <input className="input num-input" style={{ width: 90, height: 28 }} type="number" min="0" step="any" value={l.rate} onChange={(e) => setLine(l.key, { rate: e.target.value })} /> : fmtMoney(l.rate)}</td>
                    <td className="right cell-num">{fmtMoney(Number(l.quantity || 0) * Number(l.rate || 0))}</td>
                    {form.source === "MANUAL" && <td>{form.lines.length > 1 && <button className="btn btn-sm btn-ghost" onClick={() => setForm({ ...form, lines: form.lines.filter((x) => x.key !== l.key) })}>×</button>}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {form.source === "MANUAL" && <button className="btn btn-sm btn-ghost" onClick={() => setForm({ ...form, lines: [...form.lines, emptyManualLine()] })}><Plus size={12} /> Add line</button>}
          <div className="right" style={{ textAlign: "right" }}><strong>Total {fmtMoney(total)}</strong></div>

          <div className="field-row">
            <Field label="Vehicle"><TextInput value={form.vehicleNumber || ""} onChange={(e) => setForm({ ...form, vehicleNumber: e.target.value })} /></Field>
            <Field label="Transporter"><TextInput value={form.transporter || ""} onChange={(e) => setForm({ ...form, transporter: e.target.value })} /></Field>
            <Field label="E-way bill"><TextInput value={form.ewayBillNumber || ""} onChange={(e) => setForm({ ...form, ewayBillNumber: e.target.value })} /></Field>
          </div>
          <div className="field-row">
            <Field label="LR no."><TextInput value={form.lrNumber || ""} onChange={(e) => setForm({ ...form, lrNumber: e.target.value })} /></Field>
            <Field label="LR date"><TextInput type="date" value={form.lrDate || ""} onChange={(e) => setForm({ ...form, lrDate: e.target.value })} /></Field>
          </div>
          <Field label="Remarks"><TextArea rows={2} value={form.remarks || ""} onChange={(e) => setForm({ ...form, remarks: e.target.value })} /></Field>
        </div>
      )}
    </Modal>
  );
}

function ChallanDetail({ id, onClose, onChanged }) {
  const toast = useToast();
  const { can } = useAuth();
  const { data: d, reload } = useResource(`/delivery-challans/${id}`);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  useEffect(() => { setCancelling(false); setReason(""); }, [id]);
  const act = async (fn, ok) => {
    setBusy(true);
    try { await fn(); toast.success(ok); reload(); onChanged?.(); }
    catch (err) { toast.error(err.message || "That did not work"); }
    finally { setBusy(false); }
  };
  const mayWrite = can("accounts.create", "accounts.update");
  const mayCancelIssued = can("accounts.cancel", "accounts.approve");

  return (
    <Modal open onClose={onClose} width={880} title={d ? `${d.number} — ${statusLabel(d.status).toLowerCase()}` : "Delivery challan"}
      footer={d ? <>
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn btn-ghost" onClick={() => openPdf(`/print/delivery-challans/${d._id}?copies=1`, toast)}><FileText size={14} /> Original</button>
        <button className="btn btn-ghost" onClick={() => openPdf(`/print/delivery-challans/${d._id}`, toast)}><Printer size={14} /> Print (3 copies)</button>
        {d.status !== "CANCELLED" && (d.status === "DRAFT" ? mayWrite : mayCancelIssued) && <button className="btn btn-ghost" onClick={() => setCancelling(true)}><XCircle size={14} /> Cancel</button>}
        {d.status === "DRAFT" && mayWrite && <button className="btn btn-signal" disabled={busy} onClick={() => act(() => post(`/delivery-challans/${d._id}/issue`, {}, once()), `${d.number} issued`)}><Send size={14} /> Issue</button>}
      </> : null}>
      {!d ? <Skeleton height={200} /> : (
        <div className="stack" style={{ gap: 12 }}>
          <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
            <StatusPill value={statusLabel(d.status)} tone={d.status === "POSTED" ? "ok" : undefined} />
            <span className="muted">{fmtDate(d.date)} · {PURPOSE_LABEL[d.purpose] || d.purpose}{d.returnable ? ` · returnable, due back ${fmtDate(d.expectedReturnDate)}` : ""}</span>
          </div>
          <div className="banner tone-info">{d.stockNote}</div>
          {d.status === "CANCELLED" && <div className="banner tone-risk">Cancelled {fmtDate(d.cancelledAt)}{d.cancelledBy?.name ? ` by ${d.cancelledBy.name}` : ""}: {d.cancelReason}</div>}
          <div className="field-row">
            <div><div className="eyebrow">Consignee</div><strong>{d.party?.name}</strong><div className="muted" style={{ fontSize: 12 }}>{d.party?.address}</div>{d.party?.gstin && <div className="mono" style={{ fontSize: 12 }}>GSTIN {d.party.gstin}</div>}</div>
            <div>
              <div className="eyebrow">Linked documents</div>
              {d.gatePassNumber && <div><Link to="/accounts/overdue-returns">{d.gatePassNumber}</Link> <span className="muted">gate pass</span></div>}
              {d.salesInvoiceNumber && <div><Link to="/accounts/sales-invoices">{d.salesInvoiceNumber}</Link> <span className="muted">tax invoice</span></div>}
              {d.salesOrderNumber && <div>{d.salesOrderNumber} <span className="muted">sales order</span></div>}
              {!d.gatePassNumber && !d.salesInvoiceNumber && !d.salesOrderNumber && <div className="muted">Manual — none</div>}
            </div>
          </div>
          <table className="grid-table">
            <thead><tr><th>Goods</th><th>HSN</th><th className="right">Qty</th><th>UOM</th><th className="right">Rate</th><th className="right">Value</th></tr></thead>
            <tbody>
              {(d.lines || []).map((l, i) => <tr key={i}><td><strong>{l.sku}</strong> {l.description}</td><td>{l.hsn}</td><td className="right cell-num">{fmtNum(l.quantity)}</td><td>{l.uom}</td><td className="right cell-num">{fmtMoney(l.rate)}</td><td className="right cell-num">{fmtMoney(l.value)}</td></tr>)}
            </tbody>
          </table>
          <div style={{ textAlign: "right" }}><strong>Total {fmtMoney(d.totalValue)}</strong></div>
          <div className="muted" style={{ fontSize: 12 }}>
            {[d.vehicleNumber && `Vehicle ${d.vehicleNumber}`, d.transporter && `Transporter ${d.transporter}`, d.lrNumber && `LR ${d.lrNumber}`, d.ewayBillNumber && `E-way bill ${d.ewayBillNumber}`].filter(Boolean).join(" · ") || "No transport details."}
            {" "}Prepared by {d.createdBy?.name || "—"}{d.postedAt ? ` · issued by ${d.postedBy?.name || "—"} on ${fmtDate(d.postedAt)}` : ""}.
          </div>
          {cancelling && (
            <div className="panel" style={{ padding: 12 }}>
              <Field label="Why cancel? (at least 5 characters) — the number is never reused">
                <TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn btn-danger btn-sm" disabled={busy || reason.trim().length < 5} onClick={() => act(async () => { await post(`/delivery-challans/${d._id}/cancel`, { reason }, { silent: true }); setCancelling(false); }, `${d.number} cancelled`)}>Cancel challan</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setCancelling(false)}>Keep it</button>
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
