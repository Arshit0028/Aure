import { Fragment, useMemo, useState } from "react";
import { Link, useParams, useNavigate } from "react-router-dom";
import { ArrowRight, CheckCircle2, ChevronDown, ChevronUp, Circle, CircleAlert, Factory, FolderOpen, IndianRupee, Layers, ListChecks, Search, ShoppingCart, Truck } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { RepriceDrawer, RequisitionsModal } from "../../components/PanelOrderMoney.jsx";
import OrderRemovalModal from "../../components/OrderRemovalModal.jsx";
import { inr, inrShort } from "../../lib/boqOrderPricing.js";
import PanelReconcile from "../../components/PanelReconcile.jsx";
import LineBomView from "../../components/LineBomView.jsx";
import "../../styles/panel-orders.css";
import "../../styles/apple-panel-orders.css";

/**
 * The panels board (round 114) — one HT / LT panel order, every panel line on one screen:
 * its BOM (made once from the panel BOM written at the quotation or in the BOQ), its work order,
 * and how far it has got — built, quality, dispatched. The same screen for production (who act
 * from it: match materials, make the BOMs, open the work orders, a selection or all at once) and
 * for the control tower (who read it). Every action is the normal one behind it, with its own
 * permission; nothing is approved, released or issued here.
 */
const STEP_ORDER = ["CONFIRM", "MATCH", "BOM", "HANDOVER", "WO", "PRODUCTION", "DONE"];
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";

export default function OrderPanels() {
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const { data, loading, error, reload } = useResource(`/panel-orders/orders/${id}`, null, { live: ["SalesOrder", "WorkOrder", "Bom"] });
  const [type, setType] = useState("");
  const [state, setState] = useState("");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState("");
  const [priority, setPriority] = useState("");
  const [requiredBy, setRequiredBy] = useState("");
  const [result, setResult] = useState(null);
  /* Round 118: the price list drawer and the order's purchase requisitions. */
  const [repricing, setRepricing] = useState(false);
  const [raising, setRaising] = useState(null);
  const [removing, setRemoving] = useState(false);
  const navigate = useNavigate();
  /* Rows whose BOM is open — the ▼ at the end of the row (round 115). */
  const [openRows, setOpenRows] = useState(() => new Set());
  const toggleOpen = (r) => setOpenRows((cur) => {
    const next = new Set(cur);
    const k = String(r.lineId);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });

  const mayBom = can("production.create", "design.create", "design.update");
  const mayWo = can("production.create");
  const mayPrice = can("sales.order.edit");
  const mayPr = can("inventory.create", "inventory.update");
  const rows = data?.rows || [];
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((r) => (!type || r.type === type) && (!state || r.state.key === state)
      && (!t || `${r.description} ${r.item?.sku || ""} ${r.bom?.label || ""} ${r.workOrders.map((w) => w.number).join(" ")}`.toLowerCase().includes(t)));
  }, [rows, type, state, q]);
  const byType = useMemo(() => {
    const m = new Map();
    for (const r of shown) { if (!m.has(r.type)) m.set(r.type, []); m.get(r.type).push(r); }
    return [...m.entries()];
  }, [shown]);

  if (loading && !data) return <div className="apl"><Skeleton height={420} /></div>;
  if (error && !data) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This order could not be loaded."}</div>;
  if (!data) return null;
  const { order, summary, next } = data;
  const counts = (key, val) => rows.filter((r) => r[key] === val).length;
  const states = [...new Set(rows.map((r) => r.state.key))];
  const stateLabel = { NO_PANEL: "No panel BOM", MATCH: "Materials to match", BOM: "BOM to make", WO: "Work order to open", PRODUCTION: "In production", QUALITY: "With quality", DISPATCH: "To dispatch", DONE: "Dispatched" };
  const selected = rows.filter((r) => picked.has(String(r.lineId)));
  const toggle = (r) => setPicked((s) => { const n = new Set(s); const k = String(r.lineId); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const toggleAll = (list, on) => setPicked((s) => { const n = new Set(s); list.forEach((r) => (on ? n.add(String(r.lineId)) : n.delete(String(r.lineId)))); return n; });
  const allShownPicked = shown.length > 0 && shown.every((r) => picked.has(String(r.lineId)));

  /* `opts` (priority, required by) only from the selection bar, where they are shown; "open every
     work order" takes the order's own priority and dates. */
  const act = async (kind, lineIds, opts = {}) => {
    setBusy(kind); setResult(null);
    try {
      const res = kind === "boms"
        ? await api.post(`/panel-orders/orders/${id}/boms`, { lineIds }, { timeout: 600000 })
        : await api.post(`/panel-orders/orders/${id}/work-orders`, { lineIds, priority: opts.priority || undefined, requiredBy: opts.requiredBy || undefined }, { timeout: 600000 });
      const out = res.data?.data ?? res.data;
      setResult({ kind, ...out });
      const s = out.summary || {};
      if (kind === "boms") toast.success(`${s.made || 0} BOM(s) made${s.reused ? `, ${s.reused} identical approved BOM(s) used` : ""}${s.unmatched ? ` · ${s.unmatched} line(s) wait for materials` : ""}`);
      else toast.success(`${s.opened || 0} work order(s) opened${s.withBom ? ` — ${s.withBom} with their BOM` : ""}${s.failed ? ` · ${s.failed} not opened` : ""}`);
      setPicked(new Set()); setPriority(""); setRequiredBy("");
      reload();
    } catch (e) { toast.error(msg(e)); }
    finally { setBusy(""); }
  };

  const stepIdx = STEP_ORDER.indexOf(next.key);
  const steps = [
    { n: 1, key: "CONFIRM", title: "Order confirmed", text: order.confirmed ? `${order.customerPoNumber ? `PO ${order.customerPoNumber}` : "Confirmed by Sales"}` : "Sales confirms the order", done: order.confirmed },
    { n: 2, key: "MATCH", title: "Materials matched", text: `${summary.materialsDistinct - summary.materialsUnmatched} of ${summary.materialsDistinct} on the Store Master`, done: summary.materialsUnmatched === 0 && summary.materialsDistinct > 0,
      action: summary.materialsDistinct ? <Link className="btn btn-sm" to={`/production/panel-orders/${id}/materials`}>{summary.materialsUnmatched ? "Match materials" : "View materials"}</Link> : null },
    { n: 3, key: "BOM", title: "BOMs", text: `${summary.withBom} of ${summary.panelLines} panel line(s) — approved with the order`, done: summary.panelLines > 0 && summary.withBom >= summary.panelLines },
    { n: 4, key: "WO", title: "Work orders", text: `${summary.linesWithWo} of ${summary.lines} line(s) · ${fmtNum(summary.unitsPlanned, 0)} of ${fmtNum(summary.units, 0)} panels`, done: summary.unitsPlanned >= summary.units && summary.units > 0 },
    { n: 5, key: "PR", title: "Purchase requisitions", text: summary.workOrdersOpen ? `${summary.workOrdersWithPr} of ${summary.workOrdersOpen} work order(s) have one` : "Raised against the work orders", done: summary.workOrdersOpen > 0 && summary.workOrdersWithPr >= summary.workOrdersOpen,
      action: mayPr && order.confirmed && summary.workOrdersOpen > 0 ? <button type="button" className="btn btn-sm" onClick={() => setRaising({ lineIds: [] })}><ShoppingCart size={13} /> Raise PRs</button> : null },
    { n: 6, key: "PRODUCTION", title: "Built · QC · dispatched", text: `${fmtNum(summary.built, 0)} · ${fmtNum(summary.qcPassed, 0)} · ${fmtNum(summary.dispatched, 0)} of ${fmtNum(summary.units, 0)}`, done: summary.dispatched >= summary.units && summary.units > 0 },
  ];
  const nowKey = next.key === "HANDOVER" ? "WO" : next.key === "DONE" ? null : next.key;
  const pct = (v) => (summary.units ? Math.round((Math.min(v, summary.units) / summary.units) * 100) : 0);
  const nextAction = (() => {
    if (next.key === "MATCH") return <Link className="btn btn-signal" to={`/production/panel-orders/${id}/materials`}>Match materials <ArrowRight size={14} /></Link>;
    if (next.key === "BOM" && mayBom) return <button type="button" className="btn btn-signal" disabled={!!busy} onClick={() => act("boms", [])}>{busy === "boms" ? "Making BOMs…" : `Make all ${summary.panelLines - summary.withBom} BOM(s)`}</button>;
    if (next.key === "WO" && mayWo) return <button type="button" className="btn btn-signal" disabled={!!busy} onClick={() => act("wos", [])}>{busy === "wos" ? "Opening…" : "Open every work order"}</button>;
    if (next.key === "CONFIRM" && can("sales.read")) return <Link className="btn" to={`/sales/orders/${id}`}>Open the sales order</Link>;
    return null;
  })();

  return (
    <div className="apl">
      <PageHeader
        eyebrow={<Link to="/production/panel-orders" className="pnl-back">Panel orders</Link>}
        title={<span className="pnl-h">{order.number} — panels</span>}
        subtitle={`${order.customer?.name || ""}${order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""} · ${summary.panelLines} panel line(s), ${fmtNum(summary.units, 0)} panel(s)${order.deliveryDate ? ` · delivery ${fmtDate(order.deliveryDate)}` : ""}`}
        actions={<>
          <Link className="btn btn-ghost" to={`/o2c/orders/${id}`}>Control tower</Link>
          <Link className="btn btn-ghost" to={`/engineering/packages/order/${id}`}><FolderOpen size={14} /> Order folder</Link>
          {can("sales.read") && <Link className="btn btn-ghost" to={`/sales/orders/${id}`}>Sales order</Link>}
          {mayBom && !order.confirmed && summary.withBom < summary.panelLines && <button type="button" className="btn" disabled={!!busy} onClick={() => act("boms", [])} title="Lines whose panel matches an approved BOM exactly take it now; new BOMs are made when the order is confirmed"><Layers size={14} /> {busy === "boms" ? "Checking…" : "Use matching BOMs"}</button>}
          {mayPrice && order.reprice?.mode && <button type="button" className="btn" onClick={() => setRepricing(true)}><IndianRupee size={14} /> Update prices</button>}
          {mayPr && order.confirmed && summary.workOrdersOpen > 0 && <button type="button" className="btn btn-signal" onClick={() => setRaising({ lineIds: [] })}><ShoppingCart size={14} /> Raise PRs</button>}
          {can("production.cancel", "production.delete") && order.invoiceStatus === "NOT_INVOICED" && <button type="button" className="btn btn-ghost" style={{ color: "var(--color-red-600, #dc2626)" }} onClick={() => setRemoving(true)}>Delete order</button>}
        </>}
      />

      <div className="pnl-next" role="status">
        <span className="pnl-next__label">{next.key === "DONE" ? "Done:" : "Next:"} {next.label}</span>
        {next.who && <span className="pnl-next__who">— {next.who}</span>}
        {nextAction}
      </div>

      <ol className="pnl-steps" aria-label="Where the order stands">
        {steps.map((s) => (
          <li key={s.key} className={`pnl-step${s.done ? " pnl-step--done" : ""}${nowKey === s.key && !s.done ? " pnl-step--now" : ""}`}>
            <span className="pnl-step__n">{s.done ? <CheckCircle2 size={13} /> : <Circle size={13} />} Step {s.n}{nowKey === s.key && !s.done ? " · now" : ""}</span>
            <b>{s.title}</b>
            <span>{s.text}</span>
            {s.action}
          </li>
        ))}
      </ol>

      <div className="pnl-tiles">
        <div className={`pnl-tile${summary.unpriced ? " pnl-tile--warn" : ""}`}><span>Order value</span><b title={inr(order.grandTotal ?? summary.value)}>{inrShort(order.grandTotal ?? summary.value)}</b><small>{inr(order.grandTotal ?? summary.value, 0)} with GST{summary.unpriced ? ` · ${summary.unpriced} line(s) without a rate` : ""}</small></div>
        <div className="pnl-tile"><span>Panels ordered</span><b>{fmtNum(summary.units, 0)}</b><small>{summary.lines} line(s)</small></div>
        <div className={`pnl-tile${summary.withBom >= summary.panelLines && summary.panelLines ? " pnl-tile--ok" : " pnl-tile--warn"}`}><span>BOMs ready</span><b>{summary.withBom}/{summary.panelLines}</b><small>{summary.materialsUnmatched ? `${summary.materialsUnmatched} material(s) to match` : "all materials matched"}</small></div>
        <div className="pnl-tile"><span>On work orders</span><b>{fmtNum(summary.unitsPlanned, 0)}</b><div className="pnl-bar"><i style={{ width: `${pct(summary.unitsPlanned)}%` }} /></div></div>
        <div className={`pnl-tile${summary.workOrdersOpen && summary.workOrdersWithPr >= summary.workOrdersOpen ? " pnl-tile--ok" : ""}`}><span>Purchase requisitions</span><b>{summary.requisitions}</b><small>{summary.workOrdersOpen ? `${summary.workOrdersWithPr} of ${summary.workOrdersOpen} work order(s)` : "no work order yet"}</small></div>
        <div className="pnl-tile"><span>Built</span><b>{fmtNum(summary.built, 0)}</b><div className="pnl-bar"><i style={{ width: `${pct(summary.built)}%` }} /></div></div>
        <div className="pnl-tile"><span>QC passed</span><b>{fmtNum(summary.qcPassed, 0)}</b><div className="pnl-bar"><i style={{ width: `${pct(summary.qcPassed)}%` }} /></div></div>
        <div className="pnl-tile"><span>Dispatched</span><b>{fmtNum(summary.dispatched, 0)}</b><div className="pnl-bar"><i style={{ width: `${pct(summary.dispatched)}%` }} /></div></div>
      </div>

      {!order.handedOver && order.confirmed && next.key !== "MATCH" && next.key !== "BOM" && (
        <div className="banner warn pnl-note"><CircleAlert size={14} /> {order.handoverReason}</div>
      )}
      {result && <ResultNote result={result} onClose={() => setResult(null)} />}
      {!order.reprice?.mode && order.reprice?.blocker && summary.unpriced > 0 && <div className="banner warn pnl-note"><CircleAlert size={14} /> {summary.unpriced} line(s) have no rate, and prices cannot change now: {order.reprice.blocker}</div>}

      <PanelReconcile orderId={id} />

      <Panel title={<span className="pnl-h"><ListChecks size={15} /> Panel lines</span>} padded={false}>
        <div className="pnl-filters">
          <div className="pnl-chips" role="group" aria-label="Panel type">
            <button type="button" className="pnl-chip" aria-pressed={!type} onClick={() => setType("")}>All<b>{rows.length}</b></button>
            {data.types.map((t) => <button key={t} type="button" className="pnl-chip" aria-pressed={type === t} onClick={() => setType(type === t ? "" : t)}>{t}<b>{counts("type", t)}</b></button>)}
          </div>
          <select className="select" style={{ width: "auto" }} value={state} onChange={(e) => setState(e.target.value)} aria-label="Where it stands">
            <option value="">Every stage</option>
            {states.map((s) => <option key={s} value={s}>{stateLabel[s] || s} ({rows.filter((r) => r.state.key === s).length})</option>)}
          </select>
          <label className="pnl-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a panel, BOM or work order" aria-label="Find a panel" /></label>
        </div>

        {!shown.length ? <EmptyState title="No panel line matches" body="Clear the filters to see every line." /> : (
          <>
            <div className="pnl-table-wrap" style={{ overflowX: "auto" }}>
              <table className="table pnl-table">
                <thead><tr>
                  <th style={{ width: 28 }}><input type="checkbox" aria-label="Select every line shown" checked={allShownPicked} onChange={(e) => toggleAll(shown, e.target.checked)} /></th>
                  <th>#</th><th>Panel</th><th className="right">Qty</th><th className="right">Value (₹)</th><th>BOM</th><th>Work order · PR</th><th>Stage</th><th className="right">Built</th><th className="right">QC</th><th className="right">Dispatched</th>
                  <th className="right" style={{ width: 44 }}>{openRows.size > 0
                    ? <button type="button" className="lbv-toggle" aria-expanded="true" aria-label="Close every BOM" title="Close every BOM" onClick={() => setOpenRows(new Set())}><ChevronUp size={16} aria-hidden="true" /></button>
                    : <span className="sr-only">BOM</span>}</th>
                </tr></thead>
                <tbody>
                  {byType.map(([t, list]) => (
                    <PanelGroup key={t} type={t} list={list} picked={picked} toggle={toggle} toggleAll={toggleAll} orderId={id} openRows={openRows} toggleOpen={toggleOpen} />
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="pnl-cards">
              {shown.map((r) => (
                <li key={r.lineId} className="pnl-card">
                  <div className="pnl-card__top">
                    <input type="checkbox" checked={picked.has(String(r.lineId))} onChange={() => toggle(r)} aria-label={`Select ${r.description}`} />
                    <label><b>{r.lineNo}. {r.description}</b><small className="pnl-muted">{r.item?.sku} · {r.type}</small></label>
                    <span className={`pnl-state pnl-state--${r.state.key}`}>{r.state.label}</span>
                  </div>
                  <div className="pnl-card__facts">
                    <span>Qty {fmtNum(r.quantity, 0)}</span>
                    <span>{r.rate > 0 ? `₹${fmtNum(r.value, 0)}` : "No rate"}</span>
                    <span>BOM {r.bom ? r.bom.label : "—"}</span>
                    <span>{r.workOrders.length ? r.workOrders.map((w) => w.number).join(", ") : "No work order"}</span>
                    <span>Built {fmtNum(r.built, 0)} · QC {fmtNum(r.qcPassed, 0)} · Disp. {fmtNum(r.dispatched, 0)}</span>
                    <button type="button" className="lbv-toggle" aria-expanded={openRows.has(String(r.lineId))} aria-label={`${openRows.has(String(r.lineId)) ? "Hide" : "Show"} the BOM of ${r.description}`} onClick={() => toggleOpen(r)}>
                      BOM {openRows.has(String(r.lineId)) ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                    </button>
                  </div>
                  {openRows.has(String(r.lineId)) && <LineBomView soId={id} lineId={r.lineId} compact />}
                </li>
              ))}
            </ul>
          </>
        )}

        {(mayBom || mayWo || mayPr) && selected.length > 0 && (
          <div className="pnl-bulk" role="region" aria-label="With the selected lines">
            <span className="pnl-bulk__count">{selected.length} selected</span>
            {mayBom && <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => act("boms", selected.map((r) => r.lineId))}><Layers size={13} /> {busy === "boms" ? "Making…" : "Make their BOMs"}</button>}
            {mayWo && <>
              <select className="select" value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority"><option value="">Priority: as the order</option>{["LOW", "NORMAL", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p.toLowerCase()}</option>)}</select>
              <input className="input" type="date" value={requiredBy} onChange={(e) => setRequiredBy(e.target.value)} aria-label="Required by" title="Required by" />
              <button type="button" className="btn btn-sm btn-signal" disabled={!!busy} onClick={() => act("wos", selected.map((r) => r.lineId), { priority, requiredBy })}><Factory size={13} /> {busy === "wos" ? "Opening…" : "Open their work orders"}</button>
            </>}
            {mayPr && order.confirmed && selected.some((r) => r.workOrders.length) && <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => setRaising({ lineIds: selected.map((r) => r.lineId) })}><ShoppingCart size={13} /> Raise their PRs</button>}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set())}>Clear</button>
          </div>
        )}
      </Panel>

      <RepriceDrawer open={repricing} onClose={() => setRepricing(false)} orderId={id} order={order} onDone={() => { setRepricing(false); reload(); }} />
      <OrderRemovalModal open={removing} onClose={() => setRemoving(false)} orderId={id} onDone={() => { setRemoving(false); navigate("/production/panel-orders"); }} />
      <RequisitionsModal open={Boolean(raising)} onClose={() => setRaising(null)} orderId={id} order={order} lineIds={raising?.lineIds || []} rows={rows} onDone={() => reload()} />
    </div>
  );
}

function PanelGroup({ type, list, picked, toggle, toggleAll, orderId, openRows, toggleOpen }) {
  const all = list.every((r) => picked.has(String(r.lineId)));
  const qty = list.reduce((t, r) => t + r.quantity, 0);
  return (
    <>
      <tr className="pnl-group"><td><input type="checkbox" checked={all} onChange={(e) => toggleAll(list, e.target.checked)} aria-label={`Select every ${type}`} /></td>
        <td colSpan={11}>{type} — {list.length} line(s), {fmtNum(qty, 0)} panel(s) · BOMs {list.filter((r) => r.bom).length}/{list.length} · on work orders {list.filter((r) => r.workOrders.length).length}/{list.length}</td></tr>
      {list.map((r) => {
        const open = openRows.has(String(r.lineId));
        return (
        <Fragment key={r.lineId}>
        <tr className={open ? "lbv-open" : undefined}>
          <td><input type="checkbox" checked={picked.has(String(r.lineId))} onChange={() => toggle(r)} aria-label={`Select ${r.description}`} /></td>
          <td className="pnl-muted">{r.lineNo}</td>
          <td><span className="pnl-name"><b>{r.description}</b><small>{r.item?.sku}{r.panel ? ` · ${r.panel.components} components · ${r.panel.source === "QUOTATION" ? r.panel.quotationNumber : r.panel.boq?.sheet ? `sheet ${r.panel.boq.sheet}` : "order"}` : ""}{r.floor ? ` · ${r.floor.label}` : ""}</small></span></td>
          <td className="right pnl-mini">{fmtNum(r.quantity, 0)}</td>
          <td className="right pnl-mini" title={r.price ? (r.price.source === "PRICE_LIST" ? `Price list${r.price.row ? `, row ${r.price.row}` : ""}` : `Typed${r.price.listRate != null ? ` (list ${fmtNum(r.price.listRate, 2)})` : ""}`) : undefined}>
            {r.rate > 0 ? <>{fmtNum(r.value, 0)}{r.discountPercent ? <small className="pnl-muted" style={{ display: "block" }}>{fmtNum(r.rate, 2)} each · −{fmtNum(r.discountPercent, 2)}%</small> : <small className="pnl-muted" style={{ display: "block" }}>{fmtNum(r.rate, 2)} each</small>}</> : <span className="pnl-state pnl-state--BOM">No rate</span>}
          </td>
          <td>{r.bom ? <Link to={`/production/boms/${r.bom._id}`} className="pnl-mini">{r.bom.label}</Link> : r.materials.unmatched ? <span className="pnl-muted">{r.materials.unmatched} to match</span> : r.panel ? <span className="pnl-muted">to make</span> : "—"}</td>
          <td><span className="pnl-wos">{r.workOrders.length ? r.workOrders.map((w) => (
            <Fragment key={w._id}>
              <Link className="pnl-wo" to={`/production/work-orders/${w._id}`} title={`${w.quantity} · ${w.stageLabel}${w.bom ? "" : " · no BOM"}`}>{w.number}</Link>
              {(w.requisitions || []).map((pr) => <Link key={pr._id} className="pnl-pr" to={`/workflow/requisitions/${pr._id}`} title={`${pr.number} · ${String(pr.status || "").toLowerCase().replace(/_/g, " ")}`}>{pr.number}</Link>)}
            </Fragment>
          )) : <span className="pnl-muted">—</span>}</span></td>
          <td><span className={`pnl-state pnl-state--${r.state.key}`}>{r.state.label}</span></td>
          <td className="right pnl-mini">{fmtNum(r.built, 0)}/{fmtNum(r.quantity, 0)}</td>
          <td className="right pnl-mini">{fmtNum(r.qcPassed, 0)}</td>
          <td className="right pnl-mini">{r.dispatched ? <><Truck size={12} /> {fmtNum(r.dispatched, 0)}</> : 0}</td>
          <td className="right">
            <button type="button" className="lbv-toggle" aria-expanded={open} aria-controls={`row-bom-${r.lineId}`}
              aria-label={`${open ? "Hide" : "Show"} the BOM of ${r.description}`} title={open ? "Hide this panel's BOM" : "This panel's BOM, reconciled: BOQ = BOM = work orders"} onClick={() => toggleOpen(r)}>
              {open ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            </button>
          </td>
        </tr>
        {open && (
          <tr className="lbv-row" id={`row-bom-${r.lineId}`}>
            <td colSpan={12}><LineBomView soId={orderId} lineId={r.lineId} compact /></td>
          </tr>
        )}
        </Fragment>
        );
      })}
    </>
  );
}

function ResultNote({ result, onClose }) {
  const left = (result.results || []).filter((r) => !["MADE", "REUSED", "OPENED", "HAS_BOM", "PLANNED"].includes(r.state));
  const used = (result.results || []).filter((r) => r.state === "REUSED");
  const attachedTo = (result.results || []).flatMap((r) => r.attached || []);
  return (
    <div className={`banner ${left.length ? "warn" : "info"} pnl-note`} role="status">
      <CircleAlert size={14} />
      <div>
        {result.kind === "boms"
          ? <b>BOMs: {result.summary.made} made, {result.summary.reused} identical approved BOM(s) used, {result.summary.hasBom} already had one{result.summary.waits ? `, ${result.summary.waits} made when the order is confirmed` : ""}.{attachedTo.length ? ` Attached to ${attachedTo.length} open work order(s).` : ""}</b>
          : <b>Work orders: {result.summary.opened} opened ({result.summary.withBom} with their BOM), {result.summary.planned} line(s) already planned.</b>}
        {used.length > 0 && <ul>{used.slice(0, 12).map((r) => <li key={r.lineId}>{r.lineNo}. {r.name}: uses approved {r.bom?.label}{r.bom?.salesOrderNumber ? ` (made for ${r.bom.salesOrderNumber})` : ""}</li>)}{used.length > 12 && <li>… and {used.length - 12} more</li>}</ul>}
        {left.length > 0 && <ul>{left.slice(0, 12).map((r) => <li key={r.lineId}>{r.lineNo}. {r.name}: {r.message}</li>)}{left.length > 12 && <li>… and {left.length - 12} more</li>}</ul>}
      </div>
      <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: "auto" }} onClick={onClose}>Close</button>
    </div>
  );
}
