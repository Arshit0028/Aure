import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Boxes,
  Factory,
  ShoppingCart,
  Search,
  ImageOff,
  FileText,
  PencilRuler,
  CircleCheck,
  CircleSlash,
  Plus,
  Upload,
  Download,
  Pencil,
  ArrowUpFromLine,
  FileSpreadsheet,
  X,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, patch, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  PageHeader,
  Panel,
  Skeleton,
  EmptyState,
  StatusPill,
  fmtMoney,
} from "../../components/primitives.jsx";

/**
 * The Product Master — one master, two readers.
 *
 * Sales quotes from it. Production builds from it through an approved BOM.
 * They do not talk to each other; they agree because they are looking at the
 * same row.
 *
 * ── Why this is the item master and not a new screen beside it ────────────
 *
 * Every BOM component, stock balance, quotation line and ledger row in this
 * system already points at Item. A second Product collection would mean two
 * masters that have to be kept in agreement, and in every ERP that has tried
 * it they drift inside a quarter — somebody updates the HSN on one, the GST on
 * an invoice comes from the other, and nobody can say which is right.
 *
 * So this is the commercial face of the same rows. The Item master stays where
 * it is for the storekeeper; this view shows what Sales and Production need and
 * sets the two flags that decide who may do what with each product.
 *
 * ── The two flags ─────────────────────────────────────────────────────────
 *
 * `isSaleable` — Sales may put it on a quotation. Deliberately not derived from
 * item type: whether something can be sold is a commercial decision, not a
 * structural one. A plant sells spares off the shelf and does not sell the
 * copper it winds, and two plants will answer differently for the same type.
 *
 * `isManufactured` — Production may build it, so it can carry a standard BOM.
 *
 * Both can be true: that is the normal case for a transformer. Both false is a
 * raw material. Saleable-only is a bought-in spare. The grid shows all three
 * states side by side because the mistake this screen exists to catch is a
 * product that is one and should be both.
 */

const VIEWS = [
  { key: "", label: "Everything", icon: Boxes },
  { key: "saleable", label: "Sales can quote", icon: ShoppingCart },
  { key: "manufactured", label: "Production builds", icon: Factory },
  { key: "gap", label: "Needs attention", icon: CircleSlash },
];

import ProductForm from "./ProductForm.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import VoltageTidy from "../../components/VoltageTidy.jsx";
import "../../styles/product-master-groups.css";
import "../../styles/product-master-stack.css";

/* The filters of the NEMR product list, in its order. No voltage ratio: it is written on each
   quotation line (round 105). */
const ATTRS = [
  { key: "rating", label: "Rating" },
  { key: "winding", label: "Winding" },
  { key: "construction", label: "Construction" },
  { key: "type", label: "Type" },
];
const kva = (t) => { const m = /([\d.]+)\s*(MVA|kVA)/i.exec(String(t || "")); return m ? Number(m[1]) * (/MVA/i.test(m[2]) ? 1000 : 1) : Infinity; };
const sortValues = (key) => (a, b) => (key === "rating" ? kva(a) - kva(b) : 0) || String(a).localeCompare(String(b), "en", { numeric: true });

export default function ProductMaster() {
  const navigate = useNavigate();
  const fileRef = useRef(null);
  const { can } = useAuth();
  const toast = useToast();
  const [view, setView] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState(null);   // a product, or "new"
  const [saving, setSaving] = useState(null);
  const [importing, setImporting] = useState(false);

  const mayEdit = can("inventory.update");

  /*
   * Products only.
   *
   * This screen used to query every item, which meant a storekeeper adding
   * copper strip to the Item Master watched it appear in the Product Master —
   * two screens showing one list, and the separation existing only in the
   * heading. `isProduct` is the discriminator; the Item Master takes the
   * complement.
   */
  /*
   * Every product, with its group (the sheets of the NEMR product list:
   * A Transformer, B Compact Sub-Station, C MV panel, D LV panel, E Bus duct,
   * F Medical equipment)
   * and its filter values. One request, not capped at a page.
   */
  const { data: rows, loading, reload: refresh } = useResource("/product-catalog/master");
  const [group, setGroup] = useState("");
  const [product, setProduct] = useState("");
  const [attrs, setAttrs] = useState({});
  const [nemr, setNemr] = useState(false);

  const all = useMemo(() => (Array.isArray(rows) ? rows : []), [rows]);
  const text = search.trim().toLowerCase();
  const searched = useMemo(() => (text
    ? all.filter((r) => `${r.sku} ${r.name} ${r.category || ""} ${r.subCategory || ""} ${Object.values(r.specs || {}).join(" ")}`.toLowerCase().includes(text))
    : all), [all, text]);

  /* Group tabs, then the products of the group, then the attribute filters —
     each narrowed by the choices before it. */
  const groups = useMemo(() => {
    const m = new Map();
    for (const r of searched) {
      const g = r.group || { letter: "Z", name: "Other", label: "Other" };
      const e = m.get(g.letter) || { ...g, count: 0 };
      e.count += 1;
      m.set(g.letter, e);
    }
    return [...m.values()].sort((a, b) => a.letter.localeCompare(b.letter));
  }, [searched]);
  const inGroup = useMemo(() => (group ? searched.filter((r) => (r.group?.letter || "Z") === group) : searched), [searched, group]);
  const products = useMemo(() => {
    const m = new Map();
    for (const r of inGroup) { const k = r.subCategory || "—"; m.set(k, (m.get(k) || 0) + 1); }
    return [...m].map(([name, count]) => ({ name, count }));
  }, [inGroup]);
  const inProduct = useMemo(() => (product ? inGroup.filter((r) => (r.subCategory || "—") === product) : inGroup), [inGroup, product]);
  const facets = useMemo(() => {
    let pool = inProduct;
    return ATTRS.map((a) => {
      const values = [...new Set(pool.map((r) => r.specs?.[a.key]).filter(Boolean))].sort(sortValues(a.key));
      if (attrs[a.key]) pool = pool.filter((r) => r.specs?.[a.key] === attrs[a.key]);
      return { ...a, values };
    }).filter((f) => f.values.length > 1 || attrs[f.key]);
  }, [inProduct, attrs]);
  const narrowed = useMemo(() => inProduct.filter((r) => ATTRS.every((a) => !attrs[a.key] || r.specs?.[a.key] === attrs[a.key])), [inProduct, attrs]);
  const chooseAttr = (key, value) => {
    const next = {};
    for (const a of ATTRS) { if (a.key === key) break; if (attrs[a.key]) next[a.key] = attrs[a.key]; }
    if (value) next[key] = value;
    setAttrs(next);
  };
  const chooseGroup = (g) => { setGroup(g); setProduct(""); setAttrs({}); };
  const chooseProduct = (p) => { setProduct(p); setAttrs({}); };
  const showSpecs = narrowed.some((r) => r.specs && Object.keys(r.specs).length);
  const [bulkBusy, setBulkBusy] = useState(false);

  const filtered = useMemo(() => {
    const base = narrowed;
    switch (view) {
      case "saleable":
        return base.filter((r) => r.isSaleable);
      case "manufactured":
        return base.filter((r) => r.isManufactured);
      /*
       * The view that earns its place. A product marked saleable but not
       * manufactured, of a type that clearly is made here, is an order waiting
       * to be taken that production cannot fulfil — and nobody finds out until
       * the work order is refused for having no BOM.
       */
      case "gap":
        return base.filter(
          (r) =>
            (r.isSaleable && !r.isManufactured) ||
            (r.isManufactured && r.productStatus === "DRAFT") ||
            (r.isSaleable && !r.sellingPrice) ||
            (!r.isSaleable && !r.isManufactured),
        );
      default:
        return base;
    }
  }, [narrowed, view]);

  /*
   * After an import, a whole group can be made usable in one step — exactly the
   * products the filters show. Quotable means ACTIVE *and* marked for Sales; the
   * status alone left products that were never marked saleable off every quotation.
   * Retired products (discontinued, obsolete) are left as they are.
   */
  const live = filtered.filter((r) => !["DISCONTINUED", "OBSOLETE"].includes(r.productStatus));
  const draftsShown = live.filter((r) => r.productStatus !== "ACTIVE" || !r.isSaleable);
  const unbuiltShown = live.filter((r) => !r.isManufactured);
  const bulk = async (rows, body, done, confirmText) => {
    if (!window.confirm(confirmText)) return;
    setBulkBusy(true);
    try {
      const res = await post("/product-catalog/status", { ids: rows.map((r) => r._id), ...body });
      const out = res?.data?.data ?? res?.data ?? res;
      toast.success(done(out?.updated ?? rows.length));
      refresh();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "Could not change the products");
    } finally {
      setBulkBusy(false);
    }
  };
  const activateShown = () => {
    const n = draftsShown.length;
    const noPrice = draftsShown.filter((r) => !r.sellingPrice).length;
    return bulk(draftsShown, { status: "ACTIVE", isSaleable: true }, (k) => `${k} products are now active and quotable`,
      `Make ${n} product${n === 1 ? "" : "s"} quotable (Active, Sales can quote)?\n\nSales can put ${n === 1 ? "it" : "them"} on quotations straight away.` +
      (noPrice ? `\n${noPrice} have no selling price yet — the salesperson enters the rate on the quotation.` : ""));
  };
  const buildShown = () => {
    const n = unbuiltShown.length;
    return bulk(unbuiltShown, { isManufactured: true }, (k) => `${k} products are now marked for production`,
      `Mark ${n} product${n === 1 ? "" : "s"} "Production builds"?\n\nProduction can attach a BOM and raise work orders for ${n === 1 ? "it" : "them"}. Leave out anything bought in and resold as it is.`);
  };

  const promoteExisting = async () => {
    const sku = window.prompt(
      "Which item should join the Product Master? Enter its code.\n\n" +
      "It keeps its stock, history and cost — this only changes which catalogue it appears in.",
    );
    if (!sku?.trim()) return;
    try {
      /* Exact code, Item Master only. (It used to send `search`, which the list
         ignores, and so only ever looked at the five newest items.) */
      const code = sku.trim().toUpperCase();
      const [{ data }, { data: already }] = await Promise.all([
        api.get("/masters/materials", { params: { sku: code, limit: 1 } }),
        api.get("/masters/product-master", { params: { sku: code, limit: 1 } }),
      ]);
      if ((already?.data || []).length) {
        toast.error(`${code} is already in the Product Master.`);
        return;
      }
      const match = (data?.data || [])[0];
      if (!match) {
        toast.error(`No item with the code ${code} in the Item Master.`);
        return;
      }
      await post(`/masters/items/${match._id}/catalogue`, { isProduct: true });
      toast.success(`${match.sku} added to the Product Master as a draft`);
      refresh();
    } catch (err) {
      toast.error(err.message || "Could not move that item");
    }
  };

  const exportProducts = async () => {
    try {
      const res = await api.get("/store/stock/export", {
        params: { includeZero: true },
        responseType: "blob",
      });
      const named = /filename="?([^"]+)"?/.exec(res.headers["content-disposition"] || "")?.[1];
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = named || "product-master.xlsx";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err.message || "Could not export the product list");
    }
  };

  /*
   * Import goes through the same preview-then-commit path the store uses. The
   * preview is not skippable: a spreadsheet that creates four hundred products
   * is not something anyone should be able to run by choosing a file.
   */
  const importProducts = async (file) => {
    if (!file) return;
    setImporting(true);
    try {
      /* The NEMR product list (overview + rated sheets A1, A2, B–E) has its own importer:
         it builds every rated variant with its specification lines. The general import
         would have read the overview's title as the header and found no item column. */
      const nemrForm = new FormData();
      nemrForm.append("file", file);
      const nemrPreview = await api
        .post("/product-catalog/import", nemrForm, { headers: { "Content-Type": "multipart/form-data" }, silent: true })
        .then((res) => res.data?.data ?? res.data)
        .catch((err) => {
          /* Not the NEMR layout: the general import reads it. */
          if (err.code === "BAD_WORKBOOK" || err.status === 400) return null;
          throw err;
        });
      if (nemrPreview?.groups) {
        setNemr({ file, preview: nemrPreview });
        return;
      }

      const form = new FormData();
      form.append("file", file);
      form.append("defaultType", "FG");
      /* Rows become Product Master products (code, price, specs, GST), not stock items. */
      form.append("asProducts", "true");
      form.append("productStatus", "DRAFT");

      const preview = await api.post("/store/stock/import/items/preview", form, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      const p = preview.data?.data;
      const held = (p.reasons || []).slice(0, 4).map((x) => `  • ${x.count} — ${x.label}`).join("\n");
      if (!p.summary.create && !p.summary.update) {
        if (p.summary.skip) toast.error(`Nothing to import from "${p.sheet}". ${p.summary.skip} rows are held:\n${held}`);
        else toast.success(`All ${p.summary.keep} products in "${p.sheet}" are already on the master — nothing to change.`);
        return;
      }

      const ok = window.confirm(
        `Sheet "${p.sheet}": ${p.summary.create} products would be created and ${p.summary.update} updated` +
        (p.summary.keep ? `; ${p.summary.keep} are already on the master with nothing to change` : "") + "." +
        (p.summary.skip ? `\n\n${p.summary.skip} rows are held and will be left alone:\n${held}` : "") +
        ((p.notes || []).length ? `\n\n${p.notes.join("\n")}` : "") +
        "\n\nNew products take the Status column of the sheet; without one they are created as drafts, not quotable until made Active." +
        "\n\nGo ahead?",
      );
      if (!ok) return;

      const commit = await api.post("/store/stock/import/items", form, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      const c = commit.data?.data;
      toast.success(`${c.created.length} created, ${c.updated.length} updated${c.kept ? `, ${c.kept} already on the master` : ""}`);
      refresh();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message || "The import did not go through");
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const toggle = async (item, field) => {
    if (!mayEdit) return;
    setSaving(`${item._id}:${field}`);
    try {
      await patch(`/masters/product-master/${item._id}`, { [field]: !item[field] });
      refresh();
    } catch (err) {
      toast.error(err.message || "Could not update that product");
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Masters"
        title="Product Master"
        subtitle="What Sales may quote and what Production may build — one master, two readers."
        actions={
          <>
            {/* Export doubles as the import template on purpose: correcting
                twenty products means export, edit a column, send it back. A
                separate blank template is a file whose relationship to the real
                data nobody is sure of. */}
            <button className="btn btn--ghost" onClick={exportProducts} disabled={importing}>
              <Download size={14} /> Export
            </button>
            {mayEdit && (
              <>
                <button className="btn btn--ghost" onClick={() => fileRef.current?.click()} disabled={importing}>
                  <Upload size={14} /> {importing ? "Importing…" : "Import"}
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".xlsx,.xlsm,.xls,.csv"
                  hidden
                  onChange={(e) => importProducts(e.target.files?.[0])}
                />
                {/*
                  Bringing an existing material in, rather than creating a
                  duplicate row. A copper lug carried as raw material for two
                  years starts being sold as a spare — it is the same physical
                  thing and must keep its stock, history and cost.
                */}
                <button className="btn btn--ghost" onClick={() => setNemr(true)} disabled={importing}>
                  <FileSpreadsheet size={14} /> NEMR product list
                </button>
                <button className="btn btn--ghost" onClick={promoteExisting} disabled={importing}>
                  <ArrowUpFromLine size={14} /> Add from Item Master
                </button>
                <button className="btn btn--primary" onClick={() => setEditing("new")}>
                  <Plus size={14} /> Add product
                </button>
              </>
            )}
          </>
        }
      />

      {mayEdit && <VoltageTidy onDone={refresh} />}

      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {VIEWS.map(({ key, label, icon: Icon }) => (
              <button
                key={key || "all"}
                className={`chip${view === key ? " is-on" : ""}`}
                onClick={() => setView(key)}
                aria-pressed={view === key}
              >
                <Icon size={13} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
          <div className="queue-search">
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Code, name or category"
              aria-label="Search products"
            />
          </div>
        </div>

        {/* The sheets of the NEMR product list. */}
        {groups.length > 0 && (
          <div className="pm-groups" role="tablist" aria-label="Product groups">
            <button role="tab" aria-selected={!group} className={`pm-group${!group ? " is-on" : ""}`} onClick={() => chooseGroup("")}>
              All <span>{searched.length}</span>
            </button>
            {groups.map((g) => (
              <button key={g.letter} role="tab" aria-selected={group === g.letter} className={`pm-group${group === g.letter ? " is-on" : ""}`} onClick={() => chooseGroup(g.letter)}>
                {g.letter !== "Z" && <b>{g.letter}</b>} {g.name} <span>{g.count}</span>
              </button>
            ))}
          </div>
        )}
        {group && products.length > 1 && (
          <div className="pm-products">
            <button className={`chip${!product ? " is-on" : ""}`} onClick={() => chooseProduct("")}>All {groups.find((g) => g.letter === group)?.name.toLowerCase()}</button>
            {products.map((p) => (
              <button key={p.name} className={`chip${product === p.name ? " is-on" : ""}`} onClick={() => chooseProduct(p.name)}>
                {p.name} <span className="pm-count">{p.count}</span>
              </button>
            ))}
          </div>
        )}
        {facets.length > 0 && (
          <div className="pm-facets">
            {facets.map((f) => (
              <label key={f.key} className="pm-facet"><span>{f.label}</span>
                <select value={attrs[f.key] || ""} onChange={(e) => chooseAttr(f.key, e.target.value)}>
                  <option value="">All</option>
                  {f.values.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
            ))}
            {Object.keys(attrs).length > 0 && (
              <button className="btn btn--ghost btn--sm" onClick={() => setAttrs({})}><X size={12} /> Clear</button>
            )}
            <span className="muted pm-total">{filtered.length} of {all.length}</span>
          </div>
        )}

        {mayEdit && (draftsShown.length > 0 || unbuiltShown.length > 0) && (
          <div className="pm-bulk" role="note">
            <span>
              Of the products shown,{" "}
              {draftsShown.length > 0 && <><strong>{draftsShown.length}</strong> Sales cannot quote yet</>}
              {draftsShown.length > 0 && unbuiltShown.length > 0 && " and "}
              {unbuiltShown.length > 0 && <><strong>{unbuiltShown.length}</strong> {unbuiltShown.length === 1 ? "is" : "are"} not marked for production</>}.
            </span>
            {draftsShown.length > 0 && (
              <button className="btn btn--primary btn--sm" disabled={bulkBusy} onClick={activateShown}>
                {bulkBusy ? "Working…" : `Make ${draftsShown.length} quotable`}
              </button>
            )}
            {unbuiltShown.length > 0 && (
              <button className="btn btn--ghost btn--sm" disabled={bulkBusy} onClick={buildShown}>
                {bulkBusy ? "Working…" : `Production builds ${unbuiltShown.length}`}
              </button>
            )}
          </div>
        )}

        {view === "gap" && filtered.length > 0 && (
          <div className="banner banner--warn" role="note">
            These are products where the two sides disagree — saleable with nothing to build
            against, buildable but still a draft, or quotable with no price. Each one is an
            order that gets taken and then cannot be filled.
          </div>
        )}

        {loading && !rows && (
          <div className="stack" style={{ padding: 16 }}>
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={40} />)}
          </div>
        )}

        {rows && filtered.length === 0 && (
          <EmptyState
            title={view === "gap" ? "Nothing needs attention" : "No products match"}
            body={
              view === "gap"
                ? "Every saleable product has something behind it and every buildable one is active."
                : "Try a shorter search, or switch views."
            }
          />
        )}

        {filtered.length > 0 && (
          <div className="table-wrap">
            <table className="grid-table grid-table--stack pm-table">
              <thead>
                <tr>
                  <th />
                  <th>Product</th>
                  <th>Group · product</th>
                  {showSpecs && <th>Rating · winding · construction</th>}
                  <th className="center">Sales can quote</th>
                  <th className="center">Production builds</th>
                  <th className="right">Selling price</th>
                  <th className="right" title="From sales orders: average and last net rate">Sold at</th>
                  <th>Status</th>
                  <th className="center">Documents</th>
                  <th className="right" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((p) => (
                  <tr key={p._id} className="is-clickable" onClick={() => navigate(`/masters/products/${p._id}`)}>
                    <td className="product-thumb">
                      {p.primaryImage?.url ? (
                        <img src={p.primaryImage.url} alt="" loading="lazy" />
                      ) : (
                        <span className="product-thumb__none" title="No image on the master">
                          <ImageOff size={13} aria-hidden="true" />
                        </span>
                      )}
                    </td>
                    <td data-label="Product">
                      <ItemCell name={p.name} sku={p.sku} />
                    </td>
                    <td data-label="Group · product" className="muted">
                      <div>{p.group?.label || p.category || "—"}</div>
                      {p.subCategory && <div className="mono-xs">{p.subCategory}</div>}
                    </td>
                    {showSpecs && <td data-label="Specification" className="muted pm-specs">{Object.values(p.specs || {}).join(" · ") || "—"}</td>}
                    <td data-label="Sales can quote" className="center">
                      <FlagCell
                        on={p.isSaleable}
                        busy={saving === `${p._id}:isSaleable`}
                        disabled={!mayEdit}
                        onClick={(e) => { e.stopPropagation(); toggle(p, "isSaleable"); }}
                      />
                    </td>
                    <td data-label="Production builds" className="center">
                      <FlagCell
                        on={p.isManufactured}
                        busy={saving === `${p._id}:isManufactured`}
                        disabled={!mayEdit}
                        onClick={(e) => { e.stopPropagation(); toggle(p, "isManufactured"); }}
                      />
                    </td>
                    <td data-label="Selling price" className="right cell-num">
                      {p.sellingPrice ? fmtMoney(p.sellingPrice) : <span className="muted">not set</span>}
                    </td>
                    <td data-label="Sold at" className="right cell-num">
                      {p.sold ? (
                        <span title={`${p.sold.deals} order line(s), ${p.sold.qty} units · range ${fmtMoney(p.sold.min)} – ${fmtMoney(p.sold.max)}`}>
                          {fmtMoney(p.sold.avg)}<div className="muted mono-xs">last {fmtMoney(p.sold.last)}</div>
                        </span>
                      ) : <span className="muted">—</span>}
                    </td>
                    <td data-label="Status"><StatusPill value={p.productStatus || "DRAFT"} /></td>
                    <td data-label="Documents" className="center">
                      <span className="doc-dots">
                        <Dot on={(p.images || []).length} title="Product images" icon={Boxes} />
                        <Dot on={(p.datasheets || []).length} title="Technical datasheet" icon={FileText} />
                        <Dot on={(p.drawings || []).length} title="Drawings" icon={PencilRuler} />
                      </span>
                    </td>
                    <td className="right">
                      {mayEdit && (
                        <button
                          className="btn btn--ghost btn--sm"
                          onClick={(e) => { e.stopPropagation(); setEditing(p); }}
                          aria-label={`Edit ${p.sku}`}
                        >
                          <Pencil size={13} /> Edit
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {nemr && (
        <NemrImport
          initialFile={nemr.file}
          initialPreview={nemr.preview}
          onClose={() => setNemr(false)}
          onDone={() => { setNemr(false); refresh(); }}
        />
      )}

      {editing && (
        <ProductForm
          product={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); refresh(); }}
        />
      )}
    </>
  );
}

function FlagCell({ on, busy, disabled, onClick }) {
  return (
    <button
      type="button"
      className={`flag-cell${on ? " is-on" : ""}`}
      onClick={onClick}
      disabled={disabled || busy}
      aria-pressed={on}
    >
      {on ? <CircleCheck size={15} aria-hidden="true" /> : <CircleSlash size={15} aria-hidden="true" />}
    </button>
  );
}

function Dot({ on, title, icon: Icon }) {
  return (
    <span className={`doc-dot${on ? " is-on" : ""}`} title={`${title}${on ? ` (${on})` : " — none"}`}>
      <Icon size={11} aria-hidden="true" />
    </span>
  );
}

/**
 * Loads the NEMR product list (the workbook with sheets A1, A2, B–E) into the
 * Product Master: preview first, then create. Without a file it uses the list
 * that shipped with Aure; choose the workbook to load an edited version.
 */
function NemrImport({ onClose, onDone, initialFile = null, initialPreview = null }) {
  const toast = useToast();
  const [file, setFile] = useState(initialFile);
  const [status, setStatus] = useState("ACTIVE");
  const [ready, setReady] = useState(true);
  /* Codes the list shares with raw materials in the Item Master move only when ticked. */
  const [move, setMove] = useState(false);
  const [preview, setPreview] = useState(initialPreview);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const send = async (apply) => {
    setBusy(true); setError(null);
    try {
      const form = new FormData();
      if (file) form.append("file", file);
      form.append("status", status);
      form.append("ready", String(ready));
      form.append("move", String(move));
      const res = await api.post(`/product-catalog/import${apply ? "?apply=1" : ""}`, form, { headers: { "Content-Type": "multipart/form-data" } });
      const out = res.data?.data ?? res.data;
      if (apply) {
        toast.success(`${out.created} products created${out.updated ? `, ${out.updated} updated` : ""}${out.skippedInItemMaster ? `, ${out.skippedInItemMaster} left in the Item Master` : ""}${out.leftOnQuotation ? `, ${out.leftOnQuotation} on a quotation left as they are` : ""}${out.failed?.length ? `, ${out.failed.length} failed` : ""}`);
        if (out.failed?.length) setPreview(out); else onDone();
      } else setPreview(out);
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || "That did not work");
    } finally { setBusy(false); }
  };

  return (
    <div className="pm-modal" role="dialog" aria-modal="true" aria-label="NEMR product list">
      <div className="pm-modal__box">
        <div className="pm-modal__head">
          <strong>NEMR product list → Product Master</strong>
          <button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button>
        </div>
        <p className="muted">Creates each product of the list once, grouped as in the workbook, ready for sales and production. Products that already exist keep their price and stock; the ones not ready yet can be made ready below. Nothing is deleted.</p>
        <div className="pm-modal__row">
          <label className="pm-facet"><span>Workbook (optional)</span>
            <input type="file" accept=".xlsx,.xls" onChange={(e) => { setFile(e.target.files?.[0] || null); setPreview(null); }} />
            {file && <small className="muted">{file.name}</small>}
          </label>
          <label className="pm-facet"><span>Create as</span>
            <select value={status} onChange={(e) => { setStatus(e.target.value); setPreview(null); }}>
              <option value="ACTIVE">Active — sales can quote at once</option>
              <option value="DRAFT">Draft — review first</option>
            </select>
          </label>
        </div>
        {error && <div className="banner banner--warn" role="alert">{error}</div>}
        {preview && (
          <>
            {preview.notReady > 0 && (
              <label className="pm-ready">
                <input type="checkbox" checked={ready} onChange={(e) => setReady(e.target.checked)} />
                <span>
                  <strong>{preview.notReady}</strong> listed product{preview.notReady === 1 ? " is" : "s are"} already here but not ready —
                  make {preview.notReady === 1 ? "it" : "them"} {status === "ACTIVE" ? "Active, " : ""}quotable by Sales and buildable by Production.
                  Discontinued and obsolete products are left alone.
                </span>
              </label>
            )}
            {preview.notProduct > 0 && (
              <label className="pm-ready">
                <input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} />
                <span>
                  <strong>{preview.notProduct}</strong> code{preview.notProduct === 1 ? " on the list is" : "s on the list are"} raw material{preview.notProduct === 1 ? "" : "s"} in
                  the Item Master ({(preview.inItemMaster || []).slice(0, 6).join(", ")}{preview.notProduct > 6 ? ", …" : ""}).
                  Move {preview.notProduct === 1 ? "it" : "them"} into the Product Master — stock and history stay with {preview.notProduct === 1 ? "it" : "them"}.
                  Left unticked, {preview.notProduct === 1 ? "it stays" : "they stay"} in the Item Master and {preview.notProduct === 1 ? "is" : "are"} skipped.
                </span>
              </label>
            )}
            <table className="grid-table pm-preview">
              <thead><tr><th>Group</th><th>Product</th><th className="right">In list</th><th className="right">New</th></tr></thead>
              <tbody>
                {preview.groups.map((g) => <tr key={`${g.group}${g.product}`}><td>{g.group}</td><td>{g.product}</td><td className="right">{g.count}</td><td className="right">{g.new}</td></tr>)}
              </tbody>
            </table>
            <p className="muted">
              {preview.total} products · <strong>{preview.toCreate} new</strong> · unit {preview.unit} · GST {preview.gst ?? "—"}%
              {preview.notProduct ? ` · ${preview.notProduct} code(s) in the Item Master ${move ? "will move to the Product Master" : "skipped"}` : ""}
            </p>

            {preview.others?.length > 0 && (
              <p className="muted">Also in the Product Master, not on the list: {preview.others.map((o) => `${o.name} (${o.sku})`).join(", ")}. Archive any that duplicate a listed product.</p>
            )}
            {preview.failed?.length > 0 && (
              <div className="banner banner--warn">{preview.failed.length} failed: {preview.failed.slice(0, 5).map((f) => `${f.sku}: ${f.message}`).join("; ")}</div>
            )}
          </>
        )}
        <div className="pm-modal__actions">
          <button className="btn btn--ghost" onClick={() => send(false)} disabled={busy}>{busy && !preview ? "Reading…" : "Preview"}</button>
          <button className="btn btn--primary" onClick={() => send(true)} disabled={busy || !preview || (!preview.toCreate && !(move && preview.notProduct) && !(ready && preview.notReady))}>
            {busy && preview
              ? "Working…"
              : preview
                ? [preview.toCreate ? `Create ${preview.toCreate} products` : "", move && preview.notProduct ? `move ${preview.notProduct} from the Item Master` : "", ready && preview.notReady ? `make ${preview.notReady} ready` : ""].filter(Boolean).join(" and ").replace(/^[mM]/, (c) => c.toUpperCase()) || "Nothing to do"
                : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}
