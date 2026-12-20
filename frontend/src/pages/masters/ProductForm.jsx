import { isWorkspaceCode } from "../../lib/plantCodes.js";
import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { get, post, patch, getWorkingPlant } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/* Groups and products of the NEMR product list (suggestions; any value is accepted). */
const NEMR_GROUPS = ["Transformer", "Compact Sub-Station", "MV (HT) Panel", "LV (LT) Panel", "Bus Duct", "Medical Equipment"];
const NEMR_PRODUCTS = {
  "Transformer": ["Power Transformer", "Distribution Transformer", "Inverter Duty Transformer", "Furnace Duty Transformer", "Servo Stabiliser"],
  "Compact Sub-Station": ["Compact Sub-Station", "Portable Sub-Station"],
  "MV (HT) Panel": ["C&R Panels for Substation upto 220kV", "33kV MV Panel", "11kV MV Panel", "33kV Kiosk", "11kV Kiosk", "11kV LBS Panel", "Metering Cubicle"],
  "LV (LT) Panel": ["Main LT Panel", "DG Sync. Panel", "DG AMF Panel", "PCC Panel", "MCC Panel", "Lighting Control Panel", "Fire Protection Panel", "Distribution Panel", "Bay Marshalling Kiosk", "Junction Boxes", "800V Solar DB Panels"],
  "Bus Duct": ["Air Insulated Busduct", "Sandwich Type Busduct"],
};
import { Modal, Field, TextInput, TextArea, Select } from "../../components/primitives.jsx";
import UnitChangeDialog from "../../components/UnitChangeDialog.jsx";
import { floorOfGroup } from "../../lib/shopfloorGroup.js";

/**
 * Adding and editing a product.
 *
 * One form for both, because the fields are the same and two forms means two
 * places to add the next field — and one of them gets missed.
 *
 * ── On the two flags ──────────────────────────────────────────────────────
 *
 * `isSaleable` and `isManufactured` are the first things on the form rather
 * than buried at the bottom, because they decide what the rest of the record is
 * for. A product nobody marked saleable is invisible to Sales no matter how
 * carefully its specification is written, and that is the single most common
 * way a new product ends up "not working".
 *
 * They default to off for a new product. Defaulting them on would mean every
 * raw material created by an import becomes quotable, which is the hole the
 * saleability rule exists to close.
 */

const TYPES = ["RAW", "WIP", "FG", "CONSUMABLE", "SPARE", "ASSET", "SERVICE"];
const STATUSES = ["DRAFT", "ACTIVE", "DISCONTINUED", "OBSOLETE"];

const EMPTY = {
  sku: "",
  name: "",
  type: "FG",
  category: "",
  subCategory: "",
  description: "",
  specifications: "",
  specSheet: [],
  uom: "",
  tax: "",
  hsnSac: "",
  sellingPrice: "",
  isSaleable: false,
  isManufactured: false,
  productStatus: "DRAFT",
};

export default function ProductForm({ product, onClose, onSaved }) {
  const {user} = useAuth();
  const national = user?.plants?.some(p=>isWorkspaceCode(p.code) && String(p._id)===getWorkingPlant());
  const productGroups = national ? [...NEMR_GROUPS,"SS","Clean Room"] : NEMR_GROUPS;
  const toast = useToast();
  const isEdit = Boolean(product?._id);

  const [form, setForm] = useState(EMPTY);
  const [uoms, setUoms] = useState([]);
  const [taxes, setTaxes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const [refsFailed, setRefsFailed] = useState(false);
  /* Round 112: a new unit on a product already on documents is changed everywhere it is used. */
  const [unitAsk, setUnitAsk] = useState(null);

  useEffect(() => {
    Promise.all([get("/masters/uoms"), get("/masters/taxes")])
      .then(([u, t]) => { setUoms(u.data || []); setTaxes(t.data || []); })
      .catch(() => setRefsFailed(true));
  }, []);

  useEffect(() => {
    if (!product) { setForm(EMPTY); return; }
    setForm({
      ...EMPTY,
      ...product,
      uom: product.uom?._id || product.uom || "",
      tax: product.tax?._id || product.tax || "",
      sellingPrice: product.sellingPrice ?? "",
      specSheet: product.specSheet || [],
    });
  }, [product]);

  const set = (patchObj) => setForm((f) => ({ ...f, ...patchObj }));

  const setSpec = (i, patchObj) =>
    set({ specSheet: form.specSheet.map((s, idx) => (idx === i ? { ...s, ...patchObj } : s)) });

  const save = async (unitDone = false) => {
    setError(null);

    if (!form.sku.trim()) return setError("A product needs a code.");
    if (!form.name.trim()) return setError("A product needs a name.");
    if (!form.uom) {
      return setError(
        uoms.length
          ? "A product needs a unit of measure."
          : "No units of measure exist yet. An administrator has to add at least one under Setup → Units before products can be created.",
      );
    }
    /* Caught here rather than by the server, because the server's refusal
       arrives after the form has been filled in and this one arrives before. */
    if (form.isSaleable && form.productStatus === "DRAFT") {
      return setError(
        "A draft product cannot be quoted. Set the status to Active, or leave 'Sales can quote' off until it is ready.",
      );
    }

    if (!unitDone && isEdit && form.uom && String(form.uom) !== String(product.uom?._id || product.uom || "")) {
      setUnitAsk(String(form.uom));
      return;
    }

    setBusy(true);
    try {
      const payload = {
        ...form,
        sku: form.sku.trim().toUpperCase(),
        name: form.name.trim(),
        sellingPrice: form.sellingPrice === "" ? undefined : Number(form.sellingPrice),
        specSheet: form.specSheet.filter((s) => s.label?.trim()),
        tax: form.tax || undefined,
      };
      delete payload._id;
      /* /masters/product-master is the Product Master only: the server puts a new
         row there and will not open or edit a raw material through it. */
      delete payload.isProduct;

      if (isEdit) await patch(`/masters/product-master/${product._id}`, payload);
      else await post("/masters/product-master", payload);

      toast.success(isEdit ? "Product updated" : `${payload.sku} added to the Product Master`);
      onSaved?.();
    } catch (err) {
      setError(err.message || "Could not save the product");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <Modal
      open
      onClose={onClose}
      title={isEdit ? `Edit ${product.sku}` : "Add a product"}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn--primary" onClick={() => save()} disabled={busy}>
            {busy ? "Saving…" : isEdit ? "Save changes" : "Add product"}
          </button>
        </>
      }
    >
      <div className="stack">
        {error && <div className="banner banner--alert" role="alert">{error}</div>}

        {refsFailed && (
          <div className="banner banner--warn" role="note">
            Could not load units and tax rates. You can still fill in the rest, but the product
            needs a unit before it can be saved.
          </div>
        )}

        <section className="form-row">
          <Field label="Product code" hint="Unique. Used on quotations and work orders.">
            <TextInput
              value={form.sku}
              onChange={(e) => set({ sku: e.target.value })}
              disabled={isEdit}
              placeholder="TR-1000-11"
            />
          </Field>
          <Field label="Product name">
            <TextInput
              value={form.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="1000 kVA Distribution Transformer"
            />
          </Field>
        </section>

        <section className="form-row">
          <Field label="Who can use it" hint="Both are off by default — a product nobody marked saleable is invisible to Sales.">
            <div className="flag-row">
              <label>
                <input
                  type="checkbox"
                  checked={form.isSaleable}
                  onChange={(e) => set({ isSaleable: e.target.checked })}
                />
                Sales can quote it
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={form.isManufactured}
                  onChange={(e) => set({ isManufactured: e.target.checked })}
                />
                Production builds it
              </label>
            </div>
          </Field>
          <Field label="Status">
            <Select
              value={form.productStatus}
              onChange={(e) => set({ productStatus: e.target.value })}
              options={STATUSES.map((s) => ({ value: s, label: s[0] + s.slice(1).toLowerCase() }))}
            />
          </Field>
        </section>

        <section className="form-row">
          {/* Group and product as in the NEMR product list — the Product Master's tabs and the quotation filters use them. */}
          <Field label="Group" hint={(() => {
            /* Round 113: which shop floor this puts the product (and its work orders) on — before saving. */
            const g = floorOfGroup(form.specSheet.find(s=>String(s.label).toLowerCase()==="group")?.value || form.category,national);
            if (!form.category?.trim() && national) return "Choose SS or Clean Room for shop-floor routing. Other product groups remain available.";
            if (!form.category?.trim()) return "Transformer, Compact Sub-Station, MV (HT) Panel, LV (LT) Panel, Bus Duct or Medical Equipment — decides the shop floor its work orders go to.";
            return g ? `Shop floor: ${g.floor} (group ${g.name}).` : national ? "Unclassified — choose an explicit group before assigning this product to a floor." : "Not a known group — work orders for this product would go to “Other”, off every floor's list. Use Transformer, HT Panel, LT Panel, CSS, Bus Duct, Medical Equipment or Powder Coating.";
          })()}>
            <TextInput list="pm-groups" aria-label="Group" value={form.category} onChange={(e) => set({ category: e.target.value })} />
            <datalist id="pm-groups">{productGroups.map((g) => <option key={g} value={g} />)}</datalist>
          </Field>
          <Field label="Product" hint="e.g. Distribution Transformer, 33kV MV Panel.">
            <TextInput list="pm-products" value={form.subCategory} onChange={(e) => set({ subCategory: e.target.value })} />
            <datalist id="pm-products">{(NEMR_PRODUCTS[form.category] || []).map((g) => <option key={g} value={g} />)}</datalist>
          </Field>
        </section>

        <section className="form-row">
          <Field label="Type">
            <Select
              value={form.type}
              onChange={(e) => set({ type: e.target.value })}
              options={TYPES.map((t) => ({ value: t, label: t }))}
            />
          </Field>
          <Field label="Unit of measure">
            <Select
              value={form.uom}
              onChange={(e) => set({ uom: e.target.value })}
              options={uoms.map((u) => ({ value: u._id, label: `${u.code} — ${u.name}` }))}
            />
          </Field>
        </section>

        <section className="form-row">
          <Field label="HSN / SAC"><TextInput value={form.hsnSac} onChange={(e) => set({ hsnSac: e.target.value })} /></Field>
          <Field label="GST">
            <Select
              value={form.tax}
              onChange={(e) => set({ tax: e.target.value })}
              placeholder="No tax"
              options={taxes.map((t) => ({ value: t._id, label: `${t.code} — ${t.rate}%` }))}
            />
          </Field>
        </section>

        <Field
          label="Selling price"
          hint="Type it here, or derive it from the BOM on the Costing & pricing tab."
        >
          <TextInput numeric value={form.sellingPrice} onChange={(e) => set({ sellingPrice: e.target.value })} />
        </Field>

        <Field label="Description" hint="Printed on quotations under the product name.">
          <TextArea rows={2} value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </Field>

        <Field label="Specifications" hint="Free text the customer reads — ratings, cooling, tap changer, winding.">
          <TextArea
            rows={3}
            value={form.specifications}
            onChange={(e) => set({ specifications: e.target.value })}
            placeholder="50/55 MVA, 110/33 kV, 3 phase, oil cooled, on-load tap changer, copper wound, outdoor"
          />
        </Field>

        <Field
          label="Technical data"
          hint="Label and value pairs. These stay comparable across products, which free text does not."
        >
          <div className="stack">
            {form.specSheet.map((s, i) => (
              <div className="spec-row" key={i}>
                <TextInput value={s.label || ""} placeholder="Rating" onChange={(e) => setSpec(i, { label: e.target.value })} />
                <TextInput value={s.value || ""} placeholder="1000 kVA" onChange={(e) => setSpec(i, { value: e.target.value })} />
                <button
                  className="btn btn--ghost btn--sm"
                  onClick={() => set({ specSheet: form.specSheet.filter((_, idx) => idx !== i) })}
                  aria-label="Remove this row"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            <div className="spec-row">
              <button
                className="btn btn--ghost btn--sm"
                onClick={() => set({ specSheet: [...form.specSheet, { label: "", value: "" }] })}
              >
                <Plus size={13} /> Add a row
              </button>
              {/* The rows the Product Master and quotation filters read. */}
              <button
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  const have = new Set(form.specSheet.map((x) => String(x.label || "").toLowerCase()));
                  /* No voltage ratio: it is written on each quotation line (round 105). */
                  const add = ["Rating", "Winding", "Construction"].filter((l) => !have.has(l.toLowerCase())).map((label) => ({ label, value: "" }));
                  set({ specSheet: [...form.specSheet, ...add] });
                }}
              >
                <Plus size={13} /> Add filter fields (rating, winding, construction)
              </button>
            </div>
          </div>
        </Field>
      </div>
    </Modal>
    {isEdit && (
      <UnitChangeDialog open={Boolean(unitAsk)} itemId={product._id} toUom={unitAsk}
        onCancel={() => setUnitAsk(null)}
        onDone={(r) => {
          setUnitAsk(null);
          const n = r?.totals?.documents || 0;
          if (!r?.unchanged) toast.success(`Unit changed ${r.from} → ${r.to}${n ? ` on ${n} document${n === 1 ? "" : "s"}` : ""}`);
          save(true);
        }} />
    )}
    </>
  );
}

