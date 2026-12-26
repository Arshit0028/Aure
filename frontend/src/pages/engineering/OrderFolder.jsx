import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams, useLocation } from "react-router-dom";
import { CircleAlert, Factory, FileSpreadsheet, Folder, FolderOpen, Layers, PencilRuler, Plus, Search, Upload } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api, upload as uploadFiles } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, StatusPill, fmtNum } from "../../components/primitives.jsx";
import { downloadXlsx } from "../../lib/downloadXlsx.js";
import "../../styles/order-folder.css";
import "../../styles/easy-workspace.css";

/**
 * The order folder (round 113). A sales order opened like a folder: one sub-folder per product
 * (order line) holding that product's order package — its BOMs, its drawings and its work orders —
 * so an order of 90–100 products is a list of closed folders, not 90–100 crowded rows.
 *
 *   Product dropdown   pick a product → its BOM against what the store has issued, line by line.
 *   In each folder     Production adds an approved BOM or drawing, uploads the BOM (Excel; saved as a
 *                      draft for the normal BOM approval) or a drawing (sent for Design approval on
 *                      the line's work order). Nothing here approves, releases or moves anything.
 */
const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");
/* A line's own name when it has one (round 114): twelve "LT PCC panel" lines are PCC PANEL-1 … 12. */
const lineName = (p) => (p.description && p.description !== p.item?.name ? `${p.description} — ${p.item?.name}` : p.item?.name);

/* -------------------------------------------------------------------------- */
/* Orders as folders (the Order packages screen's first view)                  */
/* -------------------------------------------------------------------------- */
export function OrderFolderList() {
  const [q, setQ] = useState("");
  const params = useMemo(() => ({ q: q.trim() || undefined, limit: 100 }), [q]);
  const { data, loading } = useResource("/order-packages/orders", params, { live: ["OrderPackage", "WorkOrder"] });
  const rows = data || [];
  const pct = (a, b) => (b ? Math.round((Math.min(a, b) / b) * 100) : 0);
  return (
    <Panel padded={false}>
      <div className="opk-filters">
        <label className="opk-search"><Search size={14} aria-hidden="true" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Order, customer, product or package" aria-label="Search orders" />
        </label>
      </div>
      {loading && !data ? <div className="stack" style={{ padding: 12 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={40} />)}</div>
        : !rows.length ? <EmptyState title="No order folders" body={q ? "Nothing matches that search." : "An order gets its folder when the first work order or package is raised on it."} />
          : (
            <div className="prod-card-grid" aria-label="Orders">
              {rows.map((r) => (
                <Link key={r.salesOrder._id} className="prod-card prod-card--click" to={`/engineering/packages/order/${r.salesOrder._id}`}>
                  <div className="prod-card__head">
                    <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                      <Folder size={20} aria-hidden="true" style={{ color: "var(--accent)", flex: "none" }} />
                      <div style={{ minWidth: 0 }}>
                        <div className="prod-card__id">{r.salesOrder.number}</div>
                        <div className="prod-card__sub">{r.customerName || "—"}</div>
                      </div>
                    </div>
                    <span className="prod-card__floor">{r.products} product{r.products === 1 ? "" : "s"}</span>
                  </div>
                  <div className="prod-card__metrics">
                    <div className="prod-card__metric">
                      <small>With BOM</small>
                      <strong>{r.withBom}/{r.packages}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(r.withBom, r.packages)}%` }} /></div>
                    </div>
                    <div className="prod-card__metric">
                      <small>With drawing</small>
                      <strong>{r.withDesign}/{r.packages}</strong>
                      <div className="prod-card__bar"><i style={{ width: `${pct(r.withDesign, r.packages)}%` }} /></div>
                    </div>
                  </div>
                  <div className="prod-card__foot">
                    <span className="muted" style={{ fontSize: 12 }}><strong>{r.workOrders}</strong> work order{r.workOrders === 1 ? "" : "s"}</span>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--accent)" }}>Open folder →</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* One order                                                                   */
/* -------------------------------------------------------------------------- */
export function OrderFolder() {
  const { soId } = useParams();
  const [sp, setSp] = useSearchParams();
  const { data, meta, loading, error, reload } = useResource(`/order-packages/order/${soId}`, undefined, { live: ["OrderPackage", "WorkOrder", "Bom", "DesignPackage", "DesignRevision"] });
  const [filter, setFilter] = useState("");
  const [openKeys, setOpenKeys] = useState(() => new Set());
  const may = meta?.may || {};
  const products = data?.products || [];
  const embedded = useLocation().state?.inDesk;
  const [localLine, setLocalLine] = useState("");
  const pickedLine = embedded ? localLine : sp.get("line") || "";
  const wantPkg = sp.get("pkg") || "";
  const refs = useRef({});

  /* ?pkg= (from a work order's package chip): open and pick that product. */
  useEffect(() => {
    if (!wantPkg || !products.length) return;
    const p = products.find((x) => String(x.package?._id) === wantPkg);
    if (!p) return;
    const n = new URLSearchParams(sp); n.delete("pkg"); n.set("line", String(p.lineId)); setSp(n, { replace: true });
    setOpenKeys((s) => new Set(s).add(String(p.lineId)));
    setTimeout(() => refs.current[String(p.lineId)]?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
  }, [wantPkg, products.length]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading && !data) return <Skeleton height={360} />;
  if (error && !data) return <EmptyState title="Order folder not available" body={error.message} />;
  if (!data) return null;
  const { salesOrder, summary } = data;
  const pick = (lineId) => {
    if (embedded) return setLocalLine(String(lineId || ""));
    const n = new URLSearchParams(sp);
    if (lineId) n.set("line", lineId);
    else n.delete("line");
    setSp(n, { replace: true });
  };
  const toggle = (k, open) => setOpenKeys((s) => { const n = new Set(s); if (open) n.add(k); else n.delete(k); return n; });
  const f = filter.trim().toLowerCase();
  const shown = products.filter((p) => !f || `${p.lineNo} ${p.item.sku} ${p.item.name} ${p.description || ""} ${p.package?.ref || ""}`.toLowerCase().includes(f));
  const picked = products.find((p) => String(p.lineId) === pickedLine) || null;

  return (
    <>
      <PageHeader
        eyebrow="Order folder"
        title={<><FolderOpen size={20} style={{ verticalAlign: -3 }} /> {salesOrder.number}</>}
        subtitle={`${salesOrder.customer?.name || ""} · ${summary.products} product${summary.products === 1 ? "" : "s"} · ${summary.withApprovedBom} with an approved BOM · ${summary.withDrawing} with a drawing · ${summary.workOrders} work order${summary.workOrders === 1 ? "" : "s"}`}
        actions={<>
          <Link className="btn btn--ghost" to={`/production/panel-orders/${salesOrder._id}`}>Panels board</Link>
          <Link className="btn btn--ghost" to={`/sales/orders/${salesOrder._id}`}>Sales order</Link>
          <Link className="btn btn--ghost" to="/engineering/packages">All orders</Link>
        </>}
      />
      {summary.offFloor > 0 && (
        <div className="banner warn ofo-note" role="alert"><CircleAlert size={14} /> {summary.offFloor} product{summary.offFloor === 1 ? " has" : "s have"} work orders but no shop-floor group — they sit under “Other” on the shop floor. Set the product’s Group on the Product Master.</div>
      )}

      <Panel title={<span className="ofo-h"><Layers size={15} aria-hidden="true" /> Product BOM &amp; issued material</span>}>
        <div className="ofo-pick">
          <label className="ofo-pick__label" htmlFor="ofo-product">Product</label>
          <select id="ofo-product" className="select" value={pickedLine} onChange={(e) => pick(e.target.value)}>
            <option value="">Choose a product…</option>
            {products.map((p) => <option key={p.lineId} value={p.lineId}>{p.lineNo} · {p.item.sku} — {lineName(p)}{p.package ? ` (${p.package.ref})` : ""}</option>)}
          </select>
        </div>
        {picked ? <LineMaterial soId={salesOrder._id} product={picked} /> : <p className="muted ofo-hint">Pick a product to see its BOM, line by line, against what the store has issued.</p>}
      </Panel>

      <Panel padded={false} title={<span className="ofo-h"><Folder size={15} aria-hidden="true" /> Product folders</span>}
        actions={<label className="opk-search ofo-filter"><Search size={14} aria-hidden="true" /><input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter products" aria-label="Filter products" /></label>}>
        {!shown.length ? <EmptyState title="No products" body={f ? "Nothing matches the filter." : "This order has no lines."} /> : (
          <div className="ofo-folders">
            {shown.map((p) => {
              const k = String(p.lineId);
              const primary = p.boms[0] || null;
              return (
                <details key={k} className="ofo-folder" open={openKeys.has(k)} onToggle={(e) => toggle(k, e.currentTarget.open)} ref={(el) => { refs.current[k] = el; }}>
                  <summary className="ofo-folder__sum">
                    {openKeys.has(k) ? <FolderOpen size={18} aria-hidden="true" /> : <Folder size={18} aria-hidden="true" />}
                    <span className="ofo-folder__no">{p.lineNo}</span>
                    <span className="ofo-folder__name"><b>{lineName(p)}</b><span className="mono-xs muted">{p.item.sku}{p.package ? ` · ${p.package.ref}` : ""}</span></span>
                    <span className="ofo-chips">
                      <span className="ofo-chip">{fmtNum(p.quantity, 0)} ordered</span>
                      <span className={`ofo-chip ${p.shopfloor.named ? "" : "ofo-chip--warn"}`}><Factory size={11} aria-hidden="true" /> {p.shopfloor.label}</span>
                      <span className={`ofo-chip ${p.ready.bom ? "ofo-chip--ok" : primary ? "ofo-chip--warn" : "ofo-chip--off"}`}>{primary ? `BOM ${primary.label} · ${words(primary.status)}` : "No BOM"}</span>
                      <span className={`ofo-chip ${p.ready.design ? "ofo-chip--ok" : p.designs.length ? "ofo-chip--warn" : "ofo-chip--off"}`}>{p.designs.length ? `Drawing ${p.designs[0].number}${p.designs[0].current ? ` ${p.designs[0].current.revisionNo}` : ""}` : "No drawing"}</span>
                      <span className="ofo-chip">{p.workOrders.length ? p.workOrders.map((w) => w.number).join(", ") : "No work order"}</span>
                      {p.material.lines > 0 && <span className={`ofo-chip ${p.material.issuedInFull === p.material.lines ? "ofo-chip--ok" : ""}`}>{p.material.issuedInFull}/{p.material.lines} issued</span>}
                    </span>
                  </summary>
                  {openKeys.has(k) && <FolderBody soId={salesOrder._id} p={p} may={may} onPick={() => pick(k)} onChanged={reload} />}
                </details>
              );
            })}
          </div>
        )}
      </Panel>
    </>
  );
}

function FolderBody({ soId, p, may, onPick, onChanged }) {
  const [adding, setAdding] = useState(null);
  return (
    <div className="ofo-body">
      <div className="ofo-section">
        <h4><Layers size={14} aria-hidden="true" /> Bills of material</h4>
        {!p.boms.length ? <p className="muted">No BOM yet.</p> : (
          <table className="grid-table ofo-table">
            <thead><tr><th>BOM</th><th>Status</th><th className="right">Components</th><th>Used by</th></tr></thead>
            <tbody>{p.boms.map((b) => (
              <tr key={b._id}>
                <td><Link className="mono" to={`/production/boms/${b._id}`}>{b.label}</Link>{b.primary && <span className="opk-tag">primary</span>}{b.orderSpecific && <span className="opk-tag">this order</span>}</td>
                <td><StatusPill value={b.status} /></td>
                <td className="right cell-num">{b.components}</td>
                <td>{[...b.usedBy, ...b.waiting.map((w) => `${w} (waiting)`)].join(", ") || <span className="muted">—</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <div className="ofo-section">
        <h4><PencilRuler size={14} aria-hidden="true" /> Drawings</h4>
        {!p.designs.length ? <p className="muted">No drawing yet.</p> : (
          <table className="grid-table ofo-table">
            <thead><tr><th>Drawing</th><th>Revision</th><th>Used by</th></tr></thead>
            <tbody>{p.designs.map((d) => (
              <tr key={d._id}>
                <td><Link className="mono" to={`/design/packages/${d._id}`}>{d.number}</Link>{d.orderSpecific && <span className="opk-tag">this order</span>}<div className="small muted">{d.title}</div></td>
                <td>{d.current ? <>{d.current.revisionNo} <StatusPill value={d.current.status} /></> : "—"}</td>
                <td>{d.usedBy.join(", ") || <span className="muted">—</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <div className="ofo-section">
        <h4><Factory size={14} aria-hidden="true" /> Work orders</h4>
        {!p.workOrders.length ? <p className="muted">No work order yet on this product.</p> : (
          <table className="grid-table ofo-table">
            <thead><tr><th>Work order</th><th className="right">Qty</th><th>Stage</th><th>Material</th><th className="right">Built</th></tr></thead>
            <tbody>{p.workOrders.map((w) => (
              <tr key={w._id}>
                <td><Link className="mono" to={`/production/work-orders/${w._id}`}>{w.number}</Link></td>
                <td className="right cell-num">{fmtNum(w.quantity, 0)}</td>
                <td>{words(w.productionStage)}</td>
                <td>{words(w.materialStatus)}</td>
                <td className="right cell-num">{fmtNum(w.producedQty, 0)}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      <div className="ofo-actions">
        <button type="button" className="btn btn-sm" onClick={onPick}><Layers size={13} /> BOM &amp; issued for this product</button>
        {may.bom && <button type="button" className="btn btn-sm" onClick={() => setAdding(adding === "bom" ? null : "bom")}><Plus size={13} /> Add approved BOM</button>}
        {may.drawing && <button type="button" className="btn btn-sm" onClick={() => setAdding(adding === "design" ? null : "design")}><Plus size={13} /> Add approved drawing</button>}
        {may.bom && <button type="button" className="btn btn-sm" onClick={() => setAdding(adding === "upload" ? null : "upload")}><FileSpreadsheet size={13} /> Upload BOM (Excel)</button>}
        {may.drawing && <DrawingUpload p={p} onDone={onChanged} />}
      </div>
      {(adding === "bom" || adding === "design") && <AddApproved soId={soId} p={p} kind={adding} onDone={() => { setAdding(null); onChanged?.(); }} />}
      {adding === "upload" && <UploadBom soId={soId} p={p} onDone={() => { setAdding(null); onChanged?.(); }} />}
    </div>
  );
}

/** An approved BOM or drawing of this product (the order's own first, else the library). */
function AddApproved({ soId, p, kind, onDone }) {
  const toast = useToast();
  const { data: opts, loading } = useResource("/order-packages/new/options", { salesOrder: soId, line: p.lineId });
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const have = new Set((kind === "bom" ? p.boms : p.designs).map((x) => String(x._id)));
  /* The package's own approved ones and the product's library (approved only), less what the folder already holds. */
  const all = kind === "bom" ? [...(opts?.boms || []), ...(opts?.library?.boms || [])] : [...(opts?.designs || []), ...(opts?.library?.designs || [])];
  const list = all.filter((x, i) => !have.has(String(x._id)) && all.findIndex((y) => String(y._id) === String(x._id)) === i);
  const add = async () => {
    setBusy(true);
    try {
      if (p.package) await api.post(`/order-packages/${p.package._id}/${kind === "bom" ? "boms" : "designs"}`, kind === "bom" ? { bom: pick } : { design: pick });
      else await api.post("/order-packages/new", { salesOrder: soId, lineId: p.lineId, ...(kind === "bom" ? { bomId: pick } : { designPackageId: pick }) });
      toast.success(kind === "bom" ? "BOM added to the product's folder" : "Drawing added to the product's folder");
      onDone?.();
    } catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
    finally { setBusy(false); }
  };
  if (loading && !opts) return <Skeleton height={40} />;
  if (!list.length) return <p className="muted ofo-hint">No other approved {kind === "bom" ? "BOM" : "drawing"} of {p.item.sku} is available{kind === "bom" ? " — upload one, or have a draft approved" : " — upload one on the work order"}.</p>;
  return (
    <div className="ofo-add">
      <select className="select" value={pick} onChange={(e) => setPick(e.target.value)} aria-label={kind === "bom" ? "Approved BOM" : "Approved drawing"}>
        <option value="">{kind === "bom" ? "Choose an approved BOM…" : "Choose an approved drawing…"}</option>
        {list.map((x) => <option key={x._id} value={x._id}>{kind === "bom" ? `${x.number} v${x.version} — ${x.componentCount ?? x.components ?? ""} component(s)${x.customerName ? ` · ${x.customerName}` : ""}` : `${x.number} — ${x.title || ""}${x.revisionNo ? ` · ${x.revisionNo}` : ""}`}</option>)}
      </select>
      <button type="button" className="btn btn-signal btn-sm" disabled={!pick || busy} onClick={add}><Plus size={13} /> Add</button>
    </div>
  );
}

/** Upload this product's BOM from Excel: preview, then saved as a draft BOM in its folder. */
function UploadBom({ soId, p, onDone }) {
  const toast = useToast();
  const [pv, setPv] = useState(null);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const read = async (f) => {
    setBusy(true); setErr(null); setPv(null); setFile(f);
    try {
      const fd = new FormData(); fd.append("file", f); fd.append("quantity", "1");
      const res = await api.post("/bom-engineering/upload-preview", fd);
      const out = res.data?.data ?? res.data;
      if (out.template?.kind === "ORDER") throw new Error("This file is a work order's BOM (quantities for that order). Upload a standard BOM file or the blank format — quantities per one unit.");
      if (out.template?.productSku && p.item.sku && out.template.productSku !== String(p.item.sku).toUpperCase()) throw new Error(`This file is for ${out.template.productSku}, not ${p.item.sku}.`);
      setPv(out);
    } catch (e) { setErr(e.response?.data?.error?.message || e.message); }
    finally { setBusy(false); }
  };
  const lines = pv?.lines || [];
  const good = lines.filter((l) => l.resolved);
  const bad = lines.filter((l) => !l.resolved);
  const makes = Number(pv?.template?.makes) || 1;
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const res = await api.post(`/order-packages/order/${soId}/lines/${p.lineId}/bom`, {
        filename: file?.name,
        components: good.map((l) => ({ item: l.item._id, quantity: Math.round((Number(l.quantity) / makes) * 1e6) / 1e6, scrapPct: Number(l.scrapPct) || 0, remarks: l.remarks || undefined })),
      });
      const out = res.data?.data ?? res.data;
      toast.success(out.bom.created ? `Draft BOM ${out.bom.label} saved in ${out.package?.ref || "the folder"} — open it to send for approval` : `Same as ${out.bom.label} — that BOM is in the folder`);
      onDone?.();
    } catch (e) { setErr(e.response?.data?.error?.message || e.message); }
    finally { setBusy(false); }
  };
  return (
    <div className="ofo-upload">
      <div className="ofo-add">
        <label className="btn btn-sm" style={{ cursor: "pointer" }}><Upload size={13} /> {file ? "Choose another file" : "Choose the BOM file"}
          <input type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) read(f); }} />
        </label>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => downloadXlsx(`/bom-engineering/template?product=${p.item._id}`, "BOM-format.xlsx").catch((e) => toast.error(e.message))}>Download format</button>
        <span className="muted small">Quantities per one {p.item.sku || "unit"}. Saved as a draft — approved through the normal BOM approval.</span>
      </div>
      {busy && <Skeleton height={36} />}
      {err && <div className="dsk-error" role="alert"><CircleAlert size={14} /> {err}</div>}
      {pv && (
        <div className="ofo-preview">
          <p className="small">
            <b>{good.length}</b> of {lines.length} row(s) matched{pv.file?.sheet ? ` — sheet “${pv.file.sheet}”, headings on row ${pv.file.headerRow}` : ""}.
            {(pv.skipped || []).length > 0 && <> {pv.skipped.length} heading/total row(s) set aside: {pv.skipped.slice(0, 4).map((s) => `row ${s.row} “${s.text}”`).join(", ")}{pv.skipped.length > 4 ? " …" : ""}.</>}
          </p>
          {bad.length > 0 && (
            <div className="banner warn ofo-note"><CircleAlert size={14} /> {bad.length} row(s) need fixing before the BOM can be saved:
              <ul>{bad.slice(0, 8).map((l) => <li key={l.row}>Row {l.row}: {l.rawSku || l.rawName} — {(l.problems || []).join(", ")}</li>)}</ul>
            </div>
          )}
          {good.length > 0 && (
            <table className="grid-table ofo-table">
              <thead><tr><th>Item</th><th className="right">Qty per unit</th><th className="right">Scrap %</th></tr></thead>
              <tbody>{good.slice(0, 200).map((l) => <tr key={`${l.row}-${l.item._id}`}><td><span className="mono-xs">{l.item.sku}</span> {l.item.name}</td><td className="right cell-num">{fmtNum(Number(l.quantity) / makes, 3)}</td><td className="right cell-num">{l.scrapPct || 0}</td></tr>)}</tbody>
            </table>
          )}
          <button type="button" className="btn btn-signal btn-sm" disabled={busy || !good.length || bad.length > 0} onClick={save}>Save as this order's BOM (draft)</button>
        </div>
      )}
    </div>
  );
}

/** A drawing for this product, sent for Design approval on its open work order. */
function DrawingUpload({ p, onDone }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const wo = p.workOrders.find((w) => !["COMPLETED", "CLOSED", "CANCELLED"].includes(w.status)) || null;
  if (!wo) return <span className="muted small" title="A drawing is uploaded on the product's work order">Upload a drawing once the work order is raised</span>;
  const send = async (files) => {
    if (!files.length) return;
    const fd = new FormData(); files.forEach((f) => fd.append("files", f));
    setBusy(true);
    try { await uploadFiles(`/workflow/work-orders/${wo._id}/design-upload`, fd); toast.success(`Drawing sent for approval on ${wo.number} — it joins the folder once approved`); onDone?.(); }
    catch (err) { toast.error(err.response?.data?.error?.message || err.message || "Could not upload the drawing"); }
    finally { setBusy(false); }
  };
  return (
    <label className="btn btn-sm" style={{ cursor: "pointer" }} aria-disabled={busy}><Upload size={13} /> {busy ? "Uploading…" : "Upload drawing"}
      <input type="file" multiple hidden onChange={(e) => { const f = [...(e.target.files || [])]; e.target.value = ""; send(f); }} />
    </label>
  );
}

/** One product's BOM against what the store has issued. */
function LineMaterial({ soId, product }) {
  const { data, loading, error } = useResource(`/order-packages/order/${soId}/lines/${product.lineId}/material`, undefined, { live: ["WorkOrder", "MaterialIssue"] });
  if (loading && !data) return <Skeleton height={120} />;
  if (error && !data) return <p className="dsk-error">{error.message}</p>;
  if (!data) return null;
  const t = data.totals;
  return (
    <div className="ofo-mat">
      <div className="ofo-mat__head">
        <b>{product.item.sku} — {product.item.name}</b>
        <span className="muted small">
          {data.source === "WORK_ORDERS" ? `From ${data.workOrders.join(", ")}${data.bom ? ` · ${data.bom}` : ""}` : data.bom ? `From ${data.bom} for ${fmtNum(data.line.quantity, 0)} — no work order yet, nothing issued` : "No BOM yet"}
        </span>
        {t.lines > 0 && <span className="ofo-chips"><span className="ofo-chip ofo-chip--ok">{t.issuedInFull} issued in full</span><span className="ofo-chip">{t.partly} part</span><span className="ofo-chip ofo-chip--off">{t.notIssued} not issued</span></span>}
        {data.workOrders.length > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => downloadXlsx(`/bom-engineering/work-orders/${product.workOrders[0]._id}/bom/export`).catch(() => {})}><FileSpreadsheet size={13} /> Excel</button>}
      </div>
      {!data.rows.length ? <p className="muted">Nothing to show yet.</p> : (
        <div className="table-wrap">
          <table className="grid-table ofo-table">
            <thead><tr><th>Material</th><th>UOM</th><th className="right">Required</th><th className="right">Issued</th><th className="right">Returned</th><th className="right">Balance to issue</th><th /></tr></thead>
            <tbody>{data.rows.map((r) => (
              <tr key={r.item?._id || r.item?.sku}>
                <td><span className="mono-xs">{r.item?.sku}</span> {r.item?.name}</td>
                <td>{r.uom}</td>
                <td className="right cell-num">{fmtNum(r.required, 3)}</td>
                <td className="right cell-num">{fmtNum(r.issued, 3)}</td>
                <td className="right cell-num">{r.returned ? fmtNum(r.returned, 3) : "—"}</td>
                <td className={`right cell-num${r.balance > 0 ? " ofo-due" : ""}`}>{fmtNum(r.balance, 3)}</td>
                <td><span className={`ofo-chip ${r.state === "ISSUED" ? "ofo-chip--ok" : r.state === "PART" ? "" : "ofo-chip--off"}`}>{r.state === "ISSUED" ? "issued" : r.state === "PART" ? "part" : "not issued"}</span></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default OrderFolder;
