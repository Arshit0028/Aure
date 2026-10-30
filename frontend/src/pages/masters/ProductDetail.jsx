import { useState } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  Pencil,
  FileText,
  PencilRuler,
  ImageOff,
  GitBranch,
  Calculator,
  ShieldCheck,
  Plus,
  Trash2,
  Download,
  ArrowDownToLine,
} from "lucide-react";
import { get, post } from "../../api/client.js";
import PriceSummary from "../../components/PriceSummary.jsx";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  PageHeader,
  Panel,
  Skeleton,
  EmptyState,
  StatusPill,
  Field,
  TextInput,
  Select,
  fmtMoney,
  fmtDate,
} from "../../components/primitives.jsx";
import ProductForm from "./ProductForm.jsx";
import ProductMedia from "../../components/ProductMedia.jsx";

/**
 * One product, in full.
 *
 * Three tabs, because three different people open this page and want three
 * different things. Sales wants the specification and the price. Engineering
 * wants the bill of materials and the drawings. Management wants to know what
 * it costs and what margin the price carries.
 *
 * Putting all of that on one scroll would mean everyone reads past two thirds
 * of the page every time.
 */

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "build", label: "BOM & designs" },
  { key: "costing", label: "Costing & pricing" },
];

export default function ProductDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState("overview");
  const [editing, setEditing] = useState(false);
  const [moving, setMoving] = useState(false);

  const { data, loading, reload: refresh } = useResource(`/masters/products/${id}`);
  const product = data?.product;

  if (loading && !data) {
    return (
      <div className="stack">
        <Skeleton height={60} />
        <Skeleton height={260} />
      </div>
    );
  }

  /* A row filed in the wrong master goes back to the Item Master here. The server
     refuses while it has a BOM or is still saleable — it says which. */
  const moveToItemMaster = async () => {
    if (!window.confirm(`Move ${product.sku} to the Item Master?\n\nIt keeps its code, stock and history; it simply stops being a product. Refused while it has a BOM or Sales can still quote it.`)) return;
    setMoving(true);
    try {
      await post(`/masters/items/${product._id}/catalogue`, { isProduct: false }, { silent: true });
      toast.success(`${product.sku} moved to the Item Master`);
      navigate("/masters/products");
    } catch (err) {
      toast.error(err.message || "Could not move it");
    } finally {
      setMoving(false);
    }
  };

  if (!product) {
    return (
      <EmptyState
        title="That product is not on the master"
        body="It may have been deactivated, or the link may be stale."
        action={<Link className="btn btn--ghost" to="/masters/products">Back to the Product Master</Link>}
      />
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Product Master"
        title={product.name || product.sku}
        subtitle={<><span className="mono-xs">{product.sku}</span>{" · "}{[product.category, product.subCategory].filter(Boolean).join(" · ") || "No category set"}</>}
        actions={
          <>
            <button className="btn btn--ghost" onClick={() => navigate("/masters/products")}>
              <ArrowLeft size={14} /> Back
            </button>
            {can("inventory.update") && (
              <button className="btn btn--ghost" onClick={moveToItemMaster} disabled={moving} title="For a row filed in the wrong master">
                <ArrowDownToLine size={14} /> {moving ? "Moving…" : "Move to Item Master"}
              </button>
            )}
            {can("inventory.update") && (
              <button className="btn btn--primary" onClick={() => setEditing(true)}>
                <Pencil size={14} /> Edit product
              </button>
            )}
          </>
        }
      />

      <div className="tabbar">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`tabbar__tab${tab === t.key ? " is-on" : ""}`}
            onClick={() => setTab(t.key)}
            aria-pressed={tab === t.key}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "overview" && <Overview data={data} onChanged={refresh} />}
      {tab === "build" && <BuildTab data={data} />}
      {tab === "costing" && (
        <>
          <PriceSummary itemId={product?._id} />
          <CostingTab product={product} onApplied={refresh} />
        </>
      )}

      {editing && (
        <ProductForm
          product={product}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); refresh(); }}
        />
      )}
    </>
  );
}

/* -------------------------------------------------------------------------- */

function Overview({ data, onChanged }) {
  const { product, readiness } = data;

  return (
    <div className="product-grid">
      <Panel title="What the customer sees">
        {product.primaryImage?.url ? (
          <img className="product-hero" src={product.primaryImage.url} alt={product.name} />
        ) : (
          <div className="product-hero product-hero--empty">
            <ImageOff size={22} aria-hidden="true" />
            <span className="muted">No product image on the master</span>
          </div>
        )}

        {/* Upload and manage images, datasheets and drawings. */}
        <ProductMedia productId={product._id} onChanged={onChanged} />

        {product.description && <p className="drawer__text" style={{ marginTop: 12 }}>{product.description}</p>}

        {product.specifications && (
          <>
            <h3 className="drawer__label" style={{ marginTop: 16 }}>Specifications</h3>
            <p className="drawer__text">{product.specifications}</p>
          </>
        )}

        {(product.specSheet || []).length > 0 && (
          <>
            <h3 className="drawer__label" style={{ marginTop: 16 }}>Technical data</h3>
            <dl className="spec-grid">
              {product.specSheet.map((s, i) => (
                <div key={i}><dt>{s.label}</dt><dd>{s.value}</dd></div>
              ))}
            </dl>
          </>
        )}
      </Panel>

      <div className="stack">
        <Panel title="Commercial">
          <dl className="fact-list">
            <div><dt>Status</dt><dd><StatusPill value={product.productStatus || "DRAFT"} /></dd></div>
            <div><dt>Sales can quote</dt><dd>{product.isSaleable ? "Yes" : "No"}</dd></div>
            <div><dt>Production builds</dt><dd>{product.isManufactured ? "Yes" : "No"}</dd></div>
            <div><dt>Selling price</dt><dd>{product.sellingPrice ? fmtMoney(product.sellingPrice) : <span className="muted">not set</span>}</dd></div>
            <div><dt>Unit</dt><dd>{product.uom?.code || "—"}</dd></div>
            <div><dt>HSN / SAC</dt><dd className="mono-xs">{product.hsnSac || "—"}</dd></div>
            <div><dt>GST</dt><dd>{product.tax ? `${product.tax.rate}%` : "—"}</dd></div>
          </dl>
        </Panel>

        <Panel title="Can production build it?">
          {readiness?.ok ? (
            <div className="banner banner--ok">
              Yes — standard BOM {readiness.bom.code} v{readiness.bom.version} is approved and
              active. A work order can be raised against a sales order for this product.
            </div>
          ) : (
            <div className="banner banner--warn">{readiness?.reason}</div>
          )}
        </Panel>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function BuildTab({ data }) {
  const { product, boms = [] } = data;
  const docs = [
    { key: "drawings", label: "Drawings", icon: PencilRuler, files: product.drawings || [] },
    { key: "datasheets", label: "Datasheets", icon: FileText, files: product.datasheets || [] },
  ];

  return (
    <div className="stack">
      <Panel
        title="Bills of materials"
        actions={
          boms[0] && (
            <Link className="btn btn--ghost btn--sm" to={`/production/boms/${boms[0]._id}/revisions`}>
              <GitBranch size={13} /> Revision history
            </Link>
          )
        }
      >
        {boms.length === 0 ? (
          <EmptyState
            title="No BOM yet"
            body="Engineering attaches a standard BOM to a product before production can build it. Until one is approved, a work order for this product will be refused."
          />
        ) : (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>BOM</th>
                  <th>Status</th>
                  <th className="right">Components</th>
                  <th className="right">Est. material</th>
                  <th>Approved</th>
                  <th className="right" />
                </tr>
              </thead>
              <tbody>
                {boms.map((b) => (
                  <tr key={b._id}>
                    <td>
                      <div className="mono-xs">{b.code} v{b.version}</div>
                      {b.changeReason && (
                        <div className="muted" style={{ fontSize: 12 }}>{b.changeReason}</div>
                      )}
                    </td>
                    <td>
                      <StatusPill value={b.status} />
                      {b.isDefault && b.status === "APPROVED" && (
                        <span className="pill pill--ok" style={{ marginLeft: 6 }}>Active</span>
                      )}
                    </td>
                    <td className="right cell-num">{b.componentCount}</td>
                    <td className="right cell-num">
                      {b.estimatedMaterialCost ? fmtMoney(b.estimatedMaterialCost) : <span className="muted">—</span>}
                    </td>
                    <td>
                      {b.activatedAt ? (
                        <>
                          {fmtDate(b.activatedAt)}
                          {b.activatedBy?.name && <div className="muted" style={{ fontSize: 12 }}>{b.activatedBy.name}</div>}
                        </>
                      ) : <span className="muted">—</span>}
                    </td>
                    <td className="right">
                      <Link className="btn btn--ghost btn--sm" to={`/production/boms/${b._id}/cost`}>
                        Cost sheet
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {docs.map(({ key, label, icon: Icon, files }) => (
        <Panel key={key} title={label}>
          {files.length === 0 ? (
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              Nothing attached. {label} uploaded here are available to quotations and work orders
              without anyone hunting for the file.
            </p>
          ) : (
            <ul className="file-list">
              {files.map((f) => (
                <li key={f._id}>
                  <Icon size={14} aria-hidden="true" />
                  <span className="file-list__name">{f.filename}</span>
                  <span className="muted">{f.size ? `${(f.size / 1024).toFixed(0)} KB` : ""}</span>
                  {f.url && (
                    <a className="btn btn--ghost btn--sm" href={f.url} target="_blank" rel="noreferrer">
                      <Download size={12} /> Open
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- */

/**
 * Costing and pricing.
 *
 * Material, labour and machine are derived from the approved BOM and are not
 * editable here — they come from what the product is actually made of, and a
 * cost sheet that lets you type over them is a wish, not a cost.
 *
 * Everything else is a cost point you enter: overhead, freight, packing,
 * testing. Each carries a basis, because a plant quotes freight as a flat
 * figure and overhead as a percentage of works cost, and forcing both into one
 * shape makes one of them a lie.
 *
 * Nothing is saved until somebody applies it. A stored cost is wrong the day a
 * copper rate moves, so the sheet recomputes every time it is opened.
 */
function CostingTab({ product, onApplied }) {
  const { can } = useAuth();
  const toast = useToast();

  const [quantity, setQuantity] = useState(1);
  const [marginPct, setMarginPct] = useState(product.targetMarginPct ?? 15);
  const [heads, setHeads] = useState([
    { key: "overhead", label: "Factory overhead", basis: "PCT_OF_WORKS_COST", value: 8 },
    { key: "transport", label: "Transport / freight", basis: "AMOUNT", value: 0 },
    { key: "packing", label: "Packing", basis: "AMOUNT", value: 0 },
    { key: "testing", label: "Testing & certification", basis: "AMOUNT", value: 0 },
  ]);
  const [sheet, setSheet] = useState(null);
  const [busy, setBusy] = useState(false);

  const mayApply = can("production.approve");

  const compute = async () => {
    setBusy(true);
    try {
      const { data } = await post(`/masters/products/${product._id}/cost-sheet`, {
        quantity: Number(quantity) || 1,
        marginPct: Number(marginPct),
        additional: heads.filter((h) => Number(h.value) > 0),
      });
      setSheet(data);
    } catch (err) {
      setSheet(null);
      toast.error(err.message || "Could not build the cost sheet");
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setBusy(true);
    try {
      await post(`/masters/products/${product._id}/cost-sheet/apply`, {
        quantity: Number(quantity) || 1,
        marginPct: Number(marginPct),
        additional: heads.filter((h) => Number(h.value) > 0),
        reason: `Cost sheet applied at ${marginPct}% margin`,
      });
      toast.success("Selling price updated on the Product Master");
      onApplied?.();
    } catch (err) {
      toast.error(err.message || "Could not apply the price");
    } finally {
      setBusy(false);
    }
  };

  const setHead = (i, patch) =>
    setHeads((prev) => prev.map((h, idx) => (idx === i ? { ...h, ...patch } : h)));

  return (
    <div className="product-grid">
      <Panel
        title="Your cost points"
        footer={
          <div className="access-commit">
            <span className="muted">
              Material, labour and machine come from the approved BOM and are not typed here.
            </span>
            <button className="btn btn--primary" onClick={compute} disabled={busy}>
              <Calculator size={14} /> {busy ? "Working…" : "Calculate"}
            </button>
          </div>
        }
      >
        <div className="cost-inputs">
          <Field label="Quantity" hint="Costs that do not scale — setup, testing — spread across this.">
            <TextInput numeric value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          </Field>
          <Field label="Margin %" hint="Applied on total cost to derive the selling price.">
            <TextInput numeric value={marginPct} onChange={(e) => setMarginPct(e.target.value)} />
          </Field>
        </div>

        <table className="grid-table cost-heads">
          <thead>
            <tr>
              <th>Cost head</th>
              <th>Basis</th>
              <th className="right">Value</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {heads.map((h, i) => (
              <tr key={i}>
                <td>
                  <TextInput
                    value={h.label}
                    onChange={(e) => setHead(i, { label: e.target.value })}
                  />
                </td>
                <td>
                  <Select
                    value={h.basis}
                    onChange={(e) => setHead(i, { basis: e.target.value })}
                    options={[
                      { value: "AMOUNT", label: "Flat amount" },
                      { value: "PCT_OF_MATERIAL", label: "% of material" },
                      { value: "PCT_OF_WORKS_COST", label: "% of works cost" },
                    ]}
                  />
                </td>
                <td className="right">
                  <TextInput numeric value={h.value} onChange={(e) => setHead(i, { value: e.target.value })} />
                </td>
                <td className="right">
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={() => setHeads((p) => p.filter((_, idx) => idx !== i))}
                    aria-label="Remove this cost head"
                  >
                    <Trash2 size={13} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <button
          className="btn btn--ghost btn--sm"
          style={{ marginTop: 10 }}
          onClick={() => setHeads((p) => [...p, { key: "other", label: "", basis: "AMOUNT", value: 0 }])}
        >
          <Plus size={13} /> Add a cost head
        </button>
      </Panel>

      <Panel
        title="What it works out to"
        footer={
          sheet && (
            <div className="access-commit">
              <span className="muted">
                {mayApply
                  ? "Applying writes the selling price to the Product Master."
                  : "Setting a price needs production.approve."}
              </span>
              <button className="btn btn--primary" onClick={apply} disabled={busy || !mayApply}>
                <ShieldCheck size={14} /> Set as selling price
              </button>
            </div>
          )
        }
      >
        {!sheet ? (
          <EmptyState
            title="Nothing calculated yet"
            body="Enter your cost points and press Calculate. Nothing is saved until you apply it — a stored cost is wrong the day a copper rate moves."
          />
        ) : (
          <dl className="cost-summary">
            <div><dt>Raw material</dt><dd>{fmtMoney(sheet.material?.total)}</dd></div>
            <div><dt>Labour</dt><dd>{fmtMoney(sheet.operations?.labour)}</dd></div>
            <div><dt>Machine</dt><dd>{fmtMoney(sheet.operations?.machine)}</dd></div>
            {(sheet.additional || []).map((h, i) => (
              <div key={i}><dt>{h.label}</dt><dd>{fmtMoney(h.amount)}</dd></div>
            ))}
            <div className="is-subtotal"><dt>Works cost</dt><dd>{fmtMoney(sheet.worksCost)}</dd></div>
            <div className="is-subtotal"><dt>Total cost</dt><dd>{fmtMoney(sheet.totalCost)}</dd></div>
            <div><dt>Margin at {sheet.marginPct}%</dt><dd>{fmtMoney(sheet.marginAmount)}</dd></div>
            <div className="is-total"><dt>Selling price</dt><dd>{fmtMoney(sheet.sellingPrice)}</dd></div>
            {sheet.perUnit && (
              <div><dt>Per unit</dt><dd>{fmtMoney(sheet.perUnit)}</dd></div>
            )}
          </dl>
        )}

        {sheet?.warnings?.length > 0 && (
          <div className="banner banner--warn" style={{ marginTop: 12 }}>
            <div>
              {/* Components with no rate are the reason a cost sheet quietly
                  understates. Named, not counted. */}
              {sheet.warnings.map((w, i) => <p key={i} style={{ margin: 0 }}>{w}</p>)}
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}
