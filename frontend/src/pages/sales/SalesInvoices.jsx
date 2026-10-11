import { useEffect, useMemo, useState } from "react";
import { Plus, FileText, Download, RefreshCw, Search, X, Send, Truck } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader } from "../../components/primitives.jsx";
import "../../styles/document-centre.css";

/**
 * Sales › Invoices — tax invoices against sales orders.
 *
 * The order is the source of truth: each invoice line bills a sales order
 * line, and its item, rate, discount, GST and HSN come from that line. This
 * screen chooses only HOW MUCH of each line to bill now, capped at what is
 * left after every earlier invoice — including ones raised from work orders in
 * Finance › WO billing.
 *
 * Errors are shown inline; the client interceptor already toasts failures.
 */

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const dateTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const errorText = (err) => err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || "That did not work.";
const unwrap = (r) => r?.data?.data ?? r?.data;

async function openPdf(id, { copies = 1, download = false } = {}) {
  const res = await api.get(`/sales/invoices/${id}/pdf`, { params: { copies, ...(download ? { download: 1 } : {}) }, responseType: "blob" });
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  if (download) {
    const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || "invoice.pdf";
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
  } else {
    window.open(url, "_blank", "noopener");
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function Field({ label, hint, children }) {
  return (
    <label className="dc-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

/* Display only — the server computes the posted figures with the same formula. */
function preview(lines, intra) {
  let taxable = 0;
  let tax = 0;
  for (const l of lines) {
    const t = round2(Number(l.qty || 0) * l.rate * (1 - (l.discountPct || 0) / 100));
    taxable += t;
    tax += round2((t * (l.taxRate || 0)) / 100);
  }
  taxable = round2(taxable);
  tax = round2(tax);
  const exact = round2(taxable + tax);
  const grand = Math.round(exact);
  return { taxable, tax, cgst: intra ? round2(tax / 2) : 0, sgst: intra ? round2(tax - round2(tax / 2)) : 0, igst: intra ? 0 : tax, roundOff: round2(grand - exact), grand };
}

function NewInvoice({ onClose, onRaised }) {
  const { data: orders, loading: ordersLoading } = useResource("/sales/invoices/orders");
  const [soId, setSoId] = useState("");
  const [draft, setDraft] = useState(null);
  const [form, setForm] = useState(null);
  const [terms, setTerms] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.get("/settings/terms", { params: { module: "SALES_INVOICE" } })
      .then((r) => setTerms(unwrap(r) || []))
      .catch(() => setTerms([]));
  }, []);

  useEffect(() => {
    if (!soId) { setDraft(null); setForm(null); return; }
    setError(null);
    api.get(`/sales/invoices/orders/${soId}/draft`)
      .then((r) => {
        const d = unwrap(r);
        setDraft(d);
        setForm({
          lines: Object.fromEntries(d.lines.map((l) => [String(l.soLine), l.remaining])),
          customerPoNumber: d.salesOrder.customerPoNumber || "",
          customerPoDate: isoDate(d.salesOrder.customerPoDate),
          lrNumber: d.transport?.lrNumber || "",
          lrDate: "",
          transporter: d.transport?.transporter || "",
          vehicleNumber: d.transport?.vehicleNumber || "",
          placeOfSupplyCode: d.placeOfSupplyCode || "",
          termsTemplate: "",
          remarks: "",
        });
      })
      .catch((err) => setError(errorText(err)));
  }, [soId]);

  const intra = !form?.placeOfSupplyCode || !draft?.companyStateCode || form.placeOfSupplyCode === draft.companyStateCode;
  const calc = useMemo(() => {
    if (!draft || !form) return null;
    return preview(draft.lines.map((l) => ({ ...l, qty: Number(form.lines[String(l.soLine)]) || 0 })), intra);
  }, [draft, form, intra]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setQty = (id, v) => setForm((f) => ({ ...f, lines: { ...f.lines, [id]: v } }));
  const anyQty = form && Object.values(form.lines).some((v) => Number(v) > 0);
  /* Lines being billed now whose HSN would be refused — fix before Raise, not after. */
  const hsnBlocked = draft && form ? draft.lines.filter((l) => l.hsnError && Number(form.lines[String(l.soLine)]) > 0) : [];

  const raise = async () => {
    if (!draft.transport?.lrNumber && Boolean(form.lrNumber.trim()) !== Boolean(form.lrDate)) {
      setError(form.lrNumber.trim() ? "Enter the LR date with the LR number — or leave both blank for dispatch to record." : "Enter the LR number for that LR date — or leave both blank.");
      return;
    }
    setBusy(true); setError(null);
    try {
      const { data } = await post(`/sales/invoices/orders/${soId}`, {
        lines: Object.entries(form.lines).filter(([, q]) => Number(q) > 0).map(([soLine, q]) => ({ soLine, quantity: Number(q) })),
        customerPoNumber: form.customerPoNumber.trim(),
        customerPoDate: form.customerPoDate,
        /* Dispatch's LR wins. Otherwise number and date go together, or neither. */
        lrNumber: draft.transport?.lrNumber ? undefined : form.lrNumber.trim() || undefined,
        lrDate: draft.transport?.lrNumber ? undefined : form.lrDate || undefined,
        transporter: draft.transport?.transporter ? undefined : form.transporter.trim() || undefined,
        vehicleNumber: draft.transport?.vehicleNumber ? undefined : form.vehicleNumber.trim() || undefined,
        placeOfSupplyCode: form.placeOfSupplyCode,
        termsTemplate: form.termsTemplate || undefined,
        remarks: form.remarks || undefined,
      });
      onRaised(data?.invoice || data?.data?.invoice);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card__head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>New tax invoice</strong>
        <button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>
      <div className="card__body dc-panel">
        <div className="dc-grid">
          <Field label="Sales order" hint={ordersLoading ? "Loading…" : `${(orders || []).length} confirmed order(s) with something left to bill`}>
            <select value={soId} onChange={(e) => setSoId(e.target.value)}>
              <option value="">Choose…</option>
              {(orders || []).map((o) => (
                <option key={o._id} value={o._id}>{o.number} — {o.customer || "—"} · {o.unbilledQty} unbilled</option>
              ))}
            </select>
          </Field>
          {draft && <Field label="Customer"><input readOnly value={`${draft.customer?.name || "—"}${draft.customer?.gstin ? ` · ${draft.customer.gstin}` : ""}`} /></Field>}
        </div>

        {draft && form && (
          <>
            <div style={{ overflowX: "auto" }}>
              <table className="grid-table" style={{ width: "100%" }}>
                <thead>
                  <tr><th>Item</th><th>HSN</th><th className="num">Rate</th><th className="num">Disc%</th><th className="num">GST%</th>
                    <th className="num">Ordered</th><th className="num">Invoiced</th><th className="num">Bill now</th></tr>
                </thead>
                <tbody>
                  {draft.lines.map((l) => (
                    <tr key={l.soLine}>
                      <td><strong>{l.description}</strong><div className="dc-step__meta">{l.item?.sku}</div></td>
                      <td>
                        {l.hsnError
                          ? <span style={{ color: "#be123c", fontWeight: 600 }} title={l.hsnError}>{l.hsn || "missing"} ✘</span>
                          : l.hsn}
                      </td>
                      <td className="num">{inr(l.rate)}</td>
                      <td className="num">{l.discountPct || "—"}</td>
                      <td className="num">{l.taxRate}</td>
                      <td className="num">{l.ordered} {l.uom}</td>
                      <td className="num">{l.invoiced}</td>
                      <td className="num">
                        <input type="number" min="0" max={l.remaining} step="any" style={{ width: 90 }} disabled={!(l.remaining > 0)}
                          value={form.lines[String(l.soLine)]} onChange={(e) => setQty(String(l.soLine), e.target.value)} />
                        <div className="dc-step__meta">of {l.remaining}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="dc-step__meta">Rates, discounts, GST and HSN come from the sales order — change them by amending the order.</div>
            {hsnBlocked.length > 0 && (
              <div className="dc-error" role="alert">
                {hsnBlocked.map((l) => <div key={l.soLine}>{l.hsnError}</div>)}
              </div>
            )}

            <div className="dc-grid">
              <Field label="Customer PO no."><input value={form.customerPoNumber} onChange={(e) => set({ customerPoNumber: e.target.value })} /></Field>
              <Field label="PO date"><input type="date" max={isoDate(new Date())} value={form.customerPoDate} onChange={(e) => set({ customerPoDate: e.target.value })} /></Field>
              <Field label="LR no." hint={draft.transport?.lrNumber ? `From ${draft.transport.source} ${draft.transport.sourceNumber || ""}` : "Or leave blank and add it after posting, or let dispatch record it."}>
                <input value={form.lrNumber} readOnly={Boolean(draft.transport?.lrNumber)} onChange={(e) => set({ lrNumber: e.target.value })} />
              </Field>
              {draft.transport?.lrNumber ? (
                <Field label="LR date & time" hint="As recorded by dispatch."><input readOnly value={draft.transport?.lrDate ? dateTime(draft.transport.lrDate) : "—"} /></Field>
              ) : (
                <Field label="LR date & time" hint={form.lrNumber.trim() ? "Required with the LR number." : "With the LR number, or leave both blank."}>
                  <input type="datetime-local" value={form.lrDate} max={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)} onChange={(e) => set({ lrDate: e.target.value })} />
                </Field>
              )}
              <Field label="Transporter" hint={draft.transport?.transporter ? "As recorded by dispatch." : "Optional."}>
                <input value={form.transporter} readOnly={Boolean(draft.transport?.transporter)} onChange={(e) => set({ transporter: e.target.value })} />
              </Field>
              <Field label="Vehicle no." hint={draft.transport?.vehicleNumber ? "As recorded by dispatch." : "Optional."}>
                <input value={form.vehicleNumber} readOnly={Boolean(draft.transport?.vehicleNumber)} onChange={(e) => set({ vehicleNumber: e.target.value.toUpperCase() })} />
              </Field>
              <Field label="Place of supply" hint={draft.companyStateCode ? (intra ? "Same state — CGST + SGST" : "Other state — IGST") : undefined}>
                <select value={form.placeOfSupplyCode} onChange={(e) => set({ placeOfSupplyCode: e.target.value })}>
                  <option value="">Choose state…</option>
                  {Object.entries(draft.states || {}).map(([c, n]) => <option key={c} value={c}>{c} — {n}</option>)}
                </select>
              </Field>
              <Field label="Terms and conditions">
                <select value={form.termsTemplate} onChange={(e) => set({ termsTemplate: e.target.value })}>
                  <option value="">Module default</option>
                  {terms.map((t) => <option key={t._id} value={t._id}>{t.title}{t.isDefault ? " (default)" : ""}</option>)}
                </select>
              </Field>
            </div>
            <div className="dc-grid dc-grid--wide">
              <Field label="Remarks"><textarea rows={2} value={form.remarks} onChange={(e) => set({ remarks: e.target.value })} /></Field>
            </div>

            {calc && (
              <div className="dc-totals">
                <span>Taxable value</span><span>{inr(calc.taxable)}</span>
                {intra ? (<><span>CGST</span><span>{inr(calc.cgst)}</span><span>SGST</span><span>{inr(calc.sgst)}</span></>)
                  : (<><span>IGST</span><span>{inr(calc.igst)}</span></>)}
                {calc.roundOff !== 0 && (<><span>Round off</span><span>{inr(calc.roundOff)}</span></>)}
                <strong>Grand total</strong><strong>{inr(calc.grand)}</strong>
              </div>
            )}

            <div className="dc-actions">
              <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
              <button className="btn btn--primary" disabled={busy || !anyQty || hsnBlocked.length > 0} onClick={raise}>
                <Send size={14} /> {busy ? "Raising…" : "Raise and post invoice"}
              </button>
            </div>
          </>
        )}
        {error && <div className="dc-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}

export default function SalesInvoices() {
  const { can } = useAuth();
  const mayRaise = can("accounts.post");
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);

  const url = `/sales/invoices?page=${page}&limit=25${query ? `&q=${encodeURIComponent(query)}` : ""}${status ? `&status=${status}` : ""}`;
  const { data, loading, reload } = useResource(url);
  const rows = data?.rows || [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;

  const pdf = (id, opts) => openPdf(id, opts).catch((err) => setError(errorText(err)));
  const [transportFor, setTransportFor] = useState(null);

  return (
    <>
      <PageHeader
        eyebrow="Sales"
        title="Sales invoices"
        subtitle="Tax invoices against confirmed sales orders. Each line bills an order line; nothing can be billed twice."
        actions={mayRaise && !creating && (
          <button className="btn btn--primary" onClick={() => { setCreating(true); setNotice(null); }}><Plus size={14} /> New invoice</button>
        )}
      />

      {creating && (
        <NewInvoice
          onClose={() => setCreating(false)}
          onRaised={(inv) => {
            setCreating(false);
            setNotice(inv ? `${inv.number} raised and posted — ${inr(inv.grandTotal)}.` : "Invoice raised.");
            reload();
            if (inv?._id) pdf(inv._id);
          }}
        />
      )}
      {notice && <div className="dc-ok" style={{ marginBottom: 12 }}>{notice}</div>}
      {error && <div className="dc-error" style={{ marginBottom: 12 }} role="alert">{error}</div>}

      <div className="card">
        <div className="card__head" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <label className="dc-field" style={{ minWidth: 240 }}>
            <input value={q} placeholder="Invoice number…" onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { setPage(1); setQuery(q.trim()); } }} />
          </label>
          <button className="btn btn--ghost btn--sm" onClick={() => { setPage(1); setQuery(q.trim()); }}><Search size={13} /> Search</button>
          <select value={status} onChange={(e) => { setPage(1); setStatus(e.target.value); }}>
            <option value="">All status</option>
            <option value="POSTED">Posted</option>
            <option value="DRAFT">Draft</option>
            <option value="CANCELLED">Cancelled</option>
          </select>
          <button className="btn btn--ghost btn--sm" style={{ marginLeft: "auto" }} onClick={reload} disabled={loading}><RefreshCw size={13} /></button>
        </div>
        <div className="card__body" style={{ padding: 0, overflowX: "auto" }}>
          {loading && !data && <div style={{ padding: 16 }}>Loading…</div>}
          {data && !rows.length && <div style={{ padding: 16 }} className="dc-step__meta">No invoices yet.</div>}
          {rows.length > 0 && (
            <table className="grid-table" style={{ width: "100%" }}>
              <thead>
                <tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Sales order</th><th>Plant</th>
                  <th className="num">Total</th><th className="num">Outstanding</th><th>Status</th><th /></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id}>
                    <td><strong>{r.number}</strong></td>
                    <td>{day(r.date)}</td>
                    <td>{r.customer || "—"}</td>
                    <td>{r.salesOrder?.number || "—"}</td>
                    <td>{r.plant || "—"}</td>
                    <td className="num">{inr(r.grandTotal)}</td>
                    <td className="num">{inr(r.outstanding)}</td>
                    <td><span className={`dc-badge ${r.status === "POSTED" ? "dc-badge--ok" : r.status === "CANCELLED" ? "dc-badge--muted" : "dc-badge--warn"}`}>{r.status}</span></td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {r.status !== "CANCELLED" && (
                        <>
                          <button className="btn btn--ghost btn--sm" onClick={() => pdf(r._id)} aria-label={`View ${r.number}`}><FileText size={13} /> PDF</button>
                          <button className="btn btn--ghost btn--sm" onClick={() => pdf(r._id, { copies: 3, download: true })} aria-label={`Download ${r.number}`}><Download size={13} /></button>
                          {(can("sales.update") || can("dispatch.update")) && (
                            <button className="btn btn--ghost btn--sm" onClick={() => setTransportFor(r)} aria-label={`Transport details of ${r.number}`}><Truck size={13} /> Transport</button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {transportFor && <TransportEditor invoice={transportFor} onClose={() => setTransportFor(null)} />}
        </div>
        {data && data.total > data.limit && (
          <div className="card__body dc-actions" style={{ justifyContent: "space-between" }}>
            <span className="dc-step__meta">{data.total} invoices · page {page} of {pages}</span>
            <span>
              <button className="btn btn--ghost btn--sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
              <button className="btn btn--ghost btn--sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
            </span>
          </div>
        )}
      </div>
    </>
  );
}

/**
 * LR, vehicle and e-way bill on a posted invoice — the LR usually arrives after
 * the goods leave. Not money: totals, tax and the journal do not change. When
 * dispatch has recorded the LR for the order, it is changed there instead.
 */
function TransportEditor({ invoice, onClose }) {
  const [t, setT] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    api.get(`/invoice-transport/${invoice._id}`).then((res) => {
      const d = res.data?.data ?? res.data;
      setT({ ...d, lrDate: d.lrDate ? new Date(new Date(d.lrDate).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "" });
    }).catch((err) => setMsg(errorText(err)));
  }, [invoice._id]);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await api.post(`/invoice-transport/${invoice._id}`, { lrNumber: t.lrNumber, lrDate: t.lrDate || undefined, transporter: t.transporter, vehicleNumber: t.vehicleNumber, ewayBillNumber: t.ewayBillNumber });
      onClose();
    } catch (err) { setMsg(errorText(err)); } finally { setBusy(false); }
  };
  return (
    <div className="dc-step" style={{ margin: 16, padding: 14, border: "1px solid var(--line, #e2e8f0)", borderRadius: 12 }}>
      <div className="dc-step__head"><strong>Transport details — {invoice.number}</strong><button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={13} /></button></div>
      {!t && !msg && <div className="dc-step__meta">Loading…</div>}
      {t?.dispatchHasLr && <div className="dc-step__meta">Dispatch recorded LR {t.dispatch.lrNumber} for this order — change it in dispatch.</div>}
      {t && (
        <div className="dc-grid">
          <Field label="LR no."><input value={t.lrNumber || ""} disabled={t.dispatchHasLr} onChange={(e) => setT({ ...t, lrNumber: e.target.value })} /></Field>
          <Field label="LR date & time"><input type="datetime-local" value={t.lrDate} disabled={t.dispatchHasLr} onChange={(e) => setT({ ...t, lrDate: e.target.value })} /></Field>
          <Field label="Transporter"><input value={t.transporter || ""} onChange={(e) => setT({ ...t, transporter: e.target.value })} /></Field>
          <Field label="Vehicle no."><input value={t.vehicleNumber || ""} onChange={(e) => setT({ ...t, vehicleNumber: e.target.value.toUpperCase() })} /></Field>
          <Field label="E-way bill no."><input value={t.ewayBillNumber || ""} inputMode="numeric" onChange={(e) => setT({ ...t, ewayBillNumber: e.target.value })} /></Field>
        </div>
      )}
      {msg && <div className="dc-error" role="alert">{msg}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !t} onClick={save}>{busy ? "Saving…" : "Save transport details"}</button>
      </div>
    </div>
  );
}
