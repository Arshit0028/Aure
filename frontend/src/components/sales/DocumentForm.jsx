import { useState, useEffect, useMemo, useRef } from "react";
import { motion } from "framer-motion";
import { Lock, Plus, Trash2, FileText, LayoutList } from "lucide-react";
import { salesApi, fetchReference, leadsApi } from "../../api/salesApi.js";
import { money, Skeleton, ErrorNote } from "./primitives.jsx";
import LineItems, { lineFigures } from "./LineItems.jsx";
import TermsBuilder from "./TermsBuilder.jsx";
import "../../styles/panel-sheet.css";
import { riseV, staggerV } from "../../theme/motion.js";

/**
 * The shared editor behind quotations, proforma invoices and manually punched orders.
 *
 * All three are the same document commercially — a customer, a set of priced lines, charges
 * and terms — and differ only in which header fields they show and what happens on save.
 * Keeping one editor means a fix to the line grid or the GST preview lands in all three at
 * once, which is the opposite of what three near-identical form files would give.
 *
 * Totals shown here are a live preview. The server recomputes them on save from the place of
 * supply and its own tax rules, and the server's figures win — this is for the salesperson
 * watching the effect of a discount as they type, not a source of truth.
 */

export const blankLine = () => ({
  key: Math.random().toString(36).slice(2),
  item: "",
  description: "",
  hsnCode: "",
  quantity: 1,
  uom: "",
  rate: 0,
  discountPercent: 0,
  taxRate: 18,
  remarks: "",
});

export const GST_STATES = [
  { code: "01", name: "Jammu & Kashmir" },
  { code: "02", name: "Himachal Pradesh" },
  { code: "03", name: "Punjab" },
  { code: "04", name: "Chandigarh" },
  { code: "05", name: "Uttarakhand" },
  { code: "06", name: "Haryana" },
  { code: "07", name: "Delhi" },
  { code: "08", name: "Rajasthan" },
  { code: "09", name: "Uttar Pradesh" },
  { code: "10", name: "Bihar" },
  { code: "11", name: "Sikkim" },
  { code: "12", name: "Arunachal Pradesh" },
  { code: "13", name: "Nagaland" },
  { code: "14", name: "Manipur" },
  { code: "15", name: "Mizoram" },
  { code: "16", name: "Tripura" },
  { code: "17", name: "Meghalaya" },
  { code: "18", name: "Assam" },
  { code: "19", name: "West Bengal" },
  { code: "20", name: "Jharkhand" },
  { code: "21", name: "Odisha" },
  { code: "22", name: "Chhattisgarh" },
  { code: "23", name: "Madhya Pradesh" },
  { code: "24", name: "Gujarat" },
  { code: "26", name: "Dadra & Nagar Haveli and Daman & Diu" },
  { code: "27", name: "Maharashtra" },
  { code: "29", name: "Karnataka" },
  { code: "30", name: "Goa" },
  { code: "31", name: "Lakshadweep" },
  { code: "32", name: "Kerala" },
  { code: "33", name: "Tamil Nadu" },
  { code: "34", name: "Puducherry" },
  { code: "35", name: "Andaman & Nicobar Islands" },
  { code: "36", name: "Telangana" },
  { code: "37", name: "Andhra Pradesh" },
  { code: "38", name: "Ladakh" },
  { code: "97", name: "Other Territory" },
];

export default function DocumentForm({
  kind, // 'QUOTATION' | 'PROFORMA' | 'ORDER'
  title,
  initial, // existing document, or null for a new one
  loading = false,
  lockedMessage, // set when the document may not be edited at all
  lockedAction, // { label, onClick } — where to go instead, e.g. the current revision
  extraHeaderFields, // render-prop for fields only this kind needs
  onSave, // (payload, { submit }) => Promise
  onCancel,
  submitLabel = "Save and continue",
}) {
  const [form, setForm] = useState(() => normalise(initial));
  const [customers, setCustomers] = useState([]);
  const [items, setItems] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (initial) setForm(normalise(initial));
  }, [initial]);

  useEffect(() => {
    Promise.all([
      fetchReference("customers", "?limit=200"),
      fetchReference("products", "?limit=500"),
      salesApi.termsTemplates().catch(() => ({ data: [] })),
    ]).then(([c, i, t]) => {
      setCustomers(c);
      setItems(i);
      /* Only approved terms go on a document; a draft template is somebody's work in progress. */
      setTemplates(Array.isArray(t.data) ? t.data.filter((x) => x.status === "APPROVED" && x.isActive !== false) : []);
    });
  }, []);

  /* Round 100: the layout the quotation prints in. Left unchosen, a quotation with an HT / LT
     panel line (one priced by a cost sheet) suggests the panel layout, anything else the standard. */
  const hasPanelLine = form.lines.some((l) => l.panel?.sheet);
  const format = form.format || (hasPanelLine ? "PANEL" : "STANDARD");

  /* ------------------------------ Live preview ------------------------------ */

  const totals = useMemo(() => {
    let subTotal = 0,
      discountTotal = 0,
      taxTotal = 0;
    for (const line of form.lines) {
      const f = lineFigures(line);
      subTotal += f.gross;
      discountTotal += f.discount;
      taxTotal += f.tax;
    }
    const charges =
      Number(form.freightCharges || 0) +
      Number(form.packingCharges || 0) +
      Number(form.otherCharges || 0);
    return {
      subTotal,
      discountTotal,
      taxableValue: subTotal - discountTotal,
      taxTotal,
      grandTotal: Math.round(subTotal - discountTotal + taxTotal + charges),
    };
  }, [form]);

  /* -------------------------------- Handlers -------------------------------- */

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  /* A quotation started from a lead is for the lead's customer: taken from the lead, not chosen. */
  const [lead, setLead] = useState(null);
  const [chooseOther, setChooseOther] = useState(false);
  const leadId = form.lead?._id || form.lead || "";
  useEffect(() => {
    if (!leadId) { setLead(null); return undefined; }
    let live = true;
    leadsApi.get(leadId).then((res) => {
      if (!live) return;
      const l = res.data;
      setLead(l || null);
      const cid = l?.customer?._id || l?.customer;
      if (cid) setForm((f) => (f.customer ? f : { ...f, customer: String(cid) }));
    }).catch(() => { if (live) setLead(null); });
    return () => { live = false; };
  }, [leadId]);

  const customerDoc = useMemo(
    () => customers.find((c) => String(c._id) === String(form.customer)) || (lead?.customer && String(lead.customer._id || lead.customer) === String(form.customer) ? lead.customer : null),
    [customers, form.customer, lead],
  );

  /* Place of supply from the customer's GSTIN (its first two digits are the state code), when not set. */
  useEffect(() => {
    const code = String(customerDoc?.gstin || "").slice(0, 2);
    if (!form.placeOfSupply && GST_STATES.some((st) => st.code === code)) {
      setForm((f) => (f.placeOfSupply ? f : { ...f, placeOfSupply: code, placeAuto: true }));
    }
  }, [customerDoc, form.placeOfSupply]);

  const applyTemplate = (code) => {
    const template = templates.find((t) => t.code === code);
    if (!template) return;
    setForm((f) => ({
      ...f,
      termsTemplate: template._id,
      paymentTerms: template.paymentTerms || f.paymentTerms,
      deliveryTerms: template.deliveryTerms || f.deliveryTerms,
      warrantyTerms: template.warrantyTerms || f.warrantyTerms,
      terms: (template.clauses || []).map((c) => ({
        heading: c.heading,
        body: c.body,
        sortOrder: c.sortOrder,
      })),
    }));
  };

  /*
   * Guards against creating the same document twice.
   *
   * `saving` alone is not enough: a fast second click can land before React has flushed the
   * disabled state, and creating a duplicate quotation is not a cosmetic problem — it burns
   * a number from the series and leaves an orphan draft the salesperson has to find and
   * cancel. A ref is checked and set synchronously, so the second call never starts.
   */
  const inFlight = useRef(false);

  const save = async (submit) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const { placeAuto, ...rest } = form;
      const payload = {
        ...rest,
        ...(kind === "QUOTATION" ? { format, offerCover: { subject: form.offerCover?.subject || "", snapshot: (form.offerCover?.snapshot || []).filter((r) => r.label?.trim() && r.value?.trim()) } } : {}),
        lines: form.lines
          .filter((l) => l.item || l.description)
          .map(({ key, _id, item, uom, uomCode, ...line }) => ({
            ...line,
            ...(item ? { item: item?._id || item } : {}),
            ...(uom ? { uom: uom?._id || uom } : {}),
          })),
      };
      if (!payload.lines.length) throw new Error("Add at least one product.");
      /* A lead with no customer record yet gets one from the lead now (the same link the lead
         screen makes), so the salesperson never has to pick the customer by hand. */
      if (!payload.customer && leadId && lead && !chooseOther) {
        const res = await leadsApi.convert(leadId, {});
        const cid = res.data?.customer?._id || res.data?.customer;
        if (!cid) throw new Error("The customer could not be created from the lead. Choose one below.");
        payload.customer = String(cid);
        setForm((f) => ({ ...f, customer: String(cid) }));
      }
      if (!payload.customer) throw new Error("Choose a customer.");
      await onSave(payload, { submit });
    } catch (err) {
      setError(err);
      inFlight.current = false;
    } finally {
      setSaving(false);
    }
    // Deliberately not cleared on success: the caller navigates away, and re-enabling the
    // button during that transition is another chance to double-create.
  };

  if (loading)
    return (
      <div className="page">
        <Skeleton rows={8} />
      </div>
    );

  if (lockedMessage) {
    return (
      <div className="page">
        <div className="s-nudge s-nudge--warn">
          <div>
            <strong>This document cannot be edited</strong>
            <p>{lockedMessage}</p>
          </div>
          {lockedAction && (
            <button className="btn btn--primary btn--sm" onClick={lockedAction.onClick}>
              {lockedAction.label}
            </button>
          )}
          <button className="btn btn--ghost btn--sm" onClick={onCancel}>
            Go back
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page s-form">
      <header className="s-dash__head">
        <div>
          <h1>{title}</h1>
        </div>
        <div className="s-actionbar">
          <button className="btn btn--ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="btn btn--ghost"
            disabled={saving}
            onClick={() => save(false)}
          >
            {saving ? "Saving…" : "Save draft"}
          </button>
          <button
            className="btn btn--primary"
            disabled={saving}
            onClick={() => save(true)}
          >
            {submitLabel}
          </button>
        </div>
      </header>

      <ErrorNote error={error} />
      {error && kind === "QUOTATION" && <div className="s-nudge s-nudge--warn" role="status"><div>Your entered quotation details are still on this page. Do not start another quotation or refresh before retrying.{error.requestId && <p>Support reference: <code>{error.requestId}</code></p>}</div></div>}

      <motion.div className="s-form__grid" variants={staggerV(0.05, 0.02)} initial="initial" animate="animate">
        <motion.section className="card s-form__wide dc-header" variants={riseV}>
          <div className="card__head">
            <h2>Header</h2>
          </div>
          <div className="card__body">
            {lead && !chooseOther ? (
              <motion.div className="dc-cust" variants={riseV} initial="initial" animate="animate">
                <span className="dc-cust__avatar" aria-hidden="true">
                  {String(customerDoc?.name || lead.companyName || "?").trim().slice(0, 1).toUpperCase()}
                </span>
                <span className="dc-cust__body">
                  <span className="dc-cust__name">{customerDoc?.name || lead.companyName || "Customer"}</span>
                  <span className="dc-cust__meta">
                    {customerDoc
                      ? `${customerDoc.code ? `${customerDoc.code} · ` : ""}from lead ${lead.number}${customerDoc.gstin ? ` · GSTIN ${customerDoc.gstin}` : ""}`
                      : `Lead ${lead.number} has no customer record yet — it is created from the lead when you save.`}
                    {lead.contactName ? ` · ${lead.contactName}` : ""}
                  </span>
                </span>
                <span className="dc-cust__lock" title="Taken from the lead this is quoted against">
                  <Lock size={12} aria-hidden="true" /> from lead
                </span>
              </motion.div>
            ) : null}
            {lead && !customerDoc && !chooseOther && (
              <button type="button" className="btn btn--ghost btn--sm" style={{ marginBottom: 10 }} onClick={() => setChooseOther(true)}>
                Choose an existing customer instead
              </button>
            )}
            <div className="s-field__row">
              {(!lead || chooseOther) && (
                <label className="s-field">
                  <span>Customer</span>
                  <select
                    value={form.customer}
                    onChange={set("customer")}
                    required
                  >
                    <option value="">Choose a customer</option>
                    {customers.map((c) => (
                      <option key={c._id} value={c._id}>
                        {c.name}{c.code ? ` (${c.code})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="s-field">
                <span>
                  {kind === "ORDER" ? "Delivery date" : "Valid until"}
                </span>
                <input
                  type="date"
                  value={
                    kind === "ORDER"
                      ? form.deliveryDate || ""
                      : form.validUntil || ""
                  }
                  onChange={set(
                    kind === "ORDER" ? "deliveryDate" : "validUntil",
                  )}
                />
              </label>
            </div>

            <div className="s-field__row">
              <label className="s-field">
                <span>Currency</span>
                <select value={form.currency} onChange={set("currency")}>
                  <option value="INR">INR</option>
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                </select>
              </label>
              <label className="s-field">
                <span>Place of supply</span>
                <select
                  value={form.placeOfSupply || ""}
                  onChange={(e) => setForm((f) => ({ ...f, placeOfSupply: e.target.value, placeAuto: false }))}
                >
                  <option value="">Choose a state</option>
                  {GST_STATES.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
                {form.placeAuto && <small className="dc-auto">From the customer's GSTIN</small>}
              </label>
            </div>

            {extraHeaderFields?.({ form, set, setForm })}
          </div>
        </motion.section>

        <LineItems
          kind={kind}
          lines={form.lines}
          onChange={(lines) => setForm((f) => ({ ...f, lines }))}
          currency={form.currency}
          customer={form.customer}
          catalog={items}
          onCatalogAdd={(p) => setItems((xs) => (xs.some((i) => i._id === p._id) ? xs : [...xs, p]))}
        />

        {kind === "QUOTATION" && (
          <QuotationFormat form={form} setForm={setForm} format={format} suggested={!form.format} hasPanelLine={hasPanelLine} />
        )}

        <motion.section className="card" variants={riseV}>
          <div className="card__head">
            <h2>Charges</h2>
          </div>
          <div className="card__body">
            <label className="s-field">
              <span>Freight</span>
              <input
                type="number"
                value={form.freightCharges}
                onChange={set("freightCharges")}
              />
            </label>
            <label className="s-field">
              <span>Packing</span>
              <input
                type="number"
                value={form.packingCharges}
                onChange={set("packingCharges")}
              />
            </label>
            <label className="s-field">
              <span>Other</span>
              <input
                type="number"
                value={form.otherCharges}
                onChange={set("otherCharges")}
              />
            </label>

            <dl className="s-totals">
              <dt>Subtotal</dt>
              <dd className="num">{money(totals.subTotal, form.currency)}</dd>
              <dt>Discount</dt>
              <dd className="num">
                − {money(totals.discountTotal, form.currency)}
              </dd>
              <dt>Taxable</dt>
              <dd className="num">
                {money(totals.taxableValue, form.currency)}
              </dd>
              <dt>GST</dt>
              <dd className="num">{money(totals.taxTotal, form.currency)}</dd>
              <dt className="s-totals__grand">Estimated total</dt>
              <dd className="num s-totals__grand">
                {money(totals.grandTotal, form.currency)}
              </dd>
            </dl>
            <p className="s-muted">
              The server recalculates these on save, splitting GST into CGST and
              SGST or into IGST depending on the place of supply.
            </p>
          </div>
        </motion.section>

        <motion.section className="card" variants={riseV}>
          <div className="card__head">
            <h2>Terms</h2>
          </div>
          <div className="card__body">
            {kind === "QUOTATION" ? (
              <TermsBuilder form={form} setForm={setForm} isNew={!initial?._id} />
            ) : (<>
            <label className="s-field">
              <span>Apply a template</span>
              <select
                onChange={(e) => applyTemplate(e.target.value)}
                defaultValue=""
              >
                <option value="" disabled>
                  Choose one
                </option>
                {templates.map((t) => (
                  <option key={t._id} value={t.code}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="s-field">
              <span>Payment terms</span>
              <textarea
                rows={2}
                value={form.paymentTerms || ""}
                onChange={set("paymentTerms")}
              />
            </label>
            <label className="s-field">
              <span>Delivery terms</span>
              <textarea
                rows={2}
                value={form.deliveryTerms || ""}
                onChange={set("deliveryTerms")}
              />
            </label>
            </>)}
            <label className="s-field"><span>Warranty months (blank = not recorded; 0 = no warranty)</span><input type="number" min="0" max="1200" step="1" value={form.warrantyMonths ?? ""} onChange={e=>setForm(f=>({...f,warrantyMonths:e.target.value===""?null:Number(e.target.value)}))}/><small className="s-muted">Coverage activates on Sales Order closure, dated from each unit’s own dispatch.</small></label>
            <label className="s-field">
              <span>Notes to the customer</span>
              <textarea
                rows={2}
                value={form.notes || ""}
                onChange={set("notes")}
              />
            </label>
            <label className="s-field">
              <span>Internal notes</span>
              <textarea
                rows={2}
                value={form.internalNotes || ""}
                onChange={set("internalNotes")}
                placeholder="Never printed or emailed."
              />
            </label>
          </div>
        </motion.section>
      </motion.div>
    </div>
  );
}

/**
 * Which layout the quotation prints in, and — for the panel layout — the cover's subject and offer
 * snapshot (Q26566: "Transformer rating 1250kVA, 11kV/0.433kV", "VCB rating 11kV, 800A …").
 */
function QuotationFormat({ form, setForm, format, suggested, hasPanelLine }) {
  const cover = form.offerCover || { subject: "", snapshot: [] };
  const setCover = (fn) => setForm((f) => ({ ...f, offerCover: fn({ subject: "", snapshot: [], ...(f.offerCover || {}) }) }));
  const rows = cover.snapshot || [];
  const choose = (v) => setForm((f) => ({ ...f, format: v }));
  return (
    <motion.section className="card s-form__wide qf" variants={riseV}>
      <div className="card__head"><h2>Quotation format</h2></div>
      <div className="card__body">
        <div className="qf__choices" role="radiogroup" aria-label="Quotation format">
          {[
            ["STANDARD", FileText, "Standard", "Cover, about us, commercial offer, terms, technical specifications — the transformer quotation."],
            ["PANEL", LayoutList, "HT / LT panel", "Cover with the offer snapshot, offer summary with terms, and a bill of material for each panel."],
          ].map(([v, Icon, title, text]) => (
            <label key={v} className={`qf__choice${format === v ? " is-on" : ""}`}>
              <input type="radio" name="qformat" value={v} checked={format === v} onChange={() => choose(v)} />
              <Icon size={18} aria-hidden="true" />
              <span><b>{title}{suggested && format === v ? <em className="qf__auto"> · suggested</em> : null}</b><small>{text}</small></span>
            </label>
          ))}
        </div>
        {format === "PANEL" && !hasPanelLine && (
          <p className="s-muted">No line has a cost sheet yet — add an HT / LT panel (or “Price with a panel cost sheet” on a line) to print its bill of material.</p>
        )}
        {format === "PANEL" && (
          <div className="qf__cover">
            <label className="s-field">
              <span>Subject on the cover</span>
              <textarea rows={3} maxLength={300} value={cover.subject || ""} placeholder={"For supply of 1250kVA distribution transformer\nand\n11kV VCB panel with LT ICOG panel"}
                onChange={(e) => setCover((c) => ({ ...c, subject: e.target.value }))} />
            </label>
            <div className="s-field">
              <span>Offer snapshot</span>
              <div className="qf__snap">
                {rows.map((r, i) => (
                  <div key={i} className="qf__snaprow">
                    <input aria-label={`Snapshot ${i + 1} label`} placeholder="e.g. VCB rating" maxLength={60} value={r.label || ""} onChange={(e) => setCover((c) => ({ ...c, snapshot: c.snapshot.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) }))} />
                    <input aria-label={`Snapshot ${i + 1} value`} placeholder="e.g. 11kV, 800A, ICOG VCB" maxLength={120} value={r.value || ""} onChange={(e) => setCover((c) => ({ ...c, snapshot: c.snapshot.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) }))} />
                    <button type="button" className="li__icon li__icon--bad" aria-label={`Remove snapshot ${i + 1}`} onClick={() => setCover((c) => ({ ...c, snapshot: c.snapshot.filter((_, j) => j !== i) }))}><Trash2 size={14} /></button>
                  </div>
                ))}
                {rows.length < 8 && (
                  <button type="button" className="btn btn--ghost btn--sm qf__add" onClick={() => setCover((c) => ({ ...c, snapshot: [...(c.snapshot || []), { label: "", value: "" }] }))}>
                    <Plus size={13} /> Add a row
                  </button>
                )}
              </div>
              <small className="s-muted">Left empty, the cover lists each line and its quantity.</small>
            </div>
          </div>
        )}
      </div>
    </motion.section>
  );
}

/** Turns a saved document back into editable form state. */
function normalise(doc) {
  const base = {
    customer: "",
    lead: "",
    currency: "INR",
    placeOfSupply: "",
    validUntil: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10),
    deliveryDate: "",
    lines: [],
    freightCharges: 0,
    packingCharges: 0,
    otherCharges: 0,
    paymentTerms: "",
    deliveryTerms: "",
    notes: "",
    internalNotes: "",
  };
  if (!doc) return base;

  const asDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
  return {
    ...base,
    ...doc,
    customer: doc.customer?._id || doc.customer || "",
    lead: doc.lead?._id || doc.lead || "",
    /* A new document started from a lead carries only { lead }: keep the 30-day default then. */
    validUntil: doc.validUntil ? asDate(doc.validUntil) : base.validUntil,
    deliveryDate: asDate(doc.deliveryDate),
    lines: (doc.lines || []).length
      ? doc.lines.map((l) => ({
          ...l,
          key: l._id || Math.random().toString(36).slice(2),
          item: l.item?._id || l.item || "",
          uom: l.uom?._id || l.uom || "",
          uomCode: l.uom?.code || l.uomCode || "",
        }))
      : [],
  };
}
