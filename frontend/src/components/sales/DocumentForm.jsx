import { useState, useEffect, useMemo, useRef } from "react";
import { salesApi, fetchReference } from "../../api/salesApi.js";
import { money, Skeleton, ErrorNote } from "./primitives.jsx";
import ProductPicker from "../ProductPicker.jsx";
import { api } from "../../api/client.js";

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
      setTemplates(Array.isArray(t.data) ? t.data : []);
    });
  }, []);

  /* ------------------------------ Live preview ------------------------------ */

  const totals = useMemo(() => {
    let subTotal = 0,
      discountTotal = 0,
      taxTotal = 0;
    for (const line of form.lines) {
      const gross = (Number(line.quantity) || 0) * (Number(line.rate) || 0);
      const discount = (gross * (Number(line.discountPercent) || 0)) / 100;
      const net = gross - discount;
      subTotal += gross;
      discountTotal += discount;
      taxTotal += (net * (Number(line.taxRate) || 0)) / 100;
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

  /* `picked` is the product object when it comes from the product picker, which
     can return a product that is not in the first page of `items`. */
  const setLine = (key, field, value, picked) =>
    setForm((f) => ({
      ...f,
      lines: f.lines.map((l) => {
        if (l.key !== key) return l;
        let next = { ...l, [field]: value };
        // Picking a catalogue item fills what the catalogue knows and leaves the rest editable.
        if (field === "item") {
          const item = picked || items.find((i) => i._id === value);
          /* A different product replaces what the previous one filled in. */
          if (item && String(l.item || "") !== String(value)) {
            next = { ...next, description: "", specifications: "", hsnCode: "", rate: 0, costingRequest: undefined, costingNumber: undefined, costingFloor: undefined };
          }
          if (item) {
            /* The Product Master's own field names. `hsnSac` and
               `sellingPrice` are what the master stores; the older
               `hsnCode`/`standardRate` fallbacks stay for any picker still
               serving the legacy shape. */
            next.productCode = item.sku;
            next.description = next.description || item.description || item.name;
            next.specifications = next.specifications || item.specifications || "";
            next.hsnCode = next.hsnCode || item.hsnSac || item.hsnCode || "";
            next.uom = next.uom || item.uom?._id || item.uom || "";
            if (!Number(next.rate))
              next.rate = item.sellingPrice || item.standardRate || item.sellingRate || 0;
            if (item.tax?.rate != null) next.taxRate = item.tax.rate;
            else if (item.taxRate != null) next.taxRate = item.taxRate;
          }
        }
        return next;
      }),
    }));

  const addLine = () =>
    setForm((f) => ({ ...f, lines: [...f.lines, blankLine()] }));
  const removeLine = (key) =>
    setForm((f) => ({
      ...f,
      lines:
        f.lines.length > 1 ? f.lines.filter((l) => l.key !== key) : f.lines,
    }));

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
      const payload = {
        ...form,
        lines: form.lines
          .filter((l) => l.item || l.description)
          .map(({ key, _id, item, uom, ...rest }) => ({
            ...rest,
            ...(item ? { item } : {}),
            ...(uom ? { uom } : {}),
          })),
      };
      if (!payload.customer) throw new Error("Choose a customer.");
      if (!payload.lines.length) throw new Error("Add at least one line item.");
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

      <div className="s-form__grid">
        <section className="card">
          <div className="card__head">
            <h2>Header</h2>
          </div>
          <div className="card__body">
            <div className="s-field__row">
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
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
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
                  onChange={set("placeOfSupply")}
                >
                  <option value="">Choose a state</option>
                  {GST_STATES.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {extraHeaderFields?.({ form, set, setForm })}
          </div>
        </section>

        <section className="card s-form__wide">
          <div className="card__head">
            <h2>Line items</h2>
            <button className="btn btn--ghost btn--sm" onClick={addLine}>
              Add line
            </button>
          </div>
          <div className="card__body card__body--flush">
            <table className="s-table s-table--edit">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Description</th>
                  <th>HSN</th>
                  <th className="right">Qty</th>
                  <th className="right">Rate</th>
                  <th className="right">Disc %</th>
                  <th className="right">GST %</th>
                  <th className="right">Amount</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {form.lines.map((line) => {
                  const gross =
                    (Number(line.quantity) || 0) * (Number(line.rate) || 0);
                  const net =
                    gross - (gross * (Number(line.discountPercent) || 0)) / 100;
                  const total = net + (net * (Number(line.taxRate) || 0)) / 100;
                  return (
                    <tr key={line.key}>
                      <td>
                        {/* Filters in the order of the NEMR product list:
                            group → product → rating → voltage → winding → construction. */}
                        <ProductPicker
                          value={(() => {
                            const it = items.find((i) => i._id === (line.item?._id || line.item));
                            if (it) return `${it.sku} — ${it.name}`;
                            return line.productCode ? `${line.productCode}${line.productName ? ` — ${line.productName}` : ""}` : "";
                          })()}
                          label={items.length ? "Choose a product…" : "Choose a product… (none quotable yet — check the Product Master)"}
                          onPick={(p) => {
                            if (!items.some((i) => i._id === p._id)) setItems((xs) => [...xs, p]);
                            setLine(line.key, "item", p._id, p);
                          }}
                        />
                        {/* The price the costing desk sent for this product (Costing & pricing). */}
                        <LineCosting
                          line={line}
                          customer={form.customer}
                          onApply={(o) => setForm((f) => ({
                            ...f,
                            lines: f.lines.map((l) => (l.key === line.key
                              ? { ...l, rate: o.unitPrice, costingRequest: o._id, costingNumber: o.number, costingFloor: o.minimumPrice }
                              : l)),
                          }))}
                        />
                      </td>
                      <td>
                        <input
                          value={line.description || ""}
                          onChange={(e) =>
                            setLine(line.key, "description", e.target.value)
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="mono"
                          size={8}
                          value={line.hsnCode || ""}
                          onChange={(e) =>
                            setLine(line.key, "hsnCode", e.target.value)
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="right"
                          type="number"
                          step="any"
                          value={line.quantity}
                          onChange={(e) =>
                            setLine(line.key, "quantity", e.target.value)
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="right"
                          type="number"
                          step="any"
                          value={line.rate}
                          onChange={(e) =>
                            setLine(line.key, "rate", e.target.value)
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="right"
                          type="number"
                          step="any"
                          value={line.discountPercent || 0}
                          onChange={(e) =>
                            setLine(line.key, "discountPercent", e.target.value)
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="right"
                          type="number"
                          step="any"
                          value={line.taxRate ?? 18}
                          onChange={(e) =>
                            setLine(line.key, "taxRate", e.target.value)
                          }
                        />
                      </td>
                      <td className="right num">
                        {money(total, form.currency)}
                      </td>
                      <td>
                        <button
                          className="btn btn--ghost btn--sm"
                          onClick={() => removeLine(line.key)}
                          title="Remove line"
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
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
        </section>

        <section className="card">
          <div className="card__head">
            <h2>Terms</h2>
          </div>
          <div className="card__body">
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
        </section>
      </div>
    </div>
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
    lines: [blankLine()],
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
    validUntil: asDate(doc.validUntil),
    deliveryDate: asDate(doc.deliveryDate),
    lines: (doc.lines || []).length
      ? doc.lines.map((l) => ({
          ...l,
          key: l._id || Math.random().toString(36).slice(2),
          item: l.item?._id || l.item || "",
          uom: l.uom?._id || l.uom || "",
        }))
      : [blankLine()],
  };
}

/**
 * Under a quotation line's product: the costings sent to sales for it (this
 * customer's first), one click to quote at the recommended price, a warning
 * when the rate is under the floor, and a link to ask for a new costing.
 */
function LineCosting({ line, customer, onApply }) {
  const [open, setOpen] = useState(false);
  const [offers, setOffers] = useState(null);
  const item = line.item?._id || line.item;
  if (!item) return null;
  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next) {
      try {
        const res = await api.get("/costing/offers", { params: { product: item, customer: customer || undefined } });
        setOffers(res.data?.data ?? res.data ?? []);
      } catch { setOffers([]); }
    }
  };
  const below = line.costingFloor != null && Number(line.rate) * (1 - (Number(line.discountPercent) || 0) / 100) < line.costingFloor;
  const requestUrl = `/costing/requests?new=1&product=${item}&productLabel=${encodeURIComponent(line.productCode || "")}&qty=${line.quantity || 1}${customer ? `&customer=${customer}` : ""}`;
  return (
    <div style={{ position: "relative" }}>
      {line.costingNumber && <span className="cl-tag" title="Priced from this costing">{line.costingNumber}</span>}
      {below && <div className="cr-late" style={{ fontSize: 11 }}>Below the costing floor</div>}
      <button type="button" className="cl-link" onClick={toggle}>{open ? "Close" : "Costing"}</button>
      {open && (
        <div className="cl-pop">
          {offers == null && <div className="muted">Loading…</div>}
          {offers?.length === 0 && <div className="muted">No costing has been sent for this product yet.</div>}
          {offers?.map((o) => (
            <button key={`${o._id}${o.version}`} type="button" className="cl-offer" disabled={o.expired} onClick={() => { onApply(o); setOpen(false); }}>
              <strong>{o.number}</strong> v{o.version} · ₹{Number(o.unitPrice).toLocaleString("en-IN")} <span className="muted">(floor ₹{Number(o.minimumPrice).toLocaleString("en-IN")})</span>
              <div className="muted">{o.quantity} unit(s){o.customerName ? ` · ${o.customerName}` : ""}{o.forThisCustomer ? " · this customer" : ""}{o.validUntil ? ` · valid till ${new Date(o.validUntil).toLocaleDateString("en-IN")}` : ""}{o.expired ? " · expired" : ""}</div>
            </button>
          ))}
          <a className="cl-link" href={requestUrl} target="_blank" rel="noreferrer">Ask the costing desk for a new costing →</a>
        </div>
      )}
    </div>
  );
}
