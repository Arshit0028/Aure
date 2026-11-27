import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { Truck, Search, ChevronDown, CircleAlert, CalendarClock } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, StatusPill, EmptyState, TableSkeleton, Modal, Field, TextInput, TextArea, fmtDate, fmtNum } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { NextStepCell, ReminderSettingsButton } from "./ShipmentProcess.jsx";
import "../../styles/dispatch.css";

/**
 * Dispatch desk.
 *
 *   Orders to dispatch — every confirmed sales order with something still to
 *   send, line by line: ordered, produced, QC-approved, released to FG,
 *   dispatched, planned, available now, remaining. "Plan dispatch" takes any
 *   part of what is available; the rest goes on a later shipment.
 *
 *   Shipments — created → invoiced (Accounts) → packed → cleared (challan) → left the gate →
 *   delivered, each with the step it waits on, whose it is and for how long (round 109); "Waiting
 *   on my desk" and "Late" narrow the list to what needs doing.
 */
const SHIP_VIEWS = [["", "All"], ["DRAFT,PENDING_APPROVAL,APPROVED", "Planned"], ["POSTED", "On the road"], ["COMPLETED", "Delivered"], ["CANCELLED,REJECTED", "Closed"]];
const q3 = (n) => (n == null ? "—" : fmtNum(n, Number.isInteger(Number(n)) ? 0 : 3));

export default function DispatchDesk() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "shipments" ? "shipments" : "orders";
  const setTab = (t) => setParams(t === "orders" ? {} : { tab: t }, { replace: true });
  return (
    <>
      <PageHeader eyebrow="Dispatch" title="Dispatch desk"
        subtitle="Sales orders with goods ready to go, part shipments, and every shipment from plan to delivery. Only QC-passed stock in the finished-goods store can leave." />
      <div className="dsk-tabs" role="tablist" aria-label="Dispatch desk">
        {[["orders", "Orders to dispatch"], ["shipments", "Shipments"]].map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`dsk-tab${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>
            {l}{tab === k && <motion.span layoutId="dsk-underline" className="dsk-tab__bar" />}
          </button>
        ))}
      </div>
      {tab === "orders" ? <Orders /> : <Shipments />}
    </>
  );
}

/* ------------------------------------------------------------------------ */

function Orders() {
  const [readyOnly, setReadyOnly] = useState(true);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(null);
  const [planning, setPlanning] = useState(null);
  const navigate = useNavigate();
  const { can } = useAuth();
  const mayPlan = can("dispatch.create", "dispatch.update");
  const { data: rows, loading, error, reload } = useResource("/dispatch/desk/orders", { ready: readyOnly ? "true" : undefined, q: search || undefined }, { live: ["Shipment", "SalesOrder", "WorkOrder", "StockLedgerEntry"] });

  return (
    <Panel padded={false}>
      <div className="queue-bar">
        <div className="queue-views">
          <button className={`chip${readyOnly ? " is-on" : ""}`} onClick={() => setReadyOnly(true)}>Ready now</button>
          <button className={`chip${!readyOnly ? " is-on" : ""}`} onClick={() => setReadyOnly(false)}>Everything still to send</button>
        </div>
        <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search sales order</span>
          <input className="input" placeholder="Sales order number" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
      </div>
      {loading && !rows && <TableSkeleton rows={4} cols={6} />}
      {error && !rows && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The dispatch queue could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>}
      {rows && !rows.length && <EmptyState title={readyOnly ? "Nothing is ready to dispatch" : "No open sales orders"} body={readyOnly ? "Goods appear here once quality releases them into the finished-goods store." : "Every confirmed order has been fully dispatched."} />}
      <ul className="dsk-orders">
        {(rows || []).map((o) => (
          <OrderCard key={o._id} o={o} open={open === o._id} onToggle={() => setOpen(open === o._id ? null : o._id)} mayPlan={mayPlan} onPlan={() => setPlanning(o)} />
        ))}
      </ul>
      {planning && <PlanModal order={planning} onClose={() => setPlanning(null)} onPlanned={(doc) => { setPlanning(null); navigate(`/dispatch/desk/shipments/${doc._id}`); }} />}
    </Panel>
  );
}

function OrderCard({ o, open, onToggle, mayPlan, onPlan }) {
  const reduce = useReducedMotion();
  const pct = o.totals.ordered ? Math.round((o.totals.dispatched / o.totals.ordered) * 100) : 0;
  return (
    <motion.li layout={!reduce} className={`dsk-order${o.ready ? " is-ready" : ""}`} initial={reduce ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
      <div className="dsk-order__head">
        <button className="dsk-order__toggle" aria-expanded={open} aria-controls={`so-${o._id}`} onClick={onToggle}>
          <ChevronDown size={16} className={`dsk-chev${open ? " is-open" : ""}`} aria-hidden="true" />
          <span className="mono">{o.number}</span>
          <span className="dsk-order__cust">{o.customer?.name || "—"}</span>
        </button>
        <div className="dsk-order__meta">
          {o.promisedDate && <span className="muted"><CalendarClock size={13} aria-hidden="true" /> promised {fmtDate(o.promisedDate)}</span>}
          <span className="dsk-progress" aria-label={`${pct}% dispatched`}><span style={{ width: `${pct}%` }} /></span>
          <span className="muted">{q3(o.totals.dispatched)} / {q3(o.totals.ordered)} sent</span>
          {o.ready ? <span className="pill pill--ok">{q3(o.totals.available)} ready</span> : <span className="pill pill--warn">not ready</span>}
          {mayPlan && <button className="btn btn--primary btn--sm" disabled={!o.ready} onClick={onPlan}><Truck size={13} aria-hidden="true" /> Create shipment</button>}
        </div>
      </div>
      {o.blockers?.length > 0 && <div className="dsk-blockers" role="note">{o.blockers.map((b) => <p key={b}><CircleAlert size={13} aria-hidden="true" /> {b}</p>)}</div>}
      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={`so-${o._id}`} className="dsk-lines" initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }}>
            <LineTable lines={o.lines} />
            {o.shipments?.length > 0 && (
              <div className="dsk-shiplinks">Shipments: {o.shipments.map((s) => <Link key={s._id} to={`/dispatch/desk/shipments/${s._id}`} className="mono-xs">{s.number} <StatusPill value={s.status} /></Link>)}</div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.li>
  );
}

export function LineTable({ lines }) {
  return (
    <div className="table-wrap">
      <table className="grid-table dsk-table">
        <thead><tr>
          <th>Product</th><th className="num">Ordered</th><th className="num">Produced</th><th className="num">QC approved</th><th className="num">In FG (from production)</th>
          <th className="num">Dispatched</th><th className="num">Planned</th><th className="num">Available</th><th className="num">Remaining</th>
        </tr></thead>
        <tbody>{lines.map((l) => (
          <tr key={l._id}>
            <td data-label="Product"><ItemCell name={l.name} sku={l.sku} />
              {l.workOrders?.length > 0 && <div className="muted cr-small">{l.workOrders.map((w) => w.number).join(", ")}</div>}
              {!l.hasPdi && <div className="dsk-warn cr-small">No PDI on the final inspection</div>}
              {l.note && <div className="dsk-warn cr-small">{l.note}</div>}
            </td>
            <td data-label="Ordered" className="num">{q3(l.ordered)}</td>
            <td data-label="Produced" className="num">{q3(l.produced)}</td>
            <td data-label="QC approved" className="num">{q3(l.qcApproved)}</td>
            <td data-label="In FG (from production)" className="num">{q3(l.inFg ?? 0)}</td>
            <td data-label="Dispatched" className="num">{q3(l.dispatched)}</td>
            <td data-label="Planned" className="num">{q3(l.planned)}</td>
            <td data-label="Available" className="num"><b className={l.available > 0 ? "dsk-ok" : "muted"}>{q3(l.available)}</b></td>
            <td data-label="Remaining" className="num">{q3(l.remaining)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function PlanModal({ order, onClose, onPlanned }) {
  const [qty, setQty] = useState(() => Object.fromEntries(order.lines.map((l) => [l._id, l.available > 0 ? String(l.available) : ""])));
  /* Dispatch posts the plan only: quantities, date, remarks. The vehicle, LR and e-way bill are entered by
     Sales on the sales invoice generated with the plan (round 107). */
  const [f, setF] = useState({ plannedDate: new Date().toISOString().slice(0, 10), remarks: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  /* One key per opened form: a double click sends the same plan twice and gets one shipment. */
  const requestKey = useMemo(() => `plan-${order._id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, [order._id]);
  const bad = order.lines.filter((l) => qty[l._id] !== "" && (Number(qty[l._id]) < 0 || Number(qty[l._id]) > l.available || Number.isNaN(Number(qty[l._id]))));
  const lines = order.lines.filter((l) => Number(qty[l._id]) > 0).map((l) => ({ salesOrderLine: l._id, quantity: Number(qty[l._id]) }));
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true); setError(null);
    try {
      const { data } = await post(`/dispatch/desk/orders/${order._id}/shipments`, { ...f, lines, requestKey }, { notify: "Shipment created — its sales invoice is with Accounts", silent: false });
      onPlanned(data);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} width={760} title={`Create shipment — ${order.number}`}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !lines.length || bad.length > 0} onClick={save}>{busy ? "Creating…" : `Create shipment — ${lines.length} line${lines.length === 1 ? "" : "s"}`}</button>
      </>}>
      <p className="muted" style={{ marginTop: 0 }}>Send what is ready now; the rest stays on the order for a later shipment — an order can be planned again only for what is still to go. No approval is needed. Its sales invoice comes with it: Accounts completes and posts it; then you record the packing and give the dispatch clearance, which issues the challan for the gate.</p>
      <div className="table-wrap">
        <table className="grid-table dsk-table">
          <thead><tr><th>Product</th><th className="num">Remaining</th><th className="num">Available</th><th className="num">Dispatch now</th></tr></thead>
          <tbody>{order.lines.map((l) => {
            const v = qty[l._id];
            const invalid = v !== "" && (Number(v) < 0 || Number(v) > l.available || Number.isNaN(Number(v)));
            return (
              <tr key={l._id}>
                <td data-label="Product"><ItemCell name={l.name} sku={l.sku} /></td>
                <td data-label="Remaining" className="num">{q3(l.remaining)}</td>
                <td data-label="Available" className="num">{q3(l.available)}</td>
                <td data-label="Dispatch now" className="num">
                  <input className={`input dsk-qty${invalid ? " is-invalid" : ""}`} inputMode="decimal" aria-label={`Quantity to dispatch for ${l.sku || l.name}`} aria-invalid={invalid}
                    disabled={!(l.available > 0)} value={v} onChange={(e) => setQty({ ...qty, [l._id]: e.target.value })} />
                  {invalid && <div className="dsk-warn cr-small" role="alert">0 – {q3(l.available)}</div>}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <div className="dsk-form-grid">
        <Field label="Planned date"><TextInput type="date" value={f.plannedDate} onChange={set("plannedDate")} /></Field>
      </div>
      <Field label="Remarks"><TextArea rows={2} value={f.remarks} onChange={set("remarks")} /></Field>
      {error && <div className="dsk-error" role="alert"><CircleAlert size={15} aria-hidden="true" /> {error}</div>}
    </Modal>
  );
}

/* ------------------------------------------------------------------------ */

function Shipments() {
  const [view, setView] = useState("");
  const [focus, setFocus] = useState("");
  const [search, setSearch] = useState("");
  const navigate = useNavigate();
  const { can } = useAuth();
  /* The desks this person works: a shipment waiting on one of them is "mine". */
  const myDesks = [can("dispatch.update") && "Dispatch", can("accounts.post") && "Accounts", can("gate.update") && "Gate"].filter(Boolean);
  const { data: all, loading, error, reload } = useResource("/dispatch/desk/shipments", { status: view || undefined, q: search || undefined }, { live: ["Shipment", "SalesInvoice"] });
  const rows = all ? all.filter((s) => (focus === "mine" ? myDesks.includes(s.next?.owner) : focus === "late" ? s.next?.late : true)) : all;
  const lateCount = (all || []).filter((s) => s.next?.late).length;
  const mineCount = (all || []).filter((s) => myDesks.includes(s.next?.owner)).length;
  return (
    <Panel padded={false}>
      <div className="queue-bar">
        <div className="queue-views">{SHIP_VIEWS.map(([k, l]) => <button key={l} className={`chip${view === k ? " is-on" : ""}`} onClick={() => setView(k)}>{l}</button>)}</div>
        <label className="queue-search"><Search size={14} aria-hidden="true" /><span className="sr-only">Search shipments</span>
          <input className="input" placeholder="Shipment, SO, vehicle, LR" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
      </div>
      <div className="queue-bar prc-focus">
        <div className="queue-views" role="group" aria-label="Narrow the list">
          <button className={`chip${focus === "" ? " is-on" : ""}`} onClick={() => setFocus("")} aria-pressed={focus === ""}>Every desk</button>
          {myDesks.length > 0 && <button className={`chip${focus === "mine" ? " is-on" : ""}`} onClick={() => setFocus("mine")} aria-pressed={focus === "mine"}>Waiting on my desk{all ? ` (${mineCount})` : ""}</button>}
          <button className={`chip${focus === "late" ? " is-on" : ""}`} onClick={() => setFocus("late")} aria-pressed={focus === "late"}>Late{all ? ` (${lateCount})` : ""}</button>
        </div>
        <ReminderSettingsButton canEdit={can("dispatch.approve", "admin.update")} />
      </div>
      {loading && !rows && <TableSkeleton rows={5} cols={6} />}
      {error && !rows && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Shipments could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>}
      {rows && !rows.length && <EmptyState title={focus === "mine" ? "Nothing is waiting on your desk" : focus === "late" ? "Nothing is late" : "No shipments"} body={focus ? "Every shipment in this view has moved on." : "Plan one from Orders to dispatch."} />}
      {rows?.length > 0 && (
        <div className="table-wrap">
          <table className="grid-table dsk-table dsk-table--rows">
            <thead><tr><th>Shipment</th><th>Order</th><th>Customer</th><th>Goods</th><th>Next step</th><th>Vehicle / LR</th><th>Dates</th><th>Status</th></tr></thead>
            <tbody>{rows.map((s) => (
              <tr key={s._id} className="row-link" tabIndex={0} onClick={() => navigate(`/dispatch/desk/shipments/${s._id}`)} onKeyDown={(e) => { if (e.key === "Enter") navigate(`/dispatch/desk/shipments/${s._id}`); }}>
                <td data-label="Shipment"><Link to={`/dispatch/desk/shipments/${s._id}`} className="mono-xs" onClick={(e) => e.stopPropagation()}>{s.number}</Link></td>
                <td data-label="Order" className="mono-xs">{s.salesOrderNumber || s.workOrderNumber || "—"}</td>
                <td data-label="Customer">{s.customer?.name || "—"}</td>
                <td data-label="Goods">{(s.lines || []).length ? `${q3(s.lines.reduce((a, l) => a + (l.quantity || 0), 0))} · ${s.lines.map((l) => l.name || l.sku).filter(Boolean).slice(0, 2).join(", ")}` : "—"}</td>
                <td data-label="Next step"><NextStepCell next={s.next} /></td>
                <td data-label="Vehicle / LR">{s.vehicleNumber || "—"}{s.lrNumber ? <div className="muted cr-small">LR {s.lrNumber}</div> : null}</td>
                <td data-label="Dates">{s.dispatchedAt ? `left ${fmtDate(s.dispatchedAt)}` : s.plannedDate ? `plan ${fmtDate(s.plannedDate)}` : "—"}{s.deliveredAt ? <div className="muted cr-small">delivered {fmtDate(s.deliveredAt)}</div> : null}</td>
                <td data-label="Status"><StatusPill value={s.status} />{s.status === "POSTED" && s.transitStatus && <div className="muted cr-small">{s.transitStatus.toLowerCase().replace(/_/g, " ")}</div>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

