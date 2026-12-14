import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  FileText, ChartColumn, TrendingUp, Clock, PackageX, Wallet, ShieldAlert, Users, ArrowUp, ArrowDown, Minus,
  PieChart, Factory, Boxes, ShoppingCart, ShieldCheck, Truck, Landmark, Wrench, ListChecks, BellRing, RefreshCw,
  CalendarDays, CircleAlert, Table2, CheckCircle2,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { toNumber, toDate } from "../../lib/intl.js";
import BiometricTodayCard from "../../components/BiometricTodayCard.jsx";
import { Skeleton } from "../../components/primitives.jsx";
import { Donut, Legend, GroupedBars, DataTable, SERIES } from "./charts.jsx";
import "../../styles/admin-dashboard.css";

/**
 * Manufacturing ERP dashboard — the management view (admin / approvers).
 *
 * One call to /api/dashboard/overview; every figure comes from live records and carries how
 * it was counted (hover any tile). Nothing is filled in: a figure with no data shows "—" and
 * says why, and the one the ERP does not record (customer complaints) says so.
 */

const inr = (n) => {
  if (n == null || Number.isNaN(Number(n))) return "—";
  const a = Math.abs(n);
  if (a >= 1e7) return `₹ ${(n / 1e7).toFixed(2)} Cr`;
  if (a >= 1e5) return `₹ ${(n / 1e5).toFixed(2)} Lakh`;
  return `₹ ${toNumber(Math.round(n))}`;
};
const num = (n) => (n == null ? "—" : toNumber(n));
const pctTxt = (n) => (n == null ? "—" : `${Number(n).toFixed(Number.isInteger(n) ? 0 : 1)}%`);
/* Dates are India time, whatever the viewer's own time zone. */
const fmtDay = (d) => (d ? toDate(d, { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");
const fmtIstDay = (ymd) => { const [y, m, dd] = String(ymd || "").split("-").map(Number); return y ? toDate(new Date(Date.UTC(y, m - 1, dd)), { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "—"; };

/** A change, with the direction that is good for this figure. Arrow + words, never colour alone. */
function Delta({ value, unit = "%", good = "up", suffix, quiet }) {
  if (value == null && quiet) return null;
  if (value == null) return <span className="mgd-delta is-flat" title={suffix ? `No figure to compare with (${suffix})` : "No figure to compare with"}><Minus size={12} aria-hidden="true" /> no earlier figure</span>;
  if (value === 0) return <span className="mgd-delta is-flat"><Minus size={12} aria-hidden="true" /> no change{suffix ? ` ${suffix}` : ""}</span>;
  const up = value > 0;
  const better = good === "up" ? up : !up;
  const Icon = up ? ArrowUp : ArrowDown;
  return (
    <span className={`mgd-delta ${better ? "is-good" : "is-bad"}`}>
      <Icon size={12} aria-hidden="true" /> {Math.abs(value)}{unit}<span className="sr-only">{up ? " up" : " down"}</span>{suffix ? ` ${suffix}` : ""}
    </span>
  );
}

function Kpi({ icon: Icon, tint, label, value, sub, delta, hint, to, bar, i, children }) {
  const navigate = useNavigate();
  /* Rises in with CSS (.rise-in), not framer-motion: see index.css (round 103). */
  return (
    <button type="button" className="mgd-kpi rise-in" style={{ "--i": i || 0 }} title={hint} onClick={() => to && navigate(to)}>
      <span className={`mgd-ic mgd-ic--${tint}`} aria-hidden="true"><Icon size={20} /></span>
      <span className="mgd-kpi__body">
        <span className="mgd-kpi__label">{label}</span>
        <span className="mgd-kpi__value">{value}</span>
        {delta}
        {bar != null && <span className="mgd-bar" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, bar))}%` }} /></span>}
        {sub && <span className="mgd-kpi__sub">{sub}</span>}
        {children}
      </span>
    </button>
  );
}

function Card({ icon: Icon, title, to, extra, children, className = "", hint, tableToggle }) {
  return (
    <section className={`mgd-card ${className}`}>
      <header className="mgd-card__head">
        <Icon size={17} aria-hidden="true" className="mgd-card__icon" />
        <h2 title={hint}>{title}</h2>
        {extra}
        <span className="mgd-card__actions">
          {tableToggle}
          {to && <Link to={to} className="mgd-viewall">View all</Link>}
        </span>
      </header>
      {children}
    </section>
  );
}

function Mini({ label, value, tone = "blue", icon: Icon, to, hint, note }) {
  const body = (
    <>
      <span className="mgd-mini__label">{label}</span>
      <span className="mgd-mini__row">
        {Icon && <span className={`mgd-mini__ic mgd-ic--${tone}`} aria-hidden="true"><Icon size={14} /></span>}
        <span className="mgd-mini__value">{value}</span>
      </span>
      {note && <span className="mgd-mini__note">{note}</span>}
    </>
  );
  return to ? <Link to={to} className={`mgd-mini mgd-mini--${tone}`} title={hint}>{body}</Link> : <div className={`mgd-mini mgd-mini--${tone}`} title={hint}>{body}</div>;
}

const STATE = {
  DELAYED: { label: "Delayed", tone: "red" }, AT_RISK: { label: "At risk", tone: "amber" }, ON_TRACK: { label: "On track", tone: "green" },
  READY: { label: "Ready", tone: "blue" }, DISPATCHED: { label: "Dispatched", tone: "neutral" }, NO_DATE: { label: "No date set", tone: "neutral" },
};

/*
 * A product group keeps its colour whatever its rank: Product Master groups A–E take slots 1–5, any
 * other category the remaining slots in a fixed (key) order, and "Not grouped"/"Others" a neutral grey.
 */
const GROUP_SLOT = { A: 0, B: 1, C: 2, D: 3, E: 4 };
function categoryColours(cats) {
  const extra = cats.filter((c) => c.key !== "Z" && GROUP_SLOT[c.key] == null).map((c) => c.key).sort();
  const free = SERIES.map((_, i) => i).filter((i) => !cats.some((c) => GROUP_SLOT[c.key] === i));
  return cats.map((c) => ({
    ...c,
    color: c.key === "Z" ? "var(--viz-other)" : SERIES[GROUP_SLOT[c.key] ?? free[extra.indexOf(c.key) % Math.max(1, free.length)]],
  }));
}

/*
 * The page's head: drawn at once, figures or not (round 103). It used to wait for the server along
 * with everything else, so on a cold start the first real thing on screen — the title — appeared
 * only when the last figure had been worked out (≈6 s on a far database), and that was the
 * page's Largest Contentful Paint.
 */
function Head({ d, refreshing, onRefresh }) {
  const today = d?.today ? fmtIstDay(d.today) : toDate(new Date(), { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  return (
    <header className="mgd-head">
      <div>
        <h1>Manufacturing ERP Dashboard</h1>
        <p className="mgd-sub">{!d ? "Working out today's figures…" : (d.groups || []).length ? d.groups.join("  |  ") : "All product lines"}</p>
      </div>
      <div className="mgd-head__right">
        <span className="mgd-date"><CalendarDays size={15} aria-hidden="true" /> {today} (Today)</span>
        <button type="button" className="mgd-iconbtn" onClick={onRefresh} disabled={refreshing || !d} title="Refresh"><RefreshCw size={15} className={refreshing ? "mgd-spin" : ""} /><span className="sr-only">Refresh</span></button>
        <Link to="/?view=desk" className="mgd-viewall">My desk</Link>
      </div>
    </header>
  );
}

export default function AdminDashboard() {
  const navigate = useNavigate();
  const { data: d, loading, error, reload, refreshing } = useResource("/dashboard/overview", null, { live: ["SalesOrder", "WorkOrder", "Shipment", "SalesInvoice", "Inspection", "CustomerReceipt"] });
  const [tables, setTables] = useState({});
  const toggle = (k) => setTables((t) => ({ ...t, [k]: !t[k] }));
  const TableBtn = ({ k }) => <button type="button" className="mgd-iconbtn" aria-pressed={Boolean(tables[k])} onClick={() => toggle(k)} title={tables[k] ? "Show the chart" : "Show as a table"}><Table2 size={14} /><span className="sr-only">{tables[k] ? "Show the chart" : "Show as a table"}</span></button>;

  if (loading && !d) {
    /* The placeholders carry keys of their own. Without them React kept the placeholder boxes when
       the figures arrived and turned the chart-row placeholder into the tile grid — to the browser
       one box jumping ~500 px up the page: a layout shift of 0.44 on a phone (round 103). */
    return <div className="mgd" aria-busy="true"><Head d={null} /><div key="kpis-placeholder" className="mgd-kpis">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} height={120} />)}</div><div key="charts-placeholder" className="mgd-row3">{[0, 1, 2].map((i) => <Skeleton key={i} height={260} />)}</div></div>;
  }
  if (error && !d) return <div className="mgd"><div className="mgd-error" role="alert"><CircleAlert size={16} /> The dashboard could not be loaded: {error.message} <button className="btn btn--sm" onClick={reload}>Retry</button> <Link className="btn btn--sm" to="/?view=desk">Open my desk</Link></div></div>;
  /* Never a blank page: an answer without the figures (an old server, a proxy page) says so. */
  if (!d || typeof d !== "object" || !d.kpis) {
    return <div className="mgd"><div className="mgd-error" role="alert"><CircleAlert size={16} /> The server answered without the dashboard figures — the API may not be updated to this release yet. <button className="btn btn--sm" onClick={reload}>Retry</button> <Link className="btn btn--sm" to="/?view=desk">Open my desk</Link></div></div>;
  }

  const k = d.kpis || {};
  const ob = k.orderBook; const sm = k.salesMtd; const pr = k.production; const otd = k.onTimeDelivery; const sh = k.shortages; const ar = k.receivables; const qr = k.qualityRejection; const at = k.attendance;
  const soSegs = (d.soStatus?.buckets || []).map((b, i) => ({ key: b.key, label: b.label, value: b.count, color: SERIES[i % SERIES.length], hint: b.hint, extra: `${inr(b.value)} to invoice`, onClick: () => navigate("/o2c") }));
  const valSegs = categoryColours(d.orderValue?.categories || []).map((c) => ({ key: c.key, label: c.label, value: c.value, color: c.color, hint: c.hint }));
  const bars = (pr?.byCategory || []).map((c) => ({ key: c.key, label: c.label, planned: c.planned, actual: c.actual }));
  const barSeries = [{ key: "planned", label: "Planned (due this month)", color: SERIES[0] }, { key: "actual", label: "Actual (good output this month)", color: SERIES[1] }];

  return (
    <div className="mgd">
      <Head d={d} refreshing={refreshing} onRefresh={() => reload({ fresh: true })} />
      {(d.sectionErrors || []).length > 0 && <div className="mgd-error" role="status"><CircleAlert size={15} /> Some figures could not be computed just now: {d.sectionErrors.map((e) => e.section).join(", ")}. The rest are current.</div>}

      <div className="mgd-kpis">
        <Kpi i={0} icon={FileText} tint="blue" label="Order Book" value={inr(ob?.value)} hint={ob?.hint} to={ob?.link}
          delta={<Delta value={ob?.deltaPct} suffix="booked vs last month" />} sub={ob ? `${num(ob.orders)} orders to invoice` : "—"} />
        <Kpi i={1} icon={ChartColumn} tint="green" label="Sales (MTD)" value={inr(sm?.value)} hint={sm?.hint} to={sm?.link}
          delta={<Delta value={sm?.deltaPct} suffix="vs last month" />} sub={sm ? `${num(sm.invoices)} invoices · excl. GST` : "—"} />
        <Kpi i={2} icon={TrendingUp} tint="orange" label="Production Plan vs Actual" value={pctTxt(pr?.pct)} hint={pr?.hint} to={pr?.link} bar={pr?.pct ?? 0}
          sub={pr ? (pr.planned ? `Planned: ${pr.planned}  |  Completed: ${pr.completed}` : "No work order due this month") : "—"} />
        <Kpi i={3} icon={Clock} tint="purple" label="On-Time Delivery" value={pctTxt(otd?.pct)} hint={otd?.hint} to={otd?.link}
          delta={<Delta value={otd?.deltaPts} unit=" pts" />} sub={otd ? (otd.dated ? `Last 30 days · ${otd.onTime} of ${otd.dated} shipments` : `Last 30 days · ${otd.shipments} shipment(s), none with a committed date`) : "—"} />
        <Kpi i={4} icon={PackageX} tint="red" label="Material Shortages" value={sh ? `${num(sh.items)} Items` : "—"} hint={sh?.hint} to={sh?.link}
          sub={sh ? `Critical: ${sh.critical}  |  To order: ${sh.toOrder}` : "—"} />
        <Kpi i={5} icon={Wallet} tint="teal" label="Receivables Due" value={inr(ar?.value)} hint={ar?.hint} to={ar?.link}
          delta={<Delta value={ar?.deltaPct} good="down" suffix="vs 30 days ago" />} sub={ar ? `${num(ar.overdueInvoices)} invoices overdue (${inr(ar.overdue)})` : "—"} />
        <Kpi i={6} icon={ShieldAlert} tint="yellow" label="Quality Rejection" value={pctTxt(qr?.pct)} hint={qr?.hint} to={qr?.link}
          delta={<Delta value={qr?.deltaPts} unit=" pts" good="down" />} sub={qr ? (qr.inspected ? `This month · ${num(qr.notAccepted)} of ${num(qr.inspected)} not accepted` : "No inspection recorded this month") : "—"} />
        <Kpi i={7} icon={Users} tint="blue" label="HR register attendance" value={at?.marked ? `${at.present} / ${at.staff}` : "—"} hint={at?.hint} to={at?.link} bar={at?.marked ? at.pct : null}
          sub={at ? (at.marked ? `Present · ${pctTxt(at.pct)}` : `${at.staff} registered · not marked today`) : "HR register not available"} />
      </div>

      <BiometricTodayCard />
      <div className="mgd-row3">
        <Card icon={PieChart} title="Sales Order Status" to="/o2c" tableToggle={<TableBtn k="so" />} hint="Open confirmed orders by the least advanced of their work orders">
          {tables.so ? <DataTable caption="Sales order status" columns={[{ key: "label", label: "Stage" }, { key: "value", label: "Orders", num: true }, { key: "extra", label: "To invoice" }]} rows={soSegs} />
            : (
              <div className="mgd-donutrow">
                <Donut label="Sales orders by stage" segments={soSegs} center={num(d.soStatus?.total)} centerSub="Orders" format={(v) => `${v} order${v === 1 ? "" : "s"}`} />
                <Legend items={soSegs} total={d.soStatus?.total} format={num} />
              </div>
            )}
        </Card>
        <Card icon={Factory} title="Production Overview (This Month)" to="/workflow/work-orders" tableToggle={<TableBtn k="prod" />} hint={pr?.hint}>
          {!bars.length ? <p className="mgd-empty">No work order due this month and no output booked yet.</p>
            : tables.prod ? <DataTable caption="Production planned vs actual" columns={[{ key: "label", label: "Product group" }, { key: "planned", label: "Planned", num: true }, { key: "actual", label: "Actual", num: true }]} rows={bars} />
              : (
                <>
                  <Legend items={barSeries.map((s) => ({ ...s, value: bars.reduce((t, b) => t + (Number(b[s.key]) || 0), 0) }))} format={(v) => `${num(v)} units`} />
                  <GroupedBars label="Planned and actual units by product group" data={bars} series={barSeries} format={(v) => `${num(v)} units`} />
                </>
              )}
        </Card>
        <Card icon={PieChart} title="Order Value by Product" to="/o2c" tableToggle={<TableBtn k="val" />} hint={d.orderValue?.hint}>
          {!valSegs.length ? <p className="mgd-empty">Nothing left to invoice on open orders.</p>
            : tables.val ? <DataTable caption="Order value by product" columns={[{ key: "label", label: "Product group" }, { key: "value", label: "To invoice", num: true, format: inr }]} rows={valSegs} />
              : (
                <div className="mgd-donutrow">
                  <Donut label="Order book by product group" segments={valSegs} center={inr(d.orderValue?.total)} centerSub="Total" format={inr} />
                  <Legend items={valSegs} total={d.orderValue?.total} format={inr} />
                </div>
              )}
        </Card>
      </div>

      <div className="mgd-row3">
        <Card icon={Boxes} title="Material Stock Status" to="/inventory/low-stock" hint={d.stock?.hint} extra={d.stock ? <span className="mgd-card__meta">Total items <b>{num(d.stock.total)}</b></span> : null}>
          <div className="mgd-minis mgd-minis--3">
            <Mini label="Low stock" value={num(d.stock?.low)} tone="amber" icon={CircleAlert} to="/inventory/low-stock" note="items" />
            <Mini label="Out of stock" value={num(d.stock?.out)} tone="red" icon={PackageX} to="/inventory/low-stock" note="items" />
            <Mini label="Normal stock" value={num(d.stock?.normal)} tone="green" icon={CheckCircle2} to="/inventory/balances" note="items" />
          </div>
        </Card>
        <Card icon={ShoppingCart} title="Purchase Status" to="/purchase/orders">
          <div className="mgd-minis">
            <Mini label="PR pending approval" value={num(d.purchase?.prPending)} tone="orange" to={d.purchase?.links?.prPending} />
            <Mini label="RFQ open" value={num(d.purchase?.rfqOpen)} tone="blue" to={d.purchase?.links?.rfqOpen} />
            <Mini label="PO pending approval" value={num(d.purchase?.poPending)} tone="red" to={d.purchase?.links?.poPending} />
            <Mini label="Material awaited" value={num(d.purchase?.materialAwaited)} tone="orange" to={d.purchase?.links?.materialAwaited} hint="Approved purchase orders not fully received" />
          </div>
        </Card>
        <Card icon={ShieldCheck} title="Quality & Testing" to="/quality/queue">
          <div className="mgd-minis">
            <Mini label="Inspection pending" value={num(d.quality?.inspectionPending)} tone="orange" to={d.quality?.links?.inspectionPending} hint="Inspections raised and not yet recorded" />
            <Mini label="NCR open" value={num(d.quality?.ncrOpen)} tone="red" to={d.quality?.links?.ncrOpen} />
            <Mini label="Testing pending" value={num(d.quality?.testingPending)} tone="blue" to={d.quality?.links?.testingPending} hint="Built work orders waiting for final inspection / QC approval" />
            <Mini label="Rework open" value={num(d.quality?.reworkOpen)} tone="amber" to={d.quality?.links?.reworkOpen} />
          </div>
          {d.quality?.complaintsNote && <p className="mgd-footnote" title={d.quality.complaintsNote}>Customer complaints: not recorded in the ERP yet.</p>}
        </Card>
      </div>

      <div className="mgd-row3">
        <Card icon={Truck} title="Dispatch Status" to="/dispatch/desk" hint={d.dispatch?.hint}>
          <div className="mgd-minis">
            <Mini label="Ready for dispatch" value={num(d.dispatch?.ready)} tone="green" to={d.dispatch?.links?.ready} note="orders" />
            <Mini label="Clearance pending" value={num(d.dispatch?.clearancePending)} tone="orange" to={d.dispatch?.links?.clearancePending} note="shipments" />
            <Mini label="Awaiting invoice" value={num(d.dispatch?.awaitingInvoice)} tone="amber" to={d.dispatch?.links?.awaitingInvoice} note="challans" />
            <Mini label="Dispatched today" value={num(d.dispatch?.dispatchedToday)} tone="blue" to={d.dispatch?.links?.dispatchedToday} note="shipments" />
          </div>
        </Card>
        <Card icon={Landmark} title="Finance Overview" to="/accounts/reports" hint={d.finance?.hint}>
          <div className="mgd-minis">
            <Mini label="Receivables" value={inr(d.finance?.receivables?.value)} tone="teal" to={d.finance?.links?.receivables} note={<Delta value={d.finance?.receivables?.deltaPct} good="down" quiet />} />
            <Mini label="Payables" value={inr(d.finance?.payables?.value)} tone="red" to={d.finance?.links?.payables} note={<Delta value={d.finance?.payables?.deltaPct} good="down" quiet />} />
            <Mini label="Today's collection" value={inr(d.finance?.collectionToday?.value)} tone="green" to={d.finance?.links?.collectionToday} note={<Delta value={d.finance?.collectionToday?.deltaPct} suffix="vs yesterday" quiet />} />
            <Mini label="Cash & bank balance" value={inr(d.finance?.cash?.value)} tone="blue" to={d.finance?.links?.cash} note={d.finance?.cash ? `${d.finance.cash.accounts} account(s)` : null} />
          </div>
        </Card>
        <Card icon={Wrench} title="Maintenance" to="/maintenance/tickets" hint={d.maintenance?.hint}>
          <div className="mgd-minis">
            <Mini label="Breakdowns" value={num(d.maintenance?.breakdowns)} tone="red" to={d.maintenance?.links?.breakdowns} />
            <Mini label="PM due (7 days)" value={num(d.maintenance?.pmDue)} tone="orange" to={d.maintenance?.links?.pmDue} />
            <Mini label="Open tickets" value={num(d.maintenance?.openTickets)} tone="blue" to={d.maintenance?.links?.openTickets} />
            <Mini label="Closed (this month)" value={num(d.maintenance?.closedThisMonth)} tone="green" to={d.maintenance?.links?.closedThisMonth} />
          </div>
        </Card>
      </div>

      <div className="mgd-row2">
        <Card icon={ListChecks} title="Production Order Tracker" to="/o2c" hint="Open orders by committed delivery date; progress = order-to-cash steps done">
          {!(d.tracker || []).length ? <p className="mgd-empty">No open order.</p> : (
            <div className="table-wrap"><table className="grid-table mgd-tracker">
              <thead><tr><th>#</th><th>Order No. / Customer</th><th>Product</th><th className="num">Qty</th><th>Delivery Date</th><th>Progress</th><th>Status</th><th><span className="sr-only">Action</span></th></tr></thead>
              <tbody>{d.tracker.map((r, i) => {
                const st = STATE[r.state] || STATE.NO_DATE;
                return (
                  <tr key={r._id}>
                    <td data-label="#">{i + 1}</td>
                    <td data-label="Order"><div className="mono-xs">{r.number}</div><div className="mgd-ellipsis mgd-muted mgd-cust" title={r.customer || ""}>{r.customer || "—"}</div></td>
                    <td data-label="Product" className="mgd-prod" title={r.product}><div className="mgd-ellipsis">{r.product}</div>{r.stage && <div className="mgd-ellipsis mgd-muted">{r.stage.code} · {r.stage.name}</div>}</td>
                    <td data-label="Qty" className="num">{num(r.quantity)}</td>
                    <td data-label="Delivery Date">{fmtDay(r.due)}</td>
                    <td data-label="Progress">{r.progress == null ? "—" : <span className="mgd-progress"><span className={`mgd-bar mgd-bar--${st.tone}`}><span style={{ width: `${r.progress}%` }} /></span><span className="mono-xs">{r.progress}%</span></span>}</td>
                    <td data-label="Status"><span className={`mgd-state mgd-state--${st.tone}`}>{st.label}</span></td>
                    <td><Link className="mgd-viewbtn" to={r.link}>View</Link></td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          )}
        </Card>
        <Card icon={BellRing} title="Needs Your Attention" to="/approvals">
          <ul className="mgd-attn">
            {(d.attention || []).map((a) => (
              <li key={a.key} className={a.count ? `is-${a.tone}` : "is-clear"}>
                <span className="mgd-attn__dot" aria-hidden="true">{a.count ? <CircleAlert size={14} /> : <CheckCircle2 size={14} />}</span>
                <span className="mgd-attn__text">{a.count ? <><b>{a.key === "receivables" ? `${inr(a.amount)} on ${a.count}` : a.count}</b> {a.text}</> : <>No {a.text}</>}</span>
                {a.count > 0 && <Link className="mgd-viewbtn" to={a.link}>View</Link>}
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <p className="mgd-foot">Live figures, India time. Hover a tile for how it is counted. Updated {new Date(d.asOf).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}.</p>
    </div>
  );
}
