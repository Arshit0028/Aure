import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, RefreshCw, Check, CheckCheck, FileSpreadsheet, Layers, LayoutGrid, Search, CircleAlert, ListChecks, PackageOpen } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { openWorkOrder, acceptOrder } from "../../api/workflowApi.js";
import { PageHeader, Panel, Skeleton, Modal, Field, Select, TextInput, EmptyState, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import AcceptOrderDialog from "../../components/AcceptOrderDialog.jsx";
import "../../styles/material-plan.css";
import "../../styles/wo-queue.css";
import "../../styles/accept-order.css";

/**
 * Plant flow › Work order queue (/workflow) — round 65.
 *
 * One place to track every work order: where it stands (engineering, material, production,
 * inspection, closure), what holds it up and when it is due. Sales orders, purchase requisitions and
 * RFQs are no longer listed here: each has its own desk, and seeing them twice made people think
 * there were two of each.
 *
 * Production (production.create / update) also gets "Lines to open": confirmed order lines that still
 * need a work order — accept the order, upload the line's BOM, or open (or split) a work order. That
 * was the "Confirmed orders" board; it is the only place a work order is opened from an order line,
 * so it stays, for the people who do it.
 *
 * Round 116: "Accept & open all" accepts the order and opens a work order for every line still to
 * plan, in one step (components/AcceptOrderDialog.jsx, services/orderAcceptance.js) — each on its
 * product's shop floor, shown per line. One line at a time stays for splitting a line.
 */

const STAGE = {
  ORDER_RECEIVED: ["Order received", "neutral"],
  ENGINEERING: ["Engineering", "warn"],
  READY_FOR_PRODUCTION: ["Ready to release", "info"],
  MATERIAL_CHECK: ["Material check", "info"],
  MATERIAL_SHORTAGE: ["Material short", "bad"],
  MATERIAL_READY: ["Material ready", "good"],
  IN_PRODUCTION: ["In production", "good"],
  COMPLETED: ["Built", "good"],
  INSPECTION: ["Inspection", "info"],
  QC_PASSED: ["QC passed", "good"],
  INVOICING: ["Invoicing", "info"],
  CLOSED: ["Closed", "neutral"],
  CANCELLED: ["Cancelled", "neutral"],
  AWAITING_PRODUCTION: ["Awaiting production", "info"],
};
const Chip = ({ stage }) => {
  const [label, tone] = STAGE[stage] || [String(stage || "—").toLowerCase().replace(/_/g, " "), "neutral"];
  return <span className={`s-chip s-chip--${tone}`}>{label}</span>;
};

const DONE = ["COMPLETED", "INSPECTION", "QC_PASSED", "INVOICING", "CLOSED", "CANCELLED"];
const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const isLate = (wo) => Boolean(wo.requiredBy) && !DONE.includes(wo.productionStage) && new Date(wo.requiredBy) < today();

/** The queue's filters: each a test on a work order, with its count shown on the chip. */
const FILTERS = [
  { key: "open", label: "Open", test: (w) => !DONE.includes(w.productionStage) },
  { key: "engineering", label: "Engineering", test: (w) => ["ORDER_RECEIVED", "ENGINEERING", "READY_FOR_PRODUCTION"].includes(w.productionStage) },
  { key: "material", label: "Waiting on material", test: (w) => ["MATERIAL_CHECK", "MATERIAL_SHORTAGE"].includes(w.productionStage) },
  { key: "ready", label: "Material ready", test: (w) => w.productionStage === "MATERIAL_READY" },
  { key: "production", label: "In production", test: (w) => w.productionStage === "IN_PRODUCTION" },
  { key: "late", label: "Late", test: isLate, tone: "bad" },
  { key: "done", label: "Built & after", test: (w) => DONE.includes(w.productionStage) && w.productionStage !== "CANCELLED" },
  { key: "all", label: "All", test: () => true },
];

const PRIORITY_TONE = { URGENT: "bad", HIGH: "warn" };

export default function WorkflowBoard() {
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const canOpenWo = can("production.create", "admin.update");
  const [view, setView] = useState("queue");
  const [filter, setFilter] = useState("open");
  const [search, setSearch] = useState("");
  const [openFor, setOpenFor] = useState(null); // { order, line }
  const [form, setForm] = useState({ quantity: "", priority: "NORMAL", requiredBy: "" });
  const [busy, setBusy] = useState(false);
  const [acceptFor, setAcceptFor] = useState(null); // the order being accepted and opened in one go

  const workOrders = useResource("/workflow/work-orders", { search: search || undefined, limit: 200 }, { live: true });
  const orders = useResource("/workflow/orders", { search: search || undefined, limit: 60 }, { skip: !canOpenWo, live: true });

  /* What is left on a line after its work orders (a line can be split: 3 now, 4 later). */
  const lineWos = (line) => line.workOrders || (line.workOrder ? [line.workOrder] : []);
  const leftOn = (line) => (line.remainingQty != null ? Number(line.remainingQty)
    : Math.max(0, Number(line.quantity || 0) - lineWos(line).reduce((s, w) => s + Number(w.quantity || 0), 0)));

  const rows = workOrders.data || [];
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.key, rows.filter(f.test).length])), [rows]);
  const shown = useMemo(() => rows.filter((FILTERS.find((f) => f.key === filter) || FILTERS[0]).test), [rows, filter]);
  const toOpen = useMemo(() => (orders.data || [])
    .map((o) => ({ ...o, open: (o.lines || []).filter((l) => leftOn(l) > 0) }))
    .filter((o) => o.open.length > 0), [orders.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const linesToOpen = toOpen.reduce((n, o) => n + o.open.length, 0);

  const startWorkOrder = (order, line) => {
    setOpenFor({ order, line });
    setForm({
      quantity: String(leftOn(line) || ""),
      priority: order.priority || "NORMAL",
      requiredBy: (line.deliveryDate || order.deliveryDate || order.promisedDate || "").slice?.(0, 10) || "",
    });
  };
  const confirmWorkOrder = async () => {
    setBusy(true);
    try {
      const { data } = await openWorkOrder(openFor.order._id, { lineId: openFor.line._id, quantity: Number(form.quantity), priority: form.priority, requiredBy: form.requiredBy || undefined });
      setOpenFor(null);
      navigate(`/workflow/work-orders/${data._id}`);
    } catch (err) {
      toast.error(err.message || "Could not open the work order");
    } finally { setBusy(false); }
  };
  const accept = async (order) => {
    setBusy(true);
    try { await acceptOrder(order._id, {}); orders.reload(); } catch (err) { toast.error(err.message || "Could not accept the order"); } finally { setBusy(false); }
  };

  const active = view === "queue" ? workOrders : orders;

  return (
    <>
      <PageHeader
        eyebrow="Plant flow"
        title="Work order queue"
        subtitle="Every work order and where it stands — engineering, material, production — with what holds it up and when it is due."
        actions={
          <>
            <form className="woq-search" role="search" onSubmit={(e) => e.preventDefault()}>
              <Search size={14} aria-hidden="true" />
              <TextInput value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Work order, sales order or PO number" aria-label="Search work orders" />
            </form>
            <button className="btn btn-ghost" onClick={() => active.reload()} disabled={active.loading}><RefreshCw size={14} aria-hidden="true" /> Refresh</button>
          </>
        }
      />

      {canOpenWo && (
        <div className="woq-views" role="tablist" aria-label="View">
          <button type="button" role="tab" aria-selected={view === "queue"} className={`woq-view${view === "queue" ? " is-on" : ""}`} onClick={() => setView("queue")}>
            <ListChecks size={15} aria-hidden="true" /> Queue <b>{counts.open ?? 0}</b>
          </button>
          <button type="button" role="tab" aria-selected={view === "open"} className={`woq-view${view === "open" ? " is-on" : ""}`} onClick={() => setView("open")}>
            <PackageOpen size={15} aria-hidden="true" /> Lines to open <b className={linesToOpen ? "is-warn" : ""}>{orders.data ? linesToOpen : "…"}</b>
          </button>
        </div>
      )}

      {view === "queue" && (
        <>
          <div className="woq-filters" role="tablist" aria-label="Which work orders">
            {FILTERS.map((f) => (
              <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} onClick={() => setFilter(f.key)}
                className={`woq-filter${filter === f.key ? " is-on" : ""}${f.tone === "bad" && counts[f.key] ? " is-bad" : ""}`}>
                {f.label} <span className="woq-n">{counts[f.key] ?? 0}</span>
              </button>
            ))}
          </div>

          <Panel padded={false}>
            {workOrders.loading && !workOrders.data ? <Skeleton height={280} />
              : workOrders.error && !workOrders.data ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {workOrders.error.message || "The queue could not be loaded."}</div>
                : !shown.length ? (
                  <div style={{ padding: 24 }}>
                    <EmptyState title={filter === "open" ? "No open work orders" : "Nothing here"}
                      body={canOpenWo ? "Work orders are opened against confirmed order lines — see Lines to open." : "Work orders appear here as Production opens them."} />
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table className="grid-table woq-table grid-table--stack">
                      <thead>
                        <tr>
                          <th>Work order</th>
                          <th>Item</th>
                          <th className="right">Built / qty</th>
                          <th>Sales order</th>
                          <th>Engineering</th>
                          <th>Stage</th>
                          <th>Material</th>
                          <th>Due</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((wo) => {
                          const late = isLate(wo);
                          const built = Number(wo.producedQty || 0);
                          const pct = Math.min(100, (built / (Number(wo.quantity) || 1)) * 100);
                          return (
                            <tr key={wo._id} className={`clickable${late ? " woq-late" : ""}`} onClick={() => navigate(`/workflow/work-orders/${wo._id}`)}>
                              <td data-label="Work order">
                                <Link className="cell-key mono" to={`/workflow/work-orders/${wo._id}`} onClick={(e) => e.stopPropagation()}>{wo.number}</Link>
                                {PRIORITY_TONE[wo.priority] && <div><span className={`s-chip s-chip--sm s-chip--${PRIORITY_TONE[wo.priority]}`}>{wo.priority.toLowerCase()}</span></div>}
                              </td>
                              <td data-label="Item"><ItemCell item={wo.item} /></td>
                              <td data-label="Built / qty" className="right">
                                <div className="cell-num">{fmtNum(built)} <span className="muted">/ {fmtNum(wo.quantity)}</span></div>
                                <div className="wf-plan" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>
                              </td>
                              <td data-label="Sales order">
                                {wo.salesOrder?._id || wo.salesOrder ? (
                                  <Link className="mono" to={`/workflow/orders/${wo.salesOrder?._id || wo.salesOrder}/materials`} onClick={(e) => e.stopPropagation()} title="The order's material plan">
                                    {wo.salesOrderNumber || wo.salesOrder?.number}
                                  </Link>
                                ) : <span className="muted">stock</span>}
                                {wo.customer?.name && <div className="muted woq-small">{wo.customer.name}</div>}
                              </td>
                              <td data-label="Engineering">
                                <span className={`s-chip ${wo.engineeringStatus === "READY" ? "s-chip--good" : wo.engineeringStatus === "IN_PROGRESS" ? "s-chip--warn" : "s-chip--neutral"}`}>
                                  {wo.engineeringStatus === "READY" ? `BOM v${wo.bomVersion ?? "—"} · ${wo.designRevisionNo || "no drawing"}` : String(wo.engineeringStatus || "pending").toLowerCase().replace(/_/g, " ")}
                                </span>
                              </td>
                              <td data-label="Stage"><Chip stage={wo.productionStage} /></td>
                              <td data-label="Material">
                                <span className={`s-chip ${wo.materialStatus === "SHORTAGE" ? "s-chip--bad" : wo.materialStatus === "PARTIAL" ? "s-chip--warn" : !wo.materialStatus || wo.materialStatus === "NOT_CHECKED" ? "s-chip--neutral" : "s-chip--good"}`}>
                                  {String(wo.materialStatus || "not checked").toLowerCase().replace(/_/g, " ")}
                                </span>
                              </td>
                              <td data-label="Due" className={late ? "woq-due--late" : ""}>
                                {fmtDate(wo.requiredBy)}{late && <div className="woq-small">late</div>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
            {rows.length >= 200 && <p className="muted woq-small" style={{ padding: "8px 14px", margin: 0 }}>Showing the first 200 — search for a work order or order number to find older ones.</p>}
          </Panel>
        </>
      )}

      {view === "open" && canOpenWo && (
        orders.loading && !orders.data ? <Skeleton height={280} />
          : !toOpen.length ? (
            <Panel><EmptyState title="Every confirmed line has its work orders" body="Lines appear here when an order is confirmed and still needs a work order for all or part of a line." /></Panel>
          ) : (
            <div className="stack">
              {toOpen.map((order) => (
                <Panel key={order._id} padded={false}
                  title={<span><Link to={`/sales/orders/${order._id}`} className="mono">{order.number}</Link><span className="muted" style={{ fontWeight: 400 }}> · {order.customer?.name || "—"}{order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""}</span></span>}
                  actions={<>
                    <button className="btn btn-sm btn-signal" disabled={busy} onClick={() => setAcceptFor(order)}
                      title="Accept the order and open a work order for every line still to plan, each on its shop floor">
                      <CheckCheck size={13} aria-hidden="true" /> Accept &amp; open all ({order.open.length})
                    </button>
                    {order.stage === "AWAITING_PRODUCTION" && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => accept(order)} title="Accept the order without opening work orders yet"><Check size={13} aria-hidden="true" /> Accept only</button>}
                    <Link className="btn btn-sm btn-ghost" to={`/workflow/orders/${order._id}/materials`} title="Material required, issued and short across this order's work orders"><Layers size={13} aria-hidden="true" /> Material plan</Link>
                    <span className="muted woq-small">due {fmtDate(order.deliveryDate || order.promisedDate)}</span>
                  </>}>
                  <div className="table-wrap">
                    <table className="grid-table grid-table--stack">
                      <thead><tr><th>Item</th><th className="right">Ordered</th><th className="right">Still to open</th><th>Shop floor</th><th>Work orders</th><th className="right">Action</th></tr></thead>
                      <tbody>
                        {order.open.map((line) => {
                          const wos = lineWos(line);
                          const left = leftOn(line);
                          return (
                            <tr key={line._id}>
                              <td data-label="Item"><ItemCell name={line.item?.name || line.description} sku={line.item?.sku} extra={line.description && line.item?.name && line.description !== line.item.name ? line.description : undefined} /></td>
                              <td data-label="Ordered" className="right cell-num">{fmtNum(line.quantity)} {line.uom?.code || ""}</td>
                              <td data-label="Still to open" className="right cell-num"><b>{fmtNum(left)}</b></td>
                              <td data-label="Shop floor">{line.floor ? <span className={`wf-floor wf-floor--${line.floor.key}`} title={line.floor.key === "OTHER" ? "The product has no shop-floor group — set it on the Product Master" : "Its product's shop floor: the work order goes on this floor's list"}>{line.floor.label}</span> : "—"}</td>
                              <td data-label="Work orders">
                                {wos.length ? <div className="wf-wos">{wos.map((w) => <Link key={w._id} to={`/workflow/work-orders/${w._id}`} className="wf-wo"><span className="mono">{w.number}</span><span className="muted cell-num">× {fmtNum(w.quantity)}</span><Chip stage={w.productionStage} /></Link>)}</div> : <span className="muted">none yet</span>}
                              </td>
                              <td data-label="Action" className="right">
                                <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                                  {!wos.length && (line.bom
                                    ? <span className="wf-floor" title="The line's approved BOM — its work order opens with it">BOM ready</span>
                                    : line.panel?.fromBoq
                                      ? <Link className="btn btn-sm btn-ghost" to={`/production/panel-orders/${order._id}`} title="This panel's BOM is written on the order (its BOQ sheet): it is made from it on the panels board, or by Accept & open all"><LayoutGrid size={13} aria-hidden="true" /> BOM from the BOQ</Link>
                                      : <Link className="btn btn-sm btn-ghost" to={`/workflow/orders/${order._id}/lines/${line._id}/bom`}><FileSpreadsheet size={13} aria-hidden="true" /> Upload BOM</Link>)}
                                  <button className="btn btn-sm btn-ghost" onClick={() => startWorkOrder(order, line)} title={wos.length ? `Open another work order for the ${fmtNum(left)} still to plan` : "Open a work order for all or part of this line"}>
                                    <Plus size={13} aria-hidden="true" /> {wos.length ? `Work order for ${fmtNum(left)} left` : "Work order"}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </Panel>
              ))}
            </div>
          )
      )}

      {acceptFor && <AcceptOrderDialog order={acceptFor} onClose={() => setAcceptFor(null)} onDone={() => { orders.reload(); workOrders.reload(); }} />}

      <Modal open={Boolean(openFor)} onClose={() => setOpenFor(null)} title={openFor ? `Open a work order against ${openFor.order.number}` : ""}
        footer={<>
          <button className="btn" onClick={() => setOpenFor(null)}>Cancel</button>
          <button className="btn btn-signal" disabled={busy || !(Number(form.quantity) > 0) || (openFor && Number(form.quantity) > leftOn(openFor.line))} onClick={confirmWorkOrder}>Open work order</button>
        </>}>
        {openFor && (
          <>
            <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>{openFor.line.item?.name || openFor.line.description} — {openFor.line.item?.sku}</div>
            <Field label="Quantity" hint={`Ordered ${fmtNum(openFor.line.quantity)} · on work orders ${fmtNum(Number(openFor.line.quantity || 0) - leftOn(openFor.line))} · left ${fmtNum(leftOn(openFor.line))}. Enter part of what is left to split the line — the rest stays open for a later work order.`}>
              <TextInput numeric type="number" min="0" max={leftOn(openFor.line)} value={form.quantity} aria-invalid={Number(form.quantity) > leftOn(openFor.line) || undefined} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
            </Field>
            {Number(form.quantity) > leftOn(openFor.line) && <div className="s-nudge s-nudge--bad" role="alert" style={{ marginBottom: 12 }}>Only {fmtNum(leftOn(openFor.line))} is left on this line. The work orders on a line never add up to more than was ordered.</div>}
            {lineWos(openFor.line).length > 0 && <div className="s-nudge s-nudge--info" style={{ marginBottom: 12 }}>Already on this line: {lineWos(openFor.line).map((w) => `${w.number} (${fmtNum(w.quantity)})`).join(", ")}. The new work order takes the same approved BOM revision and drawing, and its material is worked out for its own quantity.</div>}
            <Field label="Priority"><Select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} options={["LOW", "NORMAL", "HIGH", "URGENT"].map((v) => ({ value: v, label: v }))} /></Field>
            <Field label="Needed by"><TextInput type="date" value={form.requiredBy} onChange={(e) => setForm({ ...form, requiredBy: e.target.value })} /></Field>
            <p className="hint">{lineWos(openFor.line).length ? "Nothing reaches the store until the work order is moved to production and its material reconciles with the BOM." : "The BOM and drawing are attached on the next screen. Nothing reaches the store until both are on the work order."}</p>
          </>
        )}
      </Modal>
    </>
  );
}
