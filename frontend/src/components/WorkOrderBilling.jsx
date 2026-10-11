import { useEffect, useState } from "react";
import { PackageCheck, Receipt, FileText, Download, Truck, RefreshCw } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api, post } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import "../styles/document-centre.css";

/**
 * The accounts end of a work order, as three steps anyone can read.
 *
 *   1. Release to finished goods — store     (the step that had no button)
 *   2. Send to accounts          — the ladder above; this only says whether it can
 *   3. Tax invoice               — accounts  (PO no./date, LR no., terms, PDF)
 *
 * Errors show inline, not as toasts. The global client interceptor already
 * toasts every failed request; a second one from here is the double toast in
 * the screenshots.
 */

const inr = (n) =>
  `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateTime = (d) =>
  d
    ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "—";
const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/* Display only. The server computes the posted figures with the same formula. */
function preview({ quantity, rate, discountPct, taxRate }, intra) {
  const taxable = round2(Number(quantity) * Number(rate) * (1 - (Number(discountPct) || 0) / 100));
  const tax = round2((taxable * (Number(taxRate) || 0)) / 100);
  const exact = round2(taxable + tax);
  const grand = Math.round(exact);
  const cgst = intra ? round2(tax / 2) : 0;
  return { taxable, tax, cgst, sgst: intra ? round2(tax - cgst) : 0, igst: intra ? 0 : tax, roundOff: round2(grand - exact), grand };
}

const errorText = (err) => err?.response?.data?.message || err?.message || "That did not work.";

function Field({ label, hint, children }) {
  return (
    <label className="dc-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

const BADGES = {
  done: ["Done", "dc-badge--ok"],
  live: ["Your move", ""],
  waiting: ["Waiting", "dc-badge--muted"],
  blocked: ["Blocked", "dc-badge--warn"],
};

function Step({ n, icon: Icon, title, state, meta, children }) {
  const [label, tone] = BADGES[state] || [];
  return (
    <section className={`dc-step${state === "live" ? " dc-step--live" : ""}${state === "done" ? " dc-step--done" : ""}`}>
      <div className="dc-step__head">
        <div className="dc-step__title"><Icon size={16} /> {n}. {title}</div>
        {label && <span className={`dc-badge ${tone}`}>{label}</span>}
      </div>
      {meta && <div className="dc-step__meta">{meta}</div>}
      {children}
    </section>
  );
}

export async function openInvoicePdf(invoiceId, { copies = 1, download = false } = {}) {
  const res = await api.get(`/billing/invoices/${invoiceId}/pdf`, {
    params: { copies, ...(download ? { download: 1 } : {}) },
    responseType: "blob",
  });
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  if (download) {
    const cd = res.headers?.["content-disposition"] || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || "invoice.pdf";
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    window.open(url, "_blank", "noopener");
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export default function WorkOrderBilling({ workOrderId, onChange }) {
  const { can } = useAuth();
  const { data: wb, loading, reload } = useResource(`/billing/work-orders/${workOrderId}/workbench`);

  const [releaseQty, setReleaseQty] = useState("");
  const [form, setForm] = useState(null);
  const [terms, setTerms] = useState([]);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const mayRelease = can("inventory.post");
  const mayInvoice = can("accounts.post");

  /* Seed the form from the server's defaults once, not on every reload. */
  useEffect(() => {
    if (wb?.draft && !form) {
      setForm({ ...wb.draft, customerPoDate: isoDate(wb.draft.customerPoDate), termsTemplate: "", remarks: "" });
    }
  }, [wb, form]);

  const canRaise = Boolean(wb?.can?.raiseInvoice);
  useEffect(() => {
    if (!canRaise) return;
    let alive = true;
    api
      .get("/settings/terms", { params: { module: "SALES_INVOICE" } })
      .then((r) => alive && setTerms(r.data?.data || r.data || []))
      .catch(() => alive && setTerms([]));
    return () => { alive = false; };
  }, [canRaise]);

  const refresh = () => { reload(); onChange?.(); };

  const run = async (key, fn, { refreshAfter = true } = {}) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      if (refreshAfter) refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  if (loading && !wb) return <div className="card"><div className="card__body">Loading billing…</div></div>;
  if (!wb) return null;

  const { workOrder: wo, finishedGoods: fg = {}, invoice, salesOrder: so, transport = {} } = wb;
  const released = Number(wo.releasedToFgQty) || 0;
  const intra = !form?.placeOfSupplyCode || !wb.companyStateCode || form.placeOfSupplyCode === wb.companyStateCode;

  const releaseState = released > 0 ? "done" : !wo.qcApprovedAt ? "waiting" : wb.can.releaseFg ? "live" : "blocked";
  const accountsState = ["INVOICING", "CLOSED"].includes(wo.stage) ? "done" : wb.can.sendToAccounts ? "live" : "waiting";
  const invoiceState = invoice ? "done" : wb.can.raiseInvoice ? "live" : "waiting";

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const calc = form ? preview(form, intra) : null;

  const submitInvoice = () =>
    run("invoice", () =>
      post(`/billing/work-orders/${workOrderId}/invoice`, {
        quantity: Number(form.quantity),
        rate: Number(form.rate),
        discountPct: Number(form.discountPct) || 0,
        taxRate: Number(form.taxRate),
        hsn: String(form.hsn || "").trim(),
        description: form.description,
        placeOfSupplyCode: form.placeOfSupplyCode,
        customerPoNumber: String(form.customerPoNumber || "").trim(),
        customerPoDate: form.customerPoDate,
        lrNumber: transport.lrNumber ? undefined : String(form.lrNumber || "").trim() || undefined,
        termsTemplate: form.termsTemplate || undefined,
        remarks: form.remarks || undefined,
      }),
    );

  const fgMeta = fg.error
    ? fg.error
    : fg.configured
      ? `Quarantine ${fg.quarantine || "—"} → FG ${fg.store || "—"} · accepted ${fg.acceptedQty} · released ${fg.releasedQty} · in quarantine ${fg.inQuarantine}`
      : "No quarantine gate is configured for this plant — output goes straight to stock.";
  const autoNote = releaseState === "live"
    ? " Sending to accounts moves it automatically; release here only for a partial quantity."
    : "";

  return (
    <div className="card">
      <div className="card__head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Billing</strong>
        <button className="btn btn--ghost btn--sm" onClick={refresh} disabled={loading}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>

      <div className="card__body dc-panel">
        {/* ------------------------------------------------ 1. FG release */}
        <Step n={1} icon={PackageCheck} title="Release to finished goods" state={releaseState} meta={fgMeta + autoNote}>
          {releaseState === "live" &&
            (mayRelease ? (
              <div className="dc-grid">
                <Field label="Quantity to release" hint={`Up to ${fg.releasableQty}`}>
                  <input
                    type="number" min="0" step="any" value={releaseQty} placeholder={String(fg.releasableQty)}
                    onChange={(e) => setReleaseQty(e.target.value)}
                  />
                </Field>
                <div className="dc-actions" style={{ alignItems: "end" }}>
                  <button
                    className="btn btn--primary" disabled={busy === "release"}
                    onClick={() =>
                      run("release", () =>
                        post(`/billing/work-orders/${workOrderId}/release-fg`, {
                          quantity: releaseQty === "" ? undefined : Number(releaseQty),
                        }),
                      )
                    }
                  >
                    {busy === "release" ? "Releasing…" : "Release to FG store"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="dc-note">Waiting on the store — releasing needs <code>inventory.post</code>.</div>
            ))}
        </Step>

        {/* ---------------------------------------------- 2. To accounts */}
        <Step
          n={2} icon={Receipt} title="Send to accounts" state={accountsState}
          meta={
            accountsState === "done"
              ? `With accounts since ${dateTime(wo.sentToAccountsAt)}.`
              : accountsState === "live"
                ? 'Use "Send to accounts" in the ladder — accepted stock still in quarantine moves into the FG store as part of it.'
                : "Available once quality has passed it and stock is released to the FG store."
          }
        />

        {/* ------------------------------------------------ 3. Tax invoice */}
        <Step
          n={3} icon={FileText} title="Tax invoice" state={invoiceState}
          meta={
            invoice
              ? `${invoice.number} · ${invoice.status} · ${inr(invoice.grandTotal)} · ${dateTime(invoice.date)}`
              : so ? `Against ${so.number}${wb.customer ? ` · ${wb.customer.name}` : ""}` : "No sales order is linked."
          }
        >
          {invoice && (
            <div className="dc-actions" style={{ justifyContent: "flex-start" }}>
              <button className="btn btn--primary btn--sm" disabled={busy === "pdf"}
                onClick={() => run("pdf", () => openInvoicePdf(invoice._id), { refreshAfter: false })}>
                <FileText size={13} /> View PDF
              </button>
              <button className="btn btn--ghost btn--sm" disabled={busy === "pdf"}
                onClick={() => run("pdf", () => openInvoicePdf(invoice._id, { copies: 3, download: true }), { refreshAfter: false })}>
                <Download size={13} /> Download — original, duplicate, triplicate
              </button>
            </div>
          )}

          {!invoice && invoiceState === "live" && form &&
            (mayInvoice ? (
              <>
                <div className="dc-grid">
                  <Field label="Customer PO no." hint="Printed on the invoice.">
                    <input value={form.customerPoNumber || ""} onChange={(e) => set({ customerPoNumber: e.target.value })} />
                  </Field>
                  <Field label="PO date">
                    <input type="date" value={form.customerPoDate || ""} max={isoDate(new Date())}
                      onChange={(e) => set({ customerPoDate: e.target.value })} />
                  </Field>
                  <Field label="LR no." hint={transport.lrNumber ? `From ${transport.source} ${transport.sourceNumber || ""}` : "Leave blank if dispatch will record it."}>
                    <input value={form.lrNumber || ""} readOnly={Boolean(transport.lrNumber)}
                      onChange={(e) => set({ lrNumber: e.target.value })} />
                  </Field>
                  <Field label="LR date & time" hint="As recorded by dispatch — unchanged by billing.">
                    <input value={transport.lrDate ? dateTime(transport.lrDate) : "Not recorded yet"} readOnly />
                  </Field>
                  <Field label="Place of supply" hint={wb.companyStateCode ? (intra ? "Same state — CGST + SGST" : "Other state — IGST") : undefined}>
                    <select value={form.placeOfSupplyCode || ""} onChange={(e) => set({ placeOfSupplyCode: e.target.value })}>
                      <option value="">Choose state…</option>
                      {Object.entries(wb.states || {}).map(([code, name]) => (
                        <option key={code} value={code}>{code} — {name}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Terms and conditions">
                    <select value={form.termsTemplate} onChange={(e) => set({ termsTemplate: e.target.value })}>
                      <option value="">Module default</option>
                      {terms.map((t) => (
                        <option key={t._id} value={t._id}>{t.title}{t.isDefault ? " (default)" : ""}</option>
                      ))}
                    </select>
                  </Field>
                </div>

                <div className="dc-grid">
                  <Field label="Description">
                    <input value={form.description || ""} onChange={(e) => set({ description: e.target.value })} />
                  </Field>
                  <Field label="HSN" hint="4–8 digits">
                    <input value={form.hsn || ""} inputMode="numeric" onChange={(e) => set({ hsn: e.target.value })} />
                  </Field>
                  <Field label={`Quantity (${form.uom || "NOS"})`} hint={`Released to FG: ${released}`}>
                    <input type="number" min="0" max={released} step="any" value={form.quantity}
                      onChange={(e) => set({ quantity: e.target.value })} />
                  </Field>
                  <Field label="Rate">
                    <input type="number" min="0" step="any" value={form.rate} onChange={(e) => set({ rate: e.target.value })} />
                  </Field>
                  <Field label="Discount %">
                    <input type="number" min="0" max="99.99" step="any" value={form.discountPct}
                      onChange={(e) => set({ discountPct: e.target.value })} />
                  </Field>
                  <Field label="GST %">
                    <select value={form.taxRate} onChange={(e) => set({ taxRate: e.target.value })}>
                      {[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}
                    </select>
                  </Field>
                </div>

                <div className="dc-grid dc-grid--wide">
                  <Field label="Remarks">
                    <textarea rows={2} value={form.remarks} onChange={(e) => set({ remarks: e.target.value })} />
                  </Field>
                </div>

                {calc && (
                  <div className="dc-totals">
                    <span>Taxable value</span><span>{inr(calc.taxable)}</span>
                    {intra ? (
                      <>
                        <span>CGST</span><span>{inr(calc.cgst)}</span>
                        <span>SGST</span><span>{inr(calc.sgst)}</span>
                      </>
                    ) : (
                      <><span>IGST</span><span>{inr(calc.igst)}</span></>
                    )}
                    {calc.roundOff !== 0 && (<><span>Round off</span><span>{inr(calc.roundOff)}</span></>)}
                    <strong>Grand total</strong><strong>{inr(calc.grand)}</strong>
                  </div>
                )}

                <div className="dc-actions">
                  <button className="btn btn--primary" disabled={busy === "invoice"} onClick={submitInvoice}>
                    {busy === "invoice" ? "Raising…" : "Raise and post invoice"}
                  </button>
                </div>
              </>
            ) : (
              <div className="dc-note">Waiting on accounts — raising an invoice needs <code>accounts.post</code>.</div>
            ))}

          {!invoice && invoiceState !== "live" && wb.blockers?.length > 0 && (
            <div className="dc-note">
              Before an invoice can be raised:
              <ul>{wb.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            </div>
          )}
        </Step>

        {invoice && so?.dispatchDecision && so.dispatchDecision !== "RELEASED" && (
          <div className="dc-note">
            <Truck size={13} style={{ verticalAlign: "-2px" }} /> Invoice raised. Dispatch still waits on the sales release —{" "}
            {so.number} is {String(so.dispatchDecision).toLowerCase()}
            {so.dispatchDecisionReason ? ` (${so.dispatchDecisionReason})` : ""}.
          </div>
        )}

        {error && <div className="dc-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}
