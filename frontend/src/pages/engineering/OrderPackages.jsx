import { lineHandoff } from "./lineHandoff.js";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Layers, PencilRuler, Factory, Search, AlertTriangle, Info, Star, Plus, GitBranch, LayoutGrid, List, ArrowRight } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, StatusPill, Select, Field, fmtDate, fmtNum, fmtDateTime } from "../../components/primitives.jsx";
import "../../styles/order-packages.css";
import "../../styles/tower.css";
import "../../styles/easy-workspace.css";
import NewFullPackageDialog from "../../components/NewFullPackageDialog.jsx";
import { OrderFolderList } from "./OrderFolder.jsx";

/**
 * Order packages (round 99).
 *
 * One reference per customer sales-order line — PKG/2026/00031-1 — over two faces:
 *   BOM & Design package   the BOM(s) and drawing(s) this order is built to
 *   WO package             the work orders building it
 *
 * The screen only reads and records. Approving a BOM or drawing, attaching it to a work order and
 * releasing the work order all stay where they were (BOM screen, Design packages, the work order).
 */

const stage = (s) => String(s || "").toLowerCase().replace(/_/g, " ");
const SOURCE = { LIBRARY: "from library", ORDER: "made for this order", REVISION: "revision for this order", INQUIRY: "settled on the inquiry", INHERITED: "from the line's first WO", BACKFILL: "recorded from the WO", WORK_ORDER: "on a work order" };

function Handoff({ pkg }) {
  const h = lineHandoff(pkg);
  const { can } = useAuth();
  return <section className="opk-overview" aria-label="Order line handoff">
    <div className="opk-next">
      <div><strong>{h.team}</strong><h2>{h.action}</h2>
        <span>{h.open} open jobs {h.due && " · Next due " + fmtDate(h.due)}</span>
      </div>
      {h.job && can("production.read") && <Link className="btn btn--primary" to={"/production/work-orders/" + h.job._id}>Open {h.job.number}</Link>}
    </div>
    <dl>
      <div><dt>Primary BOM</dt><dd>{h.primary?.label || "Not selected"}</dd></div>
      <div><dt>Made</dt><dd>{fmtNum(h.made, 3)}</dd></div>
      <div><dt>Dispatched</dt><dd>{fmtNum(h.dispatched, 3)}</dd></div>
      <div><dt>Order less job dispatches</dt><dd>{fmtNum(h.remaining, 3)}</dd></div>
    </dl>
    <p>Job figures exclude cancelled work and deliveries directly from stock. Check the sales order for final delivery balances.</p>
  </section>;
}

export function OrderPackageList() {
  const [q, setQ] = useState("");
  const [layout, setLayout] = useState("cards");
  /* Round 102: a new full package (BOM + drawing) — production and design only. */
  const { can } = useAuth();
  const mayCreate = can("production.create", "design.update");
  const [creating, setCreating] = useState(false);
  /* Round 113: orders as folders first (a folder per product inside); every line in one list second. */
  const [view, setView] = useState("orders");
  const params = useMemo(() => ({ q: q.trim() || undefined, limit: 100 }), [q]);
  const { data, loading } = useResource(view === "lines" ? "/order-packages" : null, params, { live: ["OrderPackage", "WorkOrder", "Bom", "DesignPackage"] });
  const rows = data || [];
  return (
    <>
      <PageHeader
        eyebrow="Engineering"
        title="Order packages"
        subtitle="Each customer order line under one reference: the BOM & Design package it is built to, and the WO package building it."
        actions={mayCreate ? (
          <button type="button" className="btn btn--primary" onClick={() => setCreating(true)}>
            <Plus size={14} /> New full package
          </button>
        ) : null}
      />
      <NewFullPackageDialog open={creating} onClose={() => setCreating(false)} />
      <div className="twr-tabs" role="tablist" aria-label="Order packages view">
        <button type="button" role="tab" aria-selected={view === "orders"} className={`twr-tab${view === "orders" ? " is-on" : ""}`} onClick={() => setView("orders")}>Orders (folders)</button>
        <button type="button" role="tab" aria-selected={view === "lines"} className={`twr-tab${view === "lines" ? " is-on" : ""}`} onClick={() => setView("lines")}>All lines</button>
      </div>
      {view === "orders" ? <OrderFolderList /> : (
      <Panel padded={false}>
        <div className="opk-filters" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <label className="opk-search"><Search size={14} aria-hidden="true" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Reference, order, customer or product" aria-label="Search packages" />
          </label>
          <div className="prod-view-toggle" role="group" aria-label="View layout">
            <button type="button" className={layout === "cards" ? "is-on" : ""} onClick={() => setLayout("cards")}><LayoutGrid size={13} /> Cards</button>
            <button type="button" className={layout === "list" ? "is-on" : ""} onClick={() => setLayout("list")}><List size={13} /> List</button>
          </div>
        </div>
        {loading && !data ? (
          <div className="stack" style={{ padding: 12 }}>{[0, 1, 2].map((i) => <Skeleton key={i} height={40} />)}</div>
        ) : !rows.length ? (
          <EmptyState title="No packages" body={q ? "Nothing matches that search." : "A package opens when the first work order is raised on an order line."} />
        ) : layout === "cards" ? (
          <div className="prod-card-grid">
            {rows.map((r) => (
              <article key={r._id} className="prod-card">
                <div className="prod-card__head">
                  <div style={{ minWidth: 0 }}>
                    <Link to={`/engineering/packages/${r._id}`} className="prod-card__id">{r.ref}</Link>
                    <div className="prod-card__sub">{r.salesOrder?.number} · line {r.lineNo}{r.customer?.name ? ` · ${r.customer.name}` : ""}</div>
                  </div>
                  <span className="prod-card__floor">Qty {fmtNum(r.quantity, 0)}</span>
                </div>
                <div className="prod-card__product">
                  <strong>{r.item?.name || "—"}</strong>
                  {r.item?.sku && <span className="mono-xs">{r.item.sku}</span>}
                </div>
                <div className="prod-card__metrics">
                  <div className="prod-card__metric">
                    <small>BOMs</small>
                    <strong>{r.boms.count ? `${r.boms.approved}/${r.boms.count} approved` : "None yet"}</strong>
                  </div>
                  <div className="prod-card__metric">
                    <small>Drawings</small>
                    <strong>{r.designs.count || "None yet"}</strong>
                  </div>
                </div>
                <div className="prod-card__foot">
                  <div className="prod-card__chips">
                    {r.workOrders.length ? r.workOrders.map((w) => (
                      <Link key={w._id} className="prod-card__chip" to={`/production/work-orders/${w._id}`} title={stage(w.stage)}>{w.number}</Link>
                    )) : <span className="muted" style={{ fontSize: 12 }}>No WO yet</span>}
                  </div>
                  <Link className="btn btn--ghost btn--sm" to={`/engineering/packages/${r._id}`}>Open <ArrowRight size={12} /></Link>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="grid-table grid-table--stack">
              <thead><tr><th>Package</th><th>Order</th><th>Customer</th><th>Product</th><th className="cell-num">Qty</th><th>BOMs</th><th>Drawings</th><th>Work orders</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id}>
                    <td data-label="Package"><Link to={`/engineering/packages/${r._id}`} className="mono">{r.ref}</Link></td>
                    <td data-label="Order">{r.salesOrder?.number} · line {r.lineNo}</td>
                    <td data-label="Customer">{r.customer?.name || "—"}</td>
                    <td data-label="Product"><span className="mono-xs">{r.item?.sku}</span> {r.item?.name}</td>
                    <td data-label="Qty" className="cell-num">{fmtNum(r.quantity, 0)}</td>
                    <td data-label="BOMs">{r.boms.count ? `${r.boms.approved}/${r.boms.count} approved` : <span className="muted">none yet</span>}</td>
                    <td data-label="Drawings">{r.designs.count || <span className="muted">none yet</span>}</td>
                    <td data-label="Work orders">
                      {r.workOrders.length ? r.workOrders.map((w) => (
                        <Link key={w._id} className="opk-wo" to={`/production/work-orders/${w._id}`} title={stage(w.stage)}>{w.number}</Link>
                      )) : <span className="muted">none</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      )}
    </>
  );
}

function Checks({ checks }) {
  if (!checks?.length) return <p className="opk-ok">BOMs, drawings and work orders agree.</p>;
  return (
    <ul className="opk-checks">
      {checks.map((c, i) => (
        <li key={i} className={`opk-check opk-check--${c.level}`}>
          {c.level === "warn" ? <AlertTriangle size={14} aria-hidden="true" /> : <Info size={14} aria-hidden="true" />}
          <span>{c.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Picks from the product's approved library (the same list the work order offers). */
function AddFromLibrary({ pkg, kind, onDone }) {
  const toast = useToast();
  const firstWo = pkg.workOrders[0]?._id;
  const { data: opts } = useResource(firstWo ? `/workflow/work-orders/${firstWo}/engineering-options` : null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const inPkg = new Set((kind === "bom" ? pkg.boms : pkg.designs).map((x) => String(x._id)));
  const list = ((kind === "bom" ? opts?.library?.boms : opts?.library?.designs) || []).filter((x) => !inPkg.has(String(x._id)));
  if (!firstWo) return <p className="muted small">Raise a work order on this line first; the library is offered from it.</p>;
  if (!list.length) return <p className="muted small">No other approved {kind === "bom" ? "BOM" : "drawing"} of this product is available.</p>;
  const add = async () => {
    setBusy(true);
    try {
      await api.post(`/order-packages/${pkg._id}/${kind === "bom" ? "boms" : "designs"}`, kind === "bom" ? { bom: pick } : { design: pick });
      toast.success(kind === "bom" ? "BOM added to the package" : "Drawing added to the package");
      setPick("");
      onDone?.();
    } catch (err) {
      toast.error(err.response?.data?.error?.message || err.message);
    } finally { setBusy(false); }
  };
  return (
    <div className="field-row">
      <Field label={kind === "bom" ? "Add an approved BOM" : "Add an approved drawing"} hint="Same product only. Another customer's order documents are not offered.">
        <Select value={pick} onChange={(e) => setPick(e.target.value)} options={list.map((x) => ({
          value: x._id,
          label: kind === "bom"
            ? `${x.number} v${x.version} — ${x.componentCount} component(s)${x.isDefault ? " · product default" : ""}${x.customerName ? ` · ${x.customerName}` : ""}`
            : `${x.number} — ${x.title}${x.customerName ? ` · ${x.customerName}` : ""}`,
        }))} />
      </Field>
      <button type="button" className="btn btn-signal" style={{ alignSelf: "end" }} disabled={busy || !pick} onClick={add}><Plus size={14} /> Add</button>
    </div>
  );
}

export function OrderPackageDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const { data: p, loading, reload } = useResource(`/order-packages/${id}`, undefined, { live: ["OrderPackage", "WorkOrder", "Bom", "DesignPackage", "DesignRevision"] });
  const [adding, setAdding] = useState(null);
  const mayBom = can("production.create");
  const mayDrawing = can("design.update", "production.create");

  if (loading && !p) return <Skeleton height={360} />;
  if (!p) return <EmptyState title="Package not found" />;

  const primary = async (bomId) => {
    try { await api.post(`/order-packages/${p._id}/boms/${bomId}/primary`); toast.success("Primary BOM set"); reload(); }
    catch (err) { toast.error(err.response?.data?.error?.message || err.message); }
  };

  return (
    <>
      <PageHeader
        eyebrow="Order package"
        title={p.ref}
        subtitle={`${p.salesOrder?.number} line ${p.lineNo} · ${p.customer?.name || ""}${p.customer?.code ? ` (${p.customer.code})` : ""} · ${p.item?.sku} ${p.item?.name || ""} · ${fmtNum(p.quantity, 0)} ordered, ${fmtNum(p.planned, 0)} on work orders`}
        actions={<Link className="btn btn--ghost" to="/engineering/packages">All packages</Link>}
      />

      <Handoff pkg={p} />
      <Panel title="Checks">
        <Checks checks={p.checks} />
      </Panel>

      <div className="opk-grid">
        <Panel
          title={<span className="opk-face"><Layers size={15} aria-hidden="true" /> BOM &amp; Design package · {p.ref}</span>}
        >
          <h4 className="opk-h"><Layers size={14} aria-hidden="true" /> Bills of material</h4>
          {!p.boms.length ? <p className="muted">No BOM yet. The first one attached on a work order of this line, or added here, joins the package.</p> : (
            <div className="table-wrap">
              <table className="grid-table grid-table--stack">
                <thead><tr><th>BOM</th><th>Status</th><th>Role</th><th>Came from</th><th>Used by</th><th /></tr></thead>
                <tbody>
                  {p.boms.map((b) => (
                    <tr key={b._id}>
                      <td data-label="BOM"><Link to={`/production/boms/${b._id}`} className="mono">{b.label}</Link>{b.orderSpecific && <span className="opk-tag">this order</span>}</td>
                      <td data-label="Status"><StatusPill value={b.status} />{b.superseded && <span className="opk-tag opk-tag--muted">superseded</span>}</td>
                      <td data-label="Role">{b.role === "PRIMARY" ? <><Star size={12} aria-hidden="true" /> primary</> : "alternate"}</td>
                      <td data-label="Came from">{SOURCE[b.source] || b.source}{b.addedByName ? ` · ${b.addedByName}` : ""}</td>
                      <td data-label="Used by">{[...b.usedBy, ...b.waiting.map((w) => `${w} (waiting)`)].join(", ") || <span className="muted">—</span>}</td>
                      <td>{mayBom && b.role !== "PRIMARY" && b.recorded && b.status === "APPROVED" && <button type="button" className="btn btn--sm btn--ghost" onClick={() => primary(b._id)}>Make primary</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {mayBom && (adding === "bom"
            ? <AddFromLibrary pkg={p} kind="bom" onDone={() => { setAdding(null); reload(); }} />
            : <button type="button" className="btn btn--sm" onClick={() => setAdding("bom")}><Plus size={13} /> Add a BOM from the library</button>)}

          <h4 className="opk-h"><PencilRuler size={14} aria-hidden="true" /> Drawings</h4>
          <p className="muted small">Open the drawing revision to attach specifications and supporting files. Compare it with the revision used by each job before adopting a change.</p>
          {!p.designs.length ? <p className="muted">No drawing yet. A drawing uploaded on a work order of this line becomes this order's own design ({p.ref.replace(/^PKG\//, "DSG/")}).</p> : (
            <div className="table-wrap">
              <table className="grid-table grid-table--stack">
                <thead><tr><th>Design</th><th>Current revision</th><th>Approved revisions</th><th>Came from</th><th>Used by</th></tr></thead>
                <tbody>
                  {p.designs.map((d) => (
                    <tr key={d._id}>
                      <td data-label="Design"><Link to={`/design/packages/${d._id}`} className="mono">{d.number}</Link>{d.orderSpecific ? <span className="opk-tag">this order</span> : <span className="opk-tag opk-tag--muted">library</span>}<div className="small muted">{d.title}</div></td>
                      <td data-label="Current revision">{d.current ? <>{d.current.revisionNo} <StatusPill value={d.current.status} /></> : "—"}</td>
                      <td data-label="Approved revisions">{d.revisions.filter((r) => r.status === "APPROVED").map((r) => r.revisionNo).join(", ") || "—"}</td>
                      <td data-label="Came from">
                        {SOURCE[d.source] || d.source}
                        {d.derivedFrom?.package && <div className="small muted"><GitBranch size={11} aria-hidden="true" /> started from <Link to={`/design/packages/${d.derivedFrom.package}`}>library drawing</Link>{d.derivedFrom.revisionNo ? ` ${d.derivedFrom.revisionNo}` : ""}</div>}
                      </td>
                      <td data-label="Used by">{d.usedBy.join(", ") || <span className="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {mayDrawing && (adding === "design"
            ? <AddFromLibrary pkg={p} kind="design" onDone={() => { setAdding(null); reload(); }} />
            : <button type="button" className="btn btn--sm" onClick={() => setAdding("design")}><Plus size={13} /> Add a drawing from the library</button>)}
        </Panel>

        <Panel title={<span className="opk-face"><Factory size={15} aria-hidden="true" /> WO package · {p.ref}</span>}>
          {!p.workOrders.length ? <p className="muted">No work order yet on this line.</p> : (
            <div className="table-wrap">
              <table className="grid-table grid-table--stack">
                <thead><tr><th>Work order</th><th className="cell-num">Qty</th><th>Stage</th><th>BOM</th><th>Drawing</th><th>Material</th><th className="cell-num">Made</th><th>Required by</th></tr></thead>
                <tbody>
                  {p.workOrders.map((w) => (
                    <tr key={w._id}>
                      <td data-label="Work order"><Link to={`/production/work-orders/${w._id}`} className="mono">{w.number}</Link>{w.frozen && <span className="opk-tag opk-tag--muted">frozen</span>}</td>
                      <td data-label="Qty" className="cell-num">{fmtNum(w.quantity, 0)}</td>
                      <td data-label="Stage">{stage(w.productionStage)}</td>
                      <td data-label="BOM">{w.bom ? <><Link to={"/production/boms/" + w.bom._id}>{w.bom.label}</Link>{p.boms.some(b => b.role === "PRIMARY" && String(b._id) !== String(w.bom._id)) && <div className="small">Different from primary</div>}{w.bomCustomised && <span className="opk-tag opk-tag--muted">changed for this WO</span>}</> : w.pendingBom ? <span className="muted">{w.pendingBom.label} awaiting approval</span> : <span className="muted">none</span>}</td>
                      <td data-label="Drawing">{w.design ? <Link to={"/design/packages/" + w.design._id}>{w.design.number} {w.design.revisionNo}</Link> : <span className="muted">none</span>}{w.designUpdateAvailable && <div className="small">{w.designUpdateAvailable} waiting</div>}</td>
                      <td data-label="Material">{stage(w.materialStatus)}</td>
                      <td data-label="Made" className="cell-num">{fmtNum(w.producedQty, 0)}</td>
                      <td data-label="Required by">{fmtDate(w.requiredBy)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <Panel title="History">
        {!p.events.length ? <p className="muted">Nothing recorded yet.</p> : (
          <ul className="opk-events">
            {p.events.map((e, i) => <li key={i}><span className="muted">{fmtDateTime(e.at)}</span> {e.text}{e.byName ? <span className="muted"> · {e.byName}</span> : null}</li>)}
          </ul>
        )}
      </Panel>
    </>
  );
}

export default OrderPackageList;
