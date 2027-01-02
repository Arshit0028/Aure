import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, Link, useLocation } from "react-router-dom";
import { Plus, Trash2, Upload, Save, ListChecks } from "lucide-react";
import { api } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton } from "../../components/primitives.jsx";
import ItemSearch from "../../components/ItemSearch.jsx";
import ItemChooser from "../../components/ItemChooser.jsx";
import BomImportReview from "./BomImportReview.jsx";
import BomColumnMapping from "./BomColumnMapping.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import ProductPicker from "../../components/ProductPicker.jsx";
import { BomStatusPill, bomStateDetail } from "../../components/BomStatus.jsx";
import { downloadXlsx } from "../../lib/downloadXlsx.js";
import "../../styles/costing.css";

/**
 * Create or edit a STANDARD bill of material (DRAFT or REJECTED only). Start
 * blank, copy another BOM, or read an Excel BOM through the store-master
 * matcher. Saving keeps it as a draft; submit and approve it on the BOM page,
 * then activate it under Revisions — the existing approval, unchanged.
 * Order-specific changes do not belong here: change the work order's BOM.
 */
import { unwrap } from "../../api/client.js";

const money = (n) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function BomEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  /* Opened from "BOM status by product" with the product already chosen. */
  const entry = useLocation().state;
  const handed = entry?.product || null;
  const template = !id && handed && entry?.workOrderTemplate;
  const [loading, setLoading] = useState(Boolean(id));
  const [busy, setBusy] = useState(false);
  const excelInput=useRef(null);
  const [product, setProduct] = useState(id ? null : handed);
  const [copyFrom, setCopyFrom] = useState("");
  const [boms, setBoms] = useState([]);
  const [f, setF] = useState({ code: "", quantity: "1", notes: template?.notes || "", components: template?.components || [], operations: [] });
  const [number, setNumber] = useState(null);
  /* The Item Master browser: tick several materials and add them in one go (round 101). */
  const [choosing, setChoosing] = useState(false);
  const [importReview, setImportReview] = useState(null);
  const [columnLayout, setColumnLayout] = useState(null);

  useEffect(() => {
    api.get("/production/boms", { params: { limit: 200, status: "APPROVED" } }).then((r) => setBoms(unwrap(r) || [])).catch(() => {});
    if (!id) return;
    api.get(`/production/boms/${id}`).then((r) => {
      const b = unwrap(r);
      setProduct(b.item);
      setNumber(b.number || null);
      setF({
        code: b.code, quantity: String(b.quantity || 1), notes: b.notes || "",
        components: (b.components || []).map((c) => ({ item: c.item?._id || c.item, sku: c.item?.sku, name: c.item?.name, quantity: String(c.quantity), scrapPct: String(c.scrapPct || 0), isCritical: Boolean(c.isCritical), rate: c.rate != null ? String(c.rate) : "" })),
        operations: (b.operations || []).map((o) => ({ ...o })),
      });
    }).catch((e) => toast.error(e.message)).finally(() => setLoading(false));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Lines for the ticked items — one per item, never the product itself, never twice. */
  const addItems = (items) => {
    const have = new Set(f.components.map((c) => String(c.item)));
    const own = String(product?._id || "");
    const fresh = items.filter((it) => !have.has(String(it._id)) && String(it._id) !== own);
    const skipped = items.length - fresh.length;
    setF((x) => ({ ...x, components: [...x.components, ...fresh.map((it) => ({ item: it._id, sku: it.sku, name: it.name, quantity: "1", scrapPct: "0", isCritical: false, rate: "" }))] }));
    if (fresh.length) toast.success(`${fresh.length} material${fresh.length === 1 ? "" : "s"} added — set each quantity per unit below${skipped ? `; ${skipped} already on the BOM` : ""}.`);
    else if (skipped) toast.error("Those are already on the BOM.");
  };
  const setRow = (i, k, v) => setF((x) => ({ ...x, components: x.components.map((c, j) => (j === i ? { ...c, [k]: v } : c)) }));
  /* Qty × the BOM's own rate, as on the BOM sheet; no rate → no amount here (the BOM page uses the item's). */
  const lineAmount = (c) => (c.rate === "" || c.rate == null || !Number.isFinite(Number(c.rate)) ? null : Number(c.quantity || 0) * Number(c.rate));
  const priced = f.components.filter((c) => lineAmount(c) != null).length;
  const bomTotal = f.components.reduce((t, c) => t + (lineAmount(c) || 0), 0);
  const setOp = (i, k, v) => setF((x) => ({ ...x, operations: x.operations.map((o, j) => (j === i ? { ...o, [k]: v } : o)) }));
  const inspectExcel = async (file,sheet) => {
    const fd=new FormData();
    fd.append("file",file); fd.append("inspectOnly","true");
    if(sheet) fd.append("sheet",sheet);
    setBusy(true);
    try {
      const layout=unwrap(await api.post("/bom-engineering/upload-preview",fd,{silent:true}));
      setColumnLayout({file,layout,key:Date.now()});
    } catch(e){toast.error(e.message);}
    finally{setBusy(false);}
  };
  const fromExcel = async (file, sheet, mapping) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("quantity", "1");
    if (sheet) fd.append("sheet", sheet);
    if (mapping) fd.append("mapping", JSON.stringify(mapping));
    setBusy(true);
    try {
      const p = unwrap(await api.post("/bom-engineering/upload-preview", fd,{silent:true}));
      if (p.template?.kind === "ORDER") { toast.error("This file is one work order's BOM. Import it on that work order, not as the product's standard BOM."); return; }
      setColumnLayout(null);
      setImportReview({ file, preview:p, key:Date.now() });
    } catch (e) {
      if(mapping || e.status!==400 || e.code==="EMPTY_FILE" || !/BOM table|column|header/i.test(e.message)) toast.error(e.message);
      else await inspectExcel(file,sheet);
    }
    finally { setBusy(false); }
  };
  const applyImport = components => {
    const p=importReview.preview;
    setF(x=>({...x,components,quantity:p.template?.makes?String(p.template.makes):x.quantity,operations:p.routing?.length?p.routing:x.operations}));
    setImportReview(null);
    toast.success(components.length+" unique materials loaded. Review and save draft.");
  };
  /* A draft or a revision with the approver already exists: that one is edited, not a second started. */
  const openBom = !id && product?.bom?.open && ["DRAFT", "PENDING_APPROVAL", "REJECTED"].includes(product.bom.open.status) ? product.bom.open : null;
  const save = async () => {
    setBusy(true);
    try {
      const body = {
        item: product?._id, code: f.code || undefined, quantity: Number(f.quantity) || 1, notes: f.notes,
        copyFrom: !id && copyFrom && !f.components.length ? copyFrom : undefined,
        components: f.components.map((c) => ({ item: c.item, quantity: Number(c.quantity), scrapPct: Number(c.scrapPct || 0), isCritical: c.isCritical, rate: c.rate === "" || c.rate == null ? undefined : Number(c.rate), remarks: c.remarks || undefined })),
        operations: f.operations.map((o) => ({ ...o, seq: Number(o.seq), setupMinutes: Number(o.setupMinutes || 0), runMinutesPerUnit: Number(o.runMinutesPerUnit || 0), costPerHour: Number(o.costPerHour || 0) })),
      };
      /* silent: the refusal is shown once, below, not twice (here and by the API client). */
      const doc = id ? unwrap(await api.put(`/bom-engineering/boms/${id}`, body, { silent: true })) : unwrap(await api.post("/bom-engineering/boms", body, { silent: true }));
      toast.success(`${doc.code} v${doc.version} saved as draft — submit it for approval on the BOM page`);
      navigate(`/production/boms/${doc._id}`);
    } catch (e) {
      /* The API client rejects with { message, code, details } — there is no e.response. Reading
         e.response here meant an open draft or identical BOM was never opened, only reported. */
      toast.error(e.message);
      /* An open draft or an identical BOM already exists: open it instead of making another. */
      if (["OPEN_DRAFT", "DUPLICATE_BOM"].includes(e.code) && e.details?.bomId) navigate(`/production/boms/${e.details.bomId}`);
    }
    finally { setBusy(false); }
  };

  if (loading) return <Skeleton height={300} />;
  return (
    <>
      <PageHeader eyebrow="Production · Engineering" title={id ? `Edit ${number || "BOM"}` : "New bill of material"}
        subtitle="The product's standard BOM. A change for one customer's order is made on that work order instead."
        actions={<><Link className="btn btn--ghost" to="/production/boms">Cancel</Link>{id && <button className="btn" onClick={() => downloadXlsx(`/bom-engineering/boms/${id}/export`).catch((e) => toast.error(e.message))}>Export to Excel</button>}<button className="btn btn--primary" disabled={busy || (template && f.components.some(c => !(Number(c.quantity) > 0))) || !!importReview || !!columnLayout || !product || Boolean(openBom) || (!f.components.length && !copyFrom)} onClick={save}><Save size={14} /> Save draft</button></>} />
      {template && <p role="status">{template.notes} Enter a positive stock quantity for each retained material or remove it.</p>}
      <Panel title="Product">
        {/* Group → product → rating → winding → construction, as on a quotation. */}
        {id || template ? (
          <div><ItemCell item={product} /></div>
        ) : (
          <>
            <ProductPicker
              scope="bom"
              heading="Choose the product this BOM makes"
              label="Choose the product this BOM makes…"
              value={product ? `${product.name} — ${product.sku}` : ""}
              onPick={(p) => {
                setProduct(p);
                /* A product that already has an approved BOM gets its next version, started from that one. */
                if (p.bom?.approved && !f.components.length) setCopyFrom(p.bom.approved._id);
              }}
            />
            {product?.bom && (
              <div className="cr-small bom-state" style={{ marginTop: 8 }}>
                <BomStatusPill state={product.bom} /> <span className="muted">{bomStateDetail(product.bom)}</span>
              </div>
            )}
            {openBom ? (
              <div className="banner banner--warn" style={{ marginTop: 8 }}>
                {product.sku} already has v{openBom.version} {openBom.status === "PENDING_APPROVAL" ? "waiting for approval" : "in draft"}. One BOM is worked on at a time — continue that one instead of starting another.{" "}
                <Link to={`/production/boms/${openBom._id}`}>Open v{openBom.version}</Link>
              </div>
            ) : product?.bom?.latest && (
              <div className="muted cr-small" style={{ marginTop: 6 }}>
                Saving creates v{product.bom.latest.version + 1} as a draft{copyFrom ? ", starting from the BOM chosen below" : ""}; {product.bom.approved ? "the current standard stays in use until the new one is approved and activated" : "it is used once approved"}.
              </div>
            )}
            {product && product.isProduct && !product.isManufactured && !openBom && (
              <div className="muted cr-small" style={{ marginTop: 6 }}>
                {product.sku} is not marked "Production builds" on the Product Master yet. Saving its BOM marks it (logged), so a work order can be raised once the BOM is approved.
              </div>
            )}
          </>
        )}
        <div className="cr-heads">
          <label className="cr-field"><span>BOM number</span><input className="input" readOnly value={number || product?.bom?.latest?.number || (product ? "next in this plant's sequence — given on save" : "")} title="Given by the ERP: one number per product, kept by every version" /></label>
          <label className="cr-field"><span>Internal code (optional)</span><input className="input" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder={product ? `BOM-${product.sku}` : ""} /></label>
          <label className="cr-field"><span>Makes quantity</span><input className="input num-input" inputMode="decimal" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></label>
          {!id && <label className="cr-field"><span>Start from an approved BOM</span>
            <select className="input" value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)}><option value="">— blank —</option>{[...boms].sort((a, b) => Number(String(b.item?._id || b.item) === String(product?._id)) - Number(String(a.item?._id || a.item) === String(product?._id))).map((b) => <option key={b._id} value={b._id}>{b.code} v{b.version} · {b.item?.name}{String(b.item?._id || b.item) === String(product?._id) ? " (this product)" : ""}</option>)}</select></label>}
        </div>
        {copyFrom && !f.components.length && <div className="muted cr-small">Its components and routing are copied when you save; edit them afterwards.</div>}
      </Panel>
      {!columnLayout&&!importReview&&<section className="bir bir-start"><div><h3>Import materials from Excel</h3><p>{product? "Selected product: "+product.name+" · "+product.sku : "Select the correct finished product first."}</p><p>Use your own workbook. Verify the detected rows and match against existing Item Master items before saving.</p></div><button type="button" className="btn btn--primary" disabled={!product||busy} onClick={()=>excelInput.current?.click()}><Upload size={15}/> Choose Excel file</button><input ref={excelInput} type="file" accept=".xlsx,.xls,.csv" disabled={!product||busy} hidden onChange={e=>{const x=e.target.files?.[0];e.target.value="";if(x)fromExcel(x);}}/></section>}
      {columnLayout && <BomColumnMapping key={columnLayout.key} layout={columnLayout.layout} busy={busy} onCancel={()=>setColumnLayout(null)} onSheet={sheet=>inspectExcel(columnLayout.file,sheet)} onApply={mapping=>fromExcel(columnLayout.file,columnLayout.layout.sheet,mapping)} />}
      {importReview && !columnLayout && <BomImportReview key={importReview.key+"-"+product?._id} preview={importReview.preview} product={product} busy={busy} onCancel={()=>setImportReview(null)} onApply={applyImport} onSheet={sheet=>fromExcel(importReview.file,sheet)} onMap={()=>inspectExcel(importReview.file,importReview.preview.file?.sheet)} />}
      <Panel title={`Components (${f.components.length})`} padded={false}>
        <div className="cr-row" style={{ padding: "8px 16px" }}>
          <div style={{ flex: 1 }}><ItemSearch onPick={(it) => addItems([it])} /></div>
          <button type="button" className="btn btn--sm" onClick={() => setChoosing(true)}><ListChecks size={13} /> Choose materials</button>
          <button className="btn btn--ghost btn--sm" onClick={() => downloadXlsx(`/bom-engineering/template${product?._id ? `?product=${product._id}` : ""}`, "BOM-format.xlsx").catch((e) => toast.error(e.message))}>Optional template</button>

        </div>
        <table className="grid-table">
          <thead><tr><th>Item</th><th className="right">Qty per unit</th><th className="right">Scrap %</th><th className="right" title="The BOM's own price, ₹ per the item's unit. Empty: the item's rate is used.">Rate (₹)</th><th className="right">Amount (₹)</th><th>Critical</th><th /></tr></thead>
          <tbody>{f.components.map((c, i) => (
            <tr key={c.item}>
              <td><ItemCell name={c.name} sku={c.sku} />{c.unit && <small>{c.unit}</small>}</td>
              <td className="right"><input className="input num-input" style={{ width: 100 }} inputMode="decimal" value={c.quantity} onChange={(e) => setRow(i, "quantity", e.target.value)} /></td>
              <td className="right"><input className="input num-input" style={{ width: 70 }} inputMode="decimal" value={c.scrapPct} onChange={(e) => setRow(i, "scrapPct", e.target.value)} /></td>
              <td className="right"><input className="input num-input" style={{ width: 100 }} inputMode="decimal" aria-label={`Rate of ${c.sku}`} placeholder="item's" value={c.rate ?? ""} onChange={(e) => setRow(i, "rate", e.target.value)} /></td>
              <td className="right num">{lineAmount(c) == null ? "—" : money(lineAmount(c))}</td>
              <td><input type="checkbox" checked={c.isCritical} onChange={(e) => setRow(i, "isCritical", e.target.checked)} /></td>
              <td><button className="btn btn--ghost btn--sm" aria-label={`Remove ${c.sku}`} onClick={() => setF({ ...f, components: f.components.filter((_, j) => j !== i) })}><Trash2 size={13} /></button></td>
            </tr>))}</tbody>
          {f.components.length > 0 && (
            <tfoot><tr>
              <td colSpan={4} className="right muted cr-small">
                At the rates above{priced < f.components.length ? ` (${f.components.length - priced} line${f.components.length - priced === 1 ? " without a rate takes" : "s without a rate take"} the item's rate on the BOM page)` : ""}
              </td>
              <td className="right num"><strong>{money(bomTotal)}</strong></td><td colSpan={2} />
            </tr></tfoot>
          )}
        </table>
      </Panel>
      <ItemChooser
        open={choosing}
        onClose={() => setChoosing(false)}
        onAdd={addItems}
        exclude={[...f.components.map((c) => c.item), product?._id].filter(Boolean)}
        heading={product ? `Item Master materials for ${product.sku}` : "Item Master materials"}
        includeProducts={false}
      />
      <Panel title="Routing (operations)" padded={false}>
        <table className="grid-table">
          <thead><tr><th>Seq</th><th>Operation</th><th className="right">Setup min</th><th className="right">Run min / unit</th><th className="right">Cost / hour</th><th /></tr></thead>
          <tbody>{f.operations.map((o, i) => (
            <tr key={i}>
              <td><input className="input num-input" style={{ width: 60 }} value={o.seq} onChange={(e) => setOp(i, "seq", e.target.value)} /></td>
              <td><input className="input" value={o.name} onChange={(e) => setOp(i, "name", e.target.value)} /></td>
              <td className="right"><input className="input num-input" style={{ width: 80 }} value={o.setupMinutes} onChange={(e) => setOp(i, "setupMinutes", e.target.value)} /></td>
              <td className="right"><input className="input num-input" style={{ width: 80 }} value={o.runMinutesPerUnit} onChange={(e) => setOp(i, "runMinutesPerUnit", e.target.value)} /></td>
              <td className="right"><input className="input num-input" style={{ width: 90 }} value={o.costPerHour} onChange={(e) => setOp(i, "costPerHour", e.target.value)} /></td>
              <td><button className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, operations: f.operations.filter((_, j) => j !== i) })}><Trash2 size={13} /></button></td>
            </tr>))}</tbody>
        </table>
        <div style={{ padding: "8px 16px" }}><button className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, operations: [...f.operations, { seq: (f.operations.length + 1) * 10, name: "", setupMinutes: 0, runMinutesPerUnit: 0, costPerHour: 0 }] })}><Plus size={13} /> Add operation</button></div>
      </Panel>
      <Panel title="Notes"><textarea className="input" rows={2} style={{ width: "100%" }} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Panel>
    </>
  );
}
