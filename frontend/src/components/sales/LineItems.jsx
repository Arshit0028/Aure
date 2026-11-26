import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Plus, Pencil, Trash2, Copy, X, PackageSearch, AlertTriangle, Tag, Calculator } from "lucide-react";
import ProductPicker from "../ProductPicker.jsx";
import { api } from "../../api/client.js";
import { money } from "./primitives.jsx";
import { spring, tween, riseV } from "../../theme/motion.js";
import PanelSheetDialog from "./PanelSheetDialog.jsx";
import { isPanelProduct, newPanel, panelCalc, priceLine } from "../../lib/panelPricing.js";
import "../../styles/line-items.css";

/* Suggestions only — the salesperson may write any voltage ratio (round 105). */
const VOLTAGE_SUGGESTIONS = ["11/0.433 kV", "11/0.415 kV", "22/0.433 kV", "33/0.433 kV", "33/11 kV", "11/3.3 kV", "11/6.6 kV", "33/6.6 kV", "11/11 kV", "0.415/0.415 kV", "11kV/√3 / 110V/√3"];

/**
 * The priced lines of a quotation, proforma or order.
 *
 * A line is added in two steps: pick the product (the Product Master picker,
 * filtered the way the NEMR list is organised), then a form opens with
 * everything about that line — description, specification, quantity, rate
 * (with the product's list price and the costings sent for it one click
 * away), discount, GST, HSN — and its totals worked out as you type. The list
 * then shows each line in full instead of a row of cramped inputs.
 *
 * Figures here are a preview; the server recomputes every line on save.
 */

const num = (v) => (v === "" || v == null ? 0 : Number(v) || 0);
export const lineFigures = (l) => {
  const gross = num(l.quantity) * num(l.rate);
  const discount = (gross * num(l.discountPercent)) / 100;
  const taxable = gross - discount;
  const tax = (taxable * num(l.taxRate)) / 100;
  return { gross, discount, taxable, tax, total: taxable + tax };
};
const newKey = () => Math.random().toString(36).slice(2);
const KIND_WORD = { QUOTATION: "quotation", PROFORMA: "proforma", ORDER: "order" };

/* Phone width: the line form rises from the bottom instead of sliding in from the side. */
function usePhone() {
  const q = "(max-width: 640px)";
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && window.matchMedia?.(q).matches);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return undefined;
    const on = () => setPhone(m.matches);
    m.addEventListener?.("change", on);
    return () => m.removeEventListener?.("change", on);
  }, []);
  return phone;
}

export default function LineItems({ kind = "QUOTATION", lines, onChange, currency = "INR", customer, catalog = [], onCatalogAdd }) {
  /* editing: { key: string | null (new), draft, product } */
  const [editing, setEditing] = useState(null);
  /* picking: "new" (adding a line) | "change" (another product for the line being edited) | null */
  const [picking, setPicking] = useState(null);
  const real = lines.filter((l) => l.item || l.description);
  const total = useMemo(() => real.reduce((s, l) => s + lineFigures(l).total, 0), [real]);
  const labelOf = (l) => {
    const it = catalog.find((i) => String(i._id) === String(l.item?._id || l.item));
    return { code: it?.sku || l.productCode || "", name: it?.name || l.productName || "" };
  };

  const fromProduct = (p, base = {}) => ({
    ...base,
    item: p._id,
    productCode: p.sku,
    productName: p.name,
    description: p.description || p.name || "",
    specifications: p.specifications || Object.values(p.specs || {}).join(" · ") || "",
    hsnCode: p.hsnSac || p.hsnCode || "",
    uom: p.uom?._id || p.uom || "",
    uomCode: p.uom?.code || base.uomCode || "",
    rate: p.sellingPrice || p.standardRate || 0,
    taxRate: p.tax?.rate ?? p.taxRate ?? base.taxRate ?? 18,
    costingRequest: undefined, costingNumber: undefined, costingFloor: undefined,
    /* An HT / LT panel (groups C, D) is priced with its cost sheet: the line opens with one. */
    ...(kind === "QUOTATION" && (base.panel || isPanelProduct(p)) ? { panel: base.panel || newPanel(p.name || "") } : {}),
  });

  const onPicked = (p) => {
    onCatalogAdd?.(p);
    if (picking === "change" && editing) {
      setEditing({ ...editing, product: p, draft: fromProduct(p, { ...editing.draft, discountPercent: editing.draft.discountPercent, quantity: editing.draft.quantity }) });
    } else {
      const draft = fromProduct(p, { key: newKey(), quantity: 1, discountPercent: 0, taxRate: 18, remarks: "" });
      /* A new panel line goes straight to its cost sheet: that is where its price comes from. */
      setEditing({ key: null, product: p, draft: draft.panel ? priceLine(draft) : draft, openSheet: Boolean(draft.panel) });
    }
    setPicking(null);
  };

  const save = (draft, { another } = {}) => {
    const clean = priceLine({ ...draft, quantity: num(draft.quantity), rate: num(draft.rate), discountPercent: num(draft.discountPercent), taxRate: num(draft.taxRate) });
    const kept = lines.filter((l) => l.item || l.description);
    const next = editing.key ? kept.map((l) => (l.key === editing.key ? clean : l)) : [...kept, clean];
    onChange(next.length ? next : []);
    setEditing(null);
    if (another) setPicking("new");
  };
  const remove = (key) => onChange(lines.filter((l) => l.key !== key));
  const duplicate = (l) => onChange([...lines, { ...l, key: newKey(), _id: undefined }]);
  const edit = (l) => setEditing({ key: l.key, product: catalog.find((i) => String(i._id) === String(l.item?._id || l.item)) || null, draft: { ...l } });

  return (
    <motion.section className="card s-form__wide li" variants={riseV}>
      <div className="card__head li__head">
        <h2>
          Line items {real.length > 0 && <span className="li__count">{real.length}</span>}
        </h2>
        {real.length > 0 && <span className="li__sum num">{money(total, currency)} <small>incl. GST</small></span>}
        <motion.button type="button" className="btn btn--primary btn--sm li__add" onClick={() => setPicking("new")} whileTap={{ scale: 0.97 }}>
          <Plus size={14} /> Add product
        </motion.button>
      </div>

      <div className="card__body li__body">
        {real.length === 0 ? (
          <motion.button
            type="button"
            className="li__empty"
            onClick={() => setPicking("new")}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            whileHover={{ y: -1 }}
          >
            <PackageSearch size={22} aria-hidden="true" />
            <strong>Add the first product</strong>
            <span>Pick it from the Product Master, then fill in the description, price and tax for this {KIND_WORD[kind] || "document"}.</span>
          </motion.button>
        ) : (
          <>
            <div className="li__cols" aria-hidden="true">
              <span>#</span><span>Product &amp; description</span><span className="r">Qty × rate</span><span className="r">Disc</span><span className="r">GST</span><span className="r">Amount</span><span />
            </div>
            <motion.ol className="li__list" layout>
              <AnimatePresence initial={false}>
                {real.map((l, i) => {
                  const f = lineFigures(l);
                  const { code, name } = labelOf(l);
                  const below = l.costingFloor != null && num(l.rate) * (1 - num(l.discountPercent) / 100) < l.costingFloor;
                  return (
                    <motion.li
                      key={l.key}
                      className="li__row"
                      layout
                      initial={{ opacity: 0, y: 10, scale: 0.98 }}
                      animate={{ opacity: 1, y: 0, scale: 1, transition: spring.panel }}
                      exit={{ opacity: 0, x: -24, transition: tween.exit }}
                    >
                      <span className="li__no">{i + 1}</span>
                      <button type="button" className="li__main" onClick={() => edit(l)} title="Edit this line">
                        <span className="li__name">{name || l.description || "Line"}{code && <span className="li__code mono">{code}</span>}</span>
                        {l.description && l.description !== name && <span className="li__desc">{l.description}</span>}
                        {l.specifications && <span className="li__spec">{l.specifications}</span>}
                        <span className="li__tags">
                          {l.voltageRatio && <span className="li__tag">Voltage ratio {l.voltageRatio}</span>}
                          {l.hsnCode && <span className="li__tag mono">HSN {l.hsnCode}</span>}
                          {l.costingNumber && <span className="li__tag li__tag--info"><Tag size={11} /> {l.costingNumber}</span>}
                          {l.panel?.sheet && (() => {
                            const c = panelCalc(l.panel, l.quantity);
                            const calc = c?.calculatedRate ?? l.panel.calculatedRate ?? 0;
                            const diff = num(l.rate) - calc;
                            return (
                              <span className={`li__tag ${Math.abs(diff) < 0.005 ? "li__tag--info" : diff > 0 ? "li__tag--info" : "li__tag--warn"}`} title="Price calculated by the panel cost sheet (the costing workbook's formulas)">
                                <Calculator size={11} /> Cost sheet {money(calc, currency)}{Math.abs(diff) >= 0.005 ? ` · quoted ${diff > 0 ? "+" : "−"}${money(Math.abs(diff), currency)}` : ""}
                              </span>
                            );
                          })()}
                          {!num(l.rate) && <span className="li__tag li__tag--warn">no price</span>}
                          {!l.item && (
                            <span
                              className="li__tag li__tag--bad"
                              title="The product this line was quoted from is no longer on the Product Master."
                            >
                              <AlertTriangle size={11} /> product not on the master
                              {l.productCode ? ` — relinks to ${l.productCode} when it is back, or pick another` : " — pick the product again"}
                            </span>
                          )}
                          {below && <span className="li__tag li__tag--bad"><AlertTriangle size={11} /> below costing floor</span>}
                        </span>
                      </button>
                      <span className="li__qty r num"><b>{num(l.quantity).toLocaleString("en-IN")}</b>{l.uomCode ? ` ${l.uomCode}` : ""} × {money(num(l.rate), currency)}</span>
                      <span className="li__disc r num">{num(l.discountPercent) ? `${num(l.discountPercent)}%` : "—"}</span>
                      <span className="li__gst r num">{num(l.taxRate)}%</span>
                      <span className="li__amt r num">
                        <b>{money(f.total, currency)}</b>
                        <small>{money(f.taxable, currency)} + GST</small>
                      </span>
                      <span className="li__acts">
                        <button type="button" className="li__icon" onClick={() => edit(l)} aria-label={`Edit line ${i + 1}`}><Pencil size={14} /></button>
                        <button type="button" className="li__icon" onClick={() => duplicate(l)} aria-label={`Duplicate line ${i + 1}`}><Copy size={14} /></button>
                        <button type="button" className="li__icon li__icon--bad" onClick={() => remove(l.key)} aria-label={`Remove line ${i + 1}`}><Trash2 size={14} /></button>
                      </span>
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </motion.ol>
          </>
        )}
      </div>

      {/* The picker, opened by "Add product" (or "Change" inside the form), with no trigger of its own. */}
      {picking && (
        <ProductPicker trigger={false} autoOpen onPick={onPicked} onClose={() => setPicking(null)} heading={picking === "change" ? "Choose another product" : "Add a product"} />
      )}

      <LineSheet
        open={Boolean(editing) && !picking}
        editing={editing}
        kind={kind}
        currency={currency}
        customer={customer}
        onClose={() => setEditing(null)}
        onChangeProduct={() => setPicking("change")}
        onSave={save}
      />
    </motion.section>
  );
}

/* ------------------------------------------------------------------------ *
 * The line form: a side sheet on a desk, a bottom sheet on a phone.
 * ------------------------------------------------------------------------ */

function LineSheet({ open, editing, kind, currency, customer, onClose, onChangeProduct, onSave }) {
  const [draft, setDraft] = useState(null);
  const [offers, setOffers] = useState(null);
  const [touched, setTouched] = useState(false);
  const first = useRef(null);
  const phone = usePhone();
  const product = editing?.product;
  const itemId = draft?.item?._id || draft?.item;
  /* The panel cost sheet dialog (HT / LT lines). Escape closes it first, not the line form. */
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetOpenRef = useRef(false);
  sheetOpenRef.current = sheetOpen;

  useEffect(() => { if (editing) { setDraft({ ...editing.draft }); setTouched(false); setSheetOpen(Boolean(editing.openSheet)); } }, [editing]);

  /* Costings the costing desk sent for this product (this customer's first). */
  useEffect(() => {
    if (!open || !itemId) { setOffers(null); return undefined; }
    let live = true;
    api.get("/costing/offers", { params: { product: itemId, customer: customer || undefined } })
      .then((res) => { if (live) setOffers(res.data?.data ?? res.data ?? []); })
      .catch(() => { if (live) setOffers([]); });
    return () => { live = false; };
  }, [open, itemId, customer]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape" && !sheetOpenRef.current) onClose(); };
    window.addEventListener("keydown", onKey);
    const t = setTimeout(() => first.current?.focus(), 220);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); clearTimeout(t); document.body.style.overflow = prev; };
  }, [open, onClose]);

  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const f = draft ? lineFigures(draft) : null;
  const calc = draft?.panel?.sheet ? panelCalc(draft.panel, draft.quantity) : null;
  const calcRate = calc?.calculatedRate ?? 0;
  const following = Boolean(draft?.panel) && draft.panel.followCalculated !== false;
  /* Typing a rate on a panel line quotes that rate; the calculated one stays beside it. */
  const setRate = (e) => {
    const v = e.target.value;
    setDraft((d) => (d.panel ? { ...d, rate: v, panel: { ...d.panel, followCalculated: num(v) === calcRate } } : { ...d, rate: v }));
  };
  const applySheet = (panel) => { setDraft((d) => priceLine({ ...d, panel })); setSheetOpen(false); };
  const errors = draft ? {
    description: !String(draft.description || "").trim() ? "Describe what is being quoted." : null,
    quantity: !(num(draft.quantity) > 0) ? "Quantity must be more than zero." : null,
    rate: num(draft.rate) < 0 ? "Rate cannot be negative." : null,
    discountPercent: num(draft.discountPercent) < 0 || num(draft.discountPercent) > 100 ? "Between 0 and 100." : null,
    taxRate: num(draft.taxRate) < 0 || num(draft.taxRate) > 100 ? "Between 0 and 100." : null,
  } : {};
  const invalid = Object.values(errors).some(Boolean);
  const below = draft && draft.costingFloor != null && num(draft.rate) * (1 - num(draft.discountPercent) / 100) < draft.costingFloor;
  const listPrice = product?.sellingPrice || 0;
  const submit = (another) => { setTouched(true); if (!invalid) onSave(draft, { another }); };
  const word = KIND_WORD[kind] || "document";

  return (
    <AnimatePresence>
      {open && draft && (
        <>
          <motion.div className="li-scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <motion.aside
            className="li-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={editing.key ? "Edit line" : "Add a line"}
            initial="hidden" animate="shown" exit="hidden"
            variants={{
              hidden: phone ? { y: "100%", opacity: 0.6 } : { x: "100%", opacity: 0.6 },
              shown: { x: 0, y: 0, opacity: 1, transition: spring.panel },
            }}
          >
            <header className="li-sheet__head">
              <div>
                <span className="li-sheet__eyebrow">{editing.key ? "Edit line" : `Add to the ${word}`}</span>
                <h3>{draft.productName || product?.name || draft.description || "Line"}</h3>
                {(draft.productCode || product?.sku) && <span className="mono li-sheet__code">{draft.productCode || product?.sku}</span>}
              </div>
              <button type="button" className="li__icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
            </header>

            <form className="li-sheet__body" onSubmit={(e) => { e.preventDefault(); submit(false); }}>
              <motion.div className="li-prod" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0, transition: { delay: 0.05 } }}>
                <div className="li-prod__facts">
                  {Object.entries(product?.specs || {}).slice(0, 6).map(([k, v]) => <span key={k} className="li__tag">{v}</span>)}
                  <span className="li__tag">{listPrice ? `List ${money(listPrice, currency)}` : "No list price"}</span>
                  {draft.uomCode && <span className="li__tag">per {draft.uomCode}</span>}
                </div>
                <button type="button" className="btn btn--ghost btn--sm" onClick={onChangeProduct}>Change product</button>
              </motion.div>

              <label className="s-field">
                <span>Description *</span>
                <textarea ref={first} rows={3} value={draft.description || ""} onChange={set("description")} aria-invalid={touched && !!errors.description} />
                {touched && errors.description && <small className="li-err">{errors.description}</small>}
              </label>
              {/* The voltage ratio of this line (round 105): typed by the salesperson, any value — the
                  product no longer carries one. The list only suggests; anything may be written. */}
              <label className="s-field">
                <span>Voltage ratio</span>
                <input list="li-voltage-ratios" value={draft.voltageRatio || ""} maxLength={80} onChange={set("voltageRatio")} placeholder="e.g. 11/0.433 kV" autoComplete="off" />
                <datalist id="li-voltage-ratios">
                  {VOLTAGE_SUGGESTIONS.map((v) => <option key={v} value={v} />)}
                </datalist>
              </label>
              <label className="s-field">
                <span>Specification</span>
                <textarea rows={3} value={draft.specifications || ""} onChange={set("specifications")} placeholder="Rating, winding, construction…" />
              </label>

              <div className="li-grid">
                <label className="s-field">
                  <span>Quantity *{draft.uomCode ? ` (${draft.uomCode})` : ""}</span>
                  <input type="number" inputMode="decimal" min="0" step="any" value={draft.quantity} onChange={set("quantity")} aria-invalid={touched && !!errors.quantity} />
                  {touched && errors.quantity && <small className="li-err">{errors.quantity}</small>}
                </label>
                <label className="s-field">
                  <span>Rate ({currency}) *{draft.panel ? (following ? " · calculated" : " · quoted") : ""}</span>
                  <input type="number" inputMode="decimal" min="0" step="any" value={draft.rate} onChange={setRate} aria-invalid={touched && !!errors.rate} />
                  {touched && errors.rate && <small className="li-err">{errors.rate}</small>}
                </label>
              </div>

              {draft.panel ? (
                <div className="li-panel" aria-label="Panel cost sheet">
                  <div className="li-panel__row">
                    <span><Calculator size={14} aria-hidden="true" /> Calculated by the cost sheet</span>
                    <b className="num">{money(calcRate, currency)}</b>
                  </div>
                  {calc?.result && (
                    <div className="li-panel__facts">
                      <span>Raw material {money(calc.result.rmCost, currency)}</span>
                      <span>Labour {money(calc.result.labour, currency)}</span>
                      <span>Cost {money(calc.result.unitCost, currency)}</span>
                      <span>Margin {calc.markupPct}% · rounded up to {calc.roundTo ? money(calc.roundTo, currency) : "the paisa"}</span>
                      {calc.result.warnings.length > 0 && <span className="li-panel__dev li-panel__dev--down"><AlertTriangle size={11} /> {calc.result.warnings.length} to check in the sheet</span>}
                    </div>
                  )}
                  {calc?.error && <div className="li-warn" role="alert"><AlertTriangle size={14} /> {calc.error}</div>}
                  {!following && (
                    <span className={`li-panel__dev ${num(draft.rate) >= calcRate ? "li-panel__dev--up" : "li-panel__dev--down"}`}>
                      Quoted {money(num(draft.rate), currency)} — {num(draft.rate) >= calcRate ? "+" : "−"}{money(Math.abs(num(draft.rate) - calcRate), currency)}{calcRate > 0 ? ` (${(((num(draft.rate) - calcRate) / calcRate) * 100).toFixed(2)}%)` : ""} against the sheet
                    </span>
                  )}
                  <div className="li-panel__row">
                    <button type="button" className="btn btn--primary btn--sm" onClick={() => setSheetOpen(true)}><Calculator size={13} /> Open the cost sheet</button>
                    {!following && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDraft((d) => priceLine({ ...d, panel: { ...d.panel, followCalculated: true } }))}>Quote the calculated price</button>}
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => { if (window.confirm("Remove this line's cost sheet? The rate stays as typed.")) setDraft((d) => { const { panel: _p, ...rest } = d; return rest; }); }}>Remove the sheet</button>
                  </div>
                </div>
              ) : kind === "QUOTATION" && !/transformer/i.test(String(product?.group || product?.category || "")) && (
                <button type="button" className="btn btn--ghost btn--sm li-panel__add" onClick={() => { setDraft((d) => priceLine({ ...d, panel: newPanel(d.productName || product?.name || "") })); setSheetOpen(true); }}>
                  <Calculator size={13} /> Price with a panel cost sheet
                </button>
              )}

              {!draft.panel && (listPrice > 0 || (offers && offers.length > 0)) && (
                <div className="li-prices" aria-label="Prices to use">
                  {listPrice > 0 && (
                    <button type="button" className={`li-price${num(draft.rate) === listPrice && !draft.costingNumber ? " is-on" : ""}`} onClick={() => setDraft((d) => ({ ...d, rate: listPrice, costingRequest: undefined, costingNumber: undefined, costingFloor: undefined }))}>
                      <span>List price</span><b>{money(listPrice, currency)}</b>
                    </button>
                  )}
                  {(offers || []).map((o) => (
                    <button
                      key={`${o._id}${o.version}`}
                      type="button"
                      disabled={o.expired}
                      className={`li-price${draft.costingNumber === o.number ? " is-on" : ""}`}
                      onClick={() => setDraft((d) => ({ ...d, rate: o.unitPrice, costingRequest: o._id, costingNumber: o.number, costingFloor: o.minimumPrice }))}
                      title={`Floor ${money(o.minimumPrice, currency)}${o.validUntil ? ` · valid till ${new Date(o.validUntil).toLocaleDateString("en-IN")}` : ""}`}
                    >
                      <span>{o.number} v{o.version}{o.forThisCustomer ? " · this customer" : ""}{o.expired ? " · expired" : ""}</span>
                      <b>{money(o.unitPrice, currency)}</b>
                    </button>
                  ))}
                </div>
              )}
              {!draft.panel && offers && offers.length === 0 && !listPrice && (
                <p className="s-muted li-hint">No list price and no costing for this product yet — type the rate, or <a href={`/sales/costing-requests?new=1&product=${itemId}&qty=${draft.quantity || 1}${customer ? `&customer=${customer}` : ""}`} target="_blank" rel="noreferrer">ask the costing desk</a>.</p>
              )}

              <div className="li-grid li-grid--3">
                <label className="s-field">
                  <span>Discount %</span>
                  <input type="number" inputMode="decimal" min="0" max="100" step="any" value={draft.discountPercent} onChange={set("discountPercent")} aria-invalid={touched && !!errors.discountPercent} />
                  {touched && errors.discountPercent && <small className="li-err">{errors.discountPercent}</small>}
                </label>
                <label className="s-field">
                  <span>GST %</span>
                  <select value={String(num(draft.taxRate))} onChange={set("taxRate")}>
                    {[...new Set([0, 5, 12, 18, 28, num(draft.taxRate)])].sort((a, b) => a - b).map((r) => <option key={r} value={r}>{r}%</option>)}
                  </select>
                </label>
                <label className="s-field">
                  <span>HSN / SAC</span>
                  <input className="mono" value={draft.hsnCode || ""} onChange={set("hsnCode")} />
                </label>
              </div>

              <label className="s-field">
                <span>Line note</span>
                <input value={draft.remarks || ""} onChange={set("remarks")} placeholder="Optional" />
              </label>

              <motion.dl className="li-figs" layout>
                <dt>Gross</dt><dd className="num">{money(f.gross, currency)}</dd>
                {f.discount > 0 && (<><dt>Discount {num(draft.discountPercent)}%</dt><dd className="num">− {money(f.discount, currency)}</dd></>)}
                <dt>Taxable</dt><dd className="num">{money(f.taxable, currency)}</dd>
                <dt>GST {num(draft.taxRate)}%</dt><dd className="num">{money(f.tax, currency)}</dd>
                <dt className="li-figs__total">Line total</dt>
                <dd className="num li-figs__total">
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span key={Math.round(f.total * 100)} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }} transition={{ duration: 0.16 }}>
                      {money(f.total, currency)}
                    </motion.span>
                  </AnimatePresence>
                </dd>
              </motion.dl>
              {below && <div className="li-warn" role="alert"><AlertTriangle size={14} /> Below the costing floor ({money(draft.costingFloor, currency)} per unit after discount).</div>}
              {!num(draft.rate) && !touched && <div className="li-note">No price yet — this line will be quoted at {money(0, currency)} unless you enter a rate.</div>}
            </form>

            <PanelSheetDialog
              open={sheetOpen && Boolean(draft.panel)}
              line={draft}
              uom={draft.uomCode}
              currency={currency}
              onClose={() => setSheetOpen(false)}
              onApply={applySheet}
            />

            <footer className="li-sheet__foot">
              <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
              {!editing.key && <button type="button" className="btn btn--ghost" onClick={() => submit(true)}>Add &amp; next product</button>}
              <motion.button type="button" className="btn btn--primary" onClick={() => submit(false)} whileTap={{ scale: 0.97 }}>
                {editing.key ? "Update line" : `Add to ${word}`}
              </motion.button>
            </footer>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
