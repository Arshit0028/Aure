import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import {
  ArrowUp, ArrowDown, Minus, ChevronRight, CircleAlert, TriangleAlert, Info, Table2, BellRing, ListChecks,
  ShieldAlert, Clock, Inbox, CheckCircle2, Lightbulb, ArrowRight,
} from "lucide-react";
import { StatusPill } from "../../components/primitives.jsx";
import { Donut, Legend, GroupedBars, DataTable, SERIES } from "../dashboard/charts.jsx";

/**
 * The building blocks every department dashboard is made of (pages/dashboards/ModuleDashboard.jsx).
 * One layout, one type scale, one interaction: every KPI, flow step, chart segment and list opens
 * the records behind it (the drill-down page), and every chart has a table view.
 */

/* ------------------------------------------------------------------ formatting */

const IST = { timeZone: "Asia/Kolkata" };
export const inr = (n, { full = false } = {}) => {
  if (n == null || Number.isNaN(Number(n))) return "—";
  const v = Number(n); const a = Math.abs(v);
  if (!full && a >= 1e7) return `₹ ${(v / 1e7).toFixed(2)} Cr`;
  if (!full && a >= 1e5) return `₹ ${(v / 1e5).toFixed(2)} L`;
  return `₹ ${Math.round(v).toLocaleString("en-IN")}`;
};
const num = (n, d = 2) => (n == null || Number.isNaN(Number(n)) ? "—" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: d }));
export const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", ...IST }) : "—");
const dayTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", ...IST }) : "—");
const mins = (n) => { if (n == null) return "—"; const v = Math.round(Number(n)); return v >= 120 ? `${num(v / 60, 1)} h` : `${v} min`; };

/**
 * The server answered "No route for …": the web app is newer than the API it talks to (the
 * backend of this release is not deployed yet). Said plainly, instead of "no such dashboard".
 */
export const apiMissing = (error) => error?.code === "NOT_FOUND" && /^No route for /.test(error?.message || "");
export const API_MISSING_TEXT = "The server is still on an earlier release — the dashboards' part of the API is not on it yet. Deploy this release's backend, then refresh this page.";

/** One formatter per value kind the API declares (kpi.format, column.format, chart.format). */
export function fmt(value, format, { compact = true } = {}) {
  if (value == null || value === "") return "—";
  switch (format) {
    case "money": return inr(value, { full: !compact });
    case "pct": return `${num(value, 1)}%`;
    case "qty": return num(value, 2);
    case "count": return num(value, 0);
    case "minutes": return mins(value);
    case "hours": return `${num(value, 1)} h`;
    case "days": return `${num(value, 0)} d`;
    case "date": return day(value);
    case "datetime": return dayTime(value);
    default: return typeof value === "number" ? num(value) : String(value);
  }
}
const words = (v) => String(v || "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/** A drill-down link: /dashboards/:id/drill/:key?…params…&…the dashboard's own filters. */
export function drillHref(dashId, ref, query) {
  if (!ref) return null;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) if (v != null && v !== "") qs.set(k, v);
  for (const [k, v] of Object.entries(ref.params || {})) if (v != null && v !== "") qs.set(k, v);
  return `/dashboards/${dashId}/drill/${ref.key}?${qs.toString()}`;
}

/** Colour follows the category's key (stable order of keys), never its rank; "Others" is grey. */
export function colourByKey(items) {
  const keys = items.filter((i) => i.key !== "OTHERS" && i.key !== "NONE").map((i) => String(i.key)).sort();
  return items.map((i) => ({ ...i, color: i.key === "OTHERS" || i.key === "NONE" ? "var(--viz-other)" : SERIES[keys.indexOf(String(i.key)) % SERIES.length] }));
}

/** At most `n` slices: the largest n − 1 and the rest summed as "Others" (which opens nothing). */
export function foldTo(items, n) {
  const named = items.filter((i) => i.key !== "OTHERS");
  if (items.length <= n) return items;
  const sorted = [...named].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0));
  const keep = sorted.slice(0, n - 1);
  const rest = [...sorted.slice(n - 1), ...items.filter((i) => i.key === "OTHERS")];
  return [...keep, { key: "OTHERS", label: "Others", value: rest.reduce((t, i) => t + (Number(i.value) || 0), 0), count: rest.reduce((t, i) => t + (Number(i.count) || 0), 0), drill: null }];
}

/* ------------------------------------------------------------------ pieces */

export function Delta({ delta }) {
  if (!delta) return null;
  const unit = delta.unit === "pts" ? " pts" : "%";
  if (delta.pct == null) return <span className="dsh-delta is-flat" title={delta.label}><Minus size={12} aria-hidden="true" /> no earlier figure</span>;
  if (delta.pct === 0) return <span className="dsh-delta is-flat"><Minus size={12} aria-hidden="true" /> no change {delta.label}</span>;
  const up = delta.pct > 0;
  const tone = delta.good === "flat" ? "is-flat" : (delta.good === "down" ? !up : up) ? "is-good" : "is-bad";
  const Icon = up ? ArrowUp : ArrowDown;
  return (
    <span className={`dsh-delta ${tone}`} title={`Previous period: ${delta.prev ?? "—"}`}>
      <Icon size={12} aria-hidden="true" />{Math.abs(delta.pct)}{unit}<span className="sr-only">{up ? " up" : " down"}</span> <span className="dsh-delta__label">{delta.label}</span>
    </span>
  );
}

export function KpiCard({ k, href, i = 0 }) {
  const reduce = useReducedMotion();
  const body = (
    <>
      <span className="dsh-kpi__label">{k.label}</span>
      <span className="dsh-kpi__value">{fmt(k.value, k.format)}</span>
      <Delta delta={k.delta} />
      {k.sub && <span className="dsh-kpi__sub">{k.sub}</span>}
      {href && <ChevronRight size={15} className="dsh-kpi__go" aria-hidden="true" />}
    </>
  );
  const cls = `dsh-kpi${k.tone ? ` dsh-tone--${k.tone}` : ""}`;
  const motionProps = reduce ? {} : { initial: { opacity: 0, y: 6 }, animate: { opacity: 1, y: 0 }, transition: { delay: i * 0.025, duration: 0.22 } };
  return (
    <motion.div {...motionProps} className="dsh-kpi-wrap">
      {href ? <Link to={href} className={cls} title={k.hint || `Open the records behind "${k.label}"`}>{body}</Link> : <div className={cls} title={k.hint || undefined}>{body}</div>}
    </motion.div>
  );
}

export function Card({ title, hint, icon: Icon, actions, children, className = "", tone }) {
  return (
    <section className={`dsh-card ${className}${tone ? ` dsh-card--${tone}` : ""}`}>
      <header className="dsh-card__head">
        {Icon && <Icon size={16} aria-hidden="true" className="dsh-card__icon" />}
        <h2>{title}</h2>
        {actions && <span className="dsh-card__actions">{actions}</span>}
      </header>
      {hint && <p className="dsh-card__hint">{hint}</p>}
      {children}
    </section>
  );
}

function TableToggle({ on, onClick }) {
  return (
    <button type="button" className="dsh-iconbtn" aria-pressed={on} onClick={onClick} title={on ? "Show the chart" : "Show as a table"}>
      <Table2 size={14} aria-hidden="true" /><span className="sr-only">{on ? "Show the chart" : "Show as a table"}</span>
    </button>
  );
}

/* ------------------------------------------------------------------ attention */

const NOTICE_ICON = { alert: ShieldAlert, warn: Clock, info: Info };
export function Attention({ items = [], dashId, query }) {
  const sorted = [...items].sort((a, b) => ({ alert: 0, warn: 1, info: 2 }[a.tone] - { alert: 0, warn: 1, info: 2 }[b.tone]));
  return (
    <Card title="Needs your attention" icon={BellRing} className="dsh-attention">
      {!sorted.length ? (
        <p className="dsh-allclear"><CheckCircle2 size={16} aria-hidden="true" /> All clear — nothing here needs action right now.</p>
      ) : (
        <ul className="dsh-notices">
          {sorted.map((n, i) => {
            const Icon = NOTICE_ICON[n.tone] || Info;
            const to = n.drill ? drillHref(dashId, n.drill, query) : n.link;
            const inner = (<><Icon size={15} aria-hidden="true" className="dsh-notice__ic" /><b className="dsh-notice__count">{n.count ?? ""}</b><span>{n.text}</span>{to && <ChevronRight size={14} aria-hidden="true" className="dsh-notice__go" />}</>);
            return <li key={i} className={`dsh-notice dsh-notice--${n.tone}`}>{to ? <Link to={to}>{inner}</Link> : <span className="dsh-notice__row">{inner}</span>}</li>;
          })}
        </ul>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ flow */

export function FlowStrip({ flow, dashId, query }) {
  if (!flow?.steps?.length) return null;
  const vf = flow.valueFormat || "money";
  return (
    <Card title={flow.title} hint={flow.hint} icon={ArrowRight} className="dsh-flowcard">
      <ol className="dsh-flow" aria-label={flow.title}>
        {flow.steps.map((s, i) => {
          const to = s.drill ? drillHref(dashId, s.drill, query) : null;
          const inner = (
            <>
              <span className="dsh-step__n" aria-hidden="true">{i + 1}</span>
              <span className="dsh-step__label">{s.label}</span>
              <span className="dsh-step__count">{s.count == null ? "—" : fmt(s.count, "count")}</span>
              {s.value != null && s.value !== 0 && <span className="dsh-step__value">{fmt(s.value, vf)}{flow.valueLabel ? ` ${flow.valueLabel}` : ""}</span>}
              {s.count == null && s.hint && <span className="dsh-step__value">{s.hint}</span>}
            </>
          );
          return (
            <li key={s.key} className={`dsh-step${s.tone ? ` dsh-step--${s.tone}` : ""}`} title={s.hint || undefined}>
              {to ? <Link to={to} className="dsh-step__box">{inner}</Link> : <span className="dsh-step__box">{inner}</span>}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

/* ------------------------------------------------------------------ trend (line chart) */

/** Lines over months: one axis from zero, 2px lines, crosshair + tooltip, markers open the month's records. */
function LineChart({ points, series, format, onPick }) {
  const box = useRef(null);
  const [W, setW] = useState(640);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 230; const L = 58; const R = 12; const T = 12; const B = 30;
  const vals = points.flatMap((p) => series.map((s) => Number(p[s.key]) || 0));
  const rawMax = Math.max(0, ...vals);
  const top = (() => { if (!(rawMax > 0)) return 4; const raw = rawMax / 4; const p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 2.5, 5, 10].map((f) => f * p).find((v) => v >= raw) * 4; })();
  const pw = W - L - R; const ph = H - T - B;
  const x = (i) => L + (points.length <= 1 ? pw / 2 : (i / (points.length - 1)) * pw);
  const y = (v) => T + ph - (v / top) * ph;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const every = Math.ceil(points.length / Math.max(2, Math.floor(pw / 64)));
  const near = (clientX) => { const b = box.current.getBoundingClientRect(); const px = clientX - b.left; let best = 0; let d = Infinity; points.forEach((_, i) => { const dd = Math.abs(x(i) - px); if (dd < d) { d = dd; best = i; } }); return best; };
  return (
    <div className="dsh-line" ref={box}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Trend: ${series.map((s) => s.label).join(", ")}`}
        onMouseMove={(e) => setHover(near(e.clientX))} onMouseLeave={() => setHover(null)} onTouchStart={(e) => setHover(near(e.touches[0].clientX))}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? "mgd-axis" : "mgd-grid"} />
            <text x={L - 6} y={y(t) + 3.5} textAnchor="end" className="mgd-tick">{fmt(t, format)}</text>
          </g>
        ))}
        {points.map((p, i) => (i % every === 0 || i === points.length - 1) && <text key={p.key} x={x(i)} y={H - 10} textAnchor={i === points.length - 1 && points.length > 1 ? "end" : i === 0 && points.length > 1 ? "start" : "middle"} className="mgd-xlabel">{p.label}</text>)}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ph} className="dsh-crosshair" />}
        {series.map((s, si) => (
          <polyline key={s.key} fill="none" stroke={SERIES[si % SERIES.length]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
            points={points.map((p, i) => `${x(i)},${y(Number(p[s.key]) || 0)}`).join(" ")} />
        ))}
        {hover != null && series.map((s, si) => {
          const v = Number(points[hover][s.key]) || 0;
          return (
            <g key={s.key} className={s.drill ? "dsh-mark is-link" : "dsh-mark"} onClick={() => s.drill && onPick(s, points[hover])}>
              <circle cx={x(hover)} cy={y(v)} r="12" fill="transparent" />
              <circle cx={x(hover)} cy={y(v)} r="4.5" fill={SERIES[si % SERIES.length]} stroke="var(--surface)" strokeWidth="2" />
            </g>
          );
        })}
      </svg>
      {hover != null && (
        <div className="mgd-tip dsh-tip" role="status" style={{ left: Math.min(x(hover) + 12, W - 190), top: 8 }}>
          <b>{points[hover].label}</b>
          {series.map((s, si) => <span key={s.key} className="dsh-tip__row"><i style={{ background: SERIES[si % SERIES.length] }} />{s.label}: {fmt(points[hover][s.key], format)}</span>)}
          {series.some((s) => s.drill) && <span className="dsh-tip__hint">Click a point for its records</span>}
        </div>
      )}
    </div>
  );
}

export function TrendCard({ trend, dashId, query }) {
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  if (!trend?.points?.length) return null;
  const pick = (s, p) => navigate(drillHref(dashId, { key: s.drill.key, params: { ...s.drill.params, month: p.key } }, query));
  const empty = trend.points.every((p) => trend.series.every((s) => !Number(p[s.key])));
  return (
    <Card title={trend.title} hint={trend.hint} icon={ListChecks} actions={<TableToggle on={table} onClick={() => setTable((t) => !t)} />} className="dsh-trend">
      {table ? (
        <DataTable caption={trend.title} columns={[{ key: "label", label: "Month" }, ...trend.series.map((s) => ({ key: s.key, label: s.label, num: true, format: (v, r) => (s.drill ? <Link to={drillHref(dashId, { key: s.drill.key, params: { ...s.drill.params, month: r.key } }, query)}>{fmt(v, trend.format)}</Link> : fmt(v, trend.format)) }))]} rows={trend.points} />
      ) : (
        <>
          {empty && <p className="dsh-empty">Nothing was recorded in these months.</p>}
          <LineChart points={trend.points} series={trend.series} format={trend.format} onPick={pick} />
          <ul className="dsh-keys">
            {trend.series.map((s, si) => {
              const total = trend.points.reduce((t, p) => t + (Number(p[s.key]) || 0), 0);
              return <li key={s.key}><i style={{ background: SERIES[si % SERIES.length] }} aria-hidden="true" />{s.label}<b>{fmt(total, trend.format)}</b></li>;
            })}
          </ul>
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ plan vs actual */

export function PlanActualCard({ pa, dashId, query }) {
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  if (!pa?.rows?.length) return null;
  const plan = pa.rows.reduce((t, r) => t + (Number(r.plan) || 0), 0);
  const actual = pa.rows.reduce((t, r) => t + (Number(r.actual) || 0), 0);
  const series = [{ key: "plan", label: pa.planLabel || "Plan", color: "var(--viz-1)" }, { key: "actual", label: pa.actualLabel || "Actual", color: "var(--viz-3)" }];
  const go = (r, key) => { const ref = key === "actual" && r.actualDrill ? r.actualDrill : r.drill; if (ref) navigate(drillHref(dashId, ref, query)); };
  return (
    <Card title={pa.title} hint={pa.hint} icon={ListChecks} actions={<TableToggle on={table} onClick={() => setTable((t) => !t)} />} className="dsh-pa">
      <p className="dsh-pa__sum"><span>{series[0].label}: <b>{fmt(plan, pa.format)}</b></span><span>{series[1].label}: <b>{fmt(actual, pa.format)}</b></span>{plan > 0 && <span>Achieved: <b>{Math.round((actual / plan) * 100)}%</b></span>}</p>
      {!plan && !actual ? <p className="dsh-empty">Nothing was planned or recorded in these months.</p> : table ? (
        <DataTable caption={pa.title} columns={[{ key: "label", label: "" }, ...series.map((s) => ({ key: s.key, label: s.label, num: true, format: (v, r) => (r.drill ? <button type="button" className="mgd-linkish" onClick={() => go(r, s.key)}>{fmt(v, pa.format)}</button> : fmt(v, pa.format)) })), { key: "pct", label: "Achieved", num: true, format: (v, r) => (r.plan ? `${Math.round((r.actual / r.plan) * 100)}%` : "—") }]} rows={pa.rows} />
      ) : (
        <>
          <GroupedBars data={pa.rows} series={series} label={pa.title} format={(v) => fmt(v, pa.format)} onSelect={(r, s) => go(r, s.key)} />
          <ul className="dsh-keys">{series.map((s) => <li key={s.key}><i style={{ background: s.color }} aria-hidden="true" />{s.label}</li>)}</ul>
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ breakdowns */

function HBars({ items, format, dashId, query }) {
  const max = Math.max(0, ...items.map((i) => Number(i.value) || 0));
  return (
    <ul className="dsh-hbars">
      {items.map((it) => {
        const to = it.drill ? drillHref(dashId, it.drill, query) : null;
        const w = max ? Math.max(1.5, ((Number(it.value) || 0) / max) * 100) : 0;
        const inner = (
          <>
            <span className="dsh-hbar__label" title={it.label}>{it.label}</span>
            <span className="dsh-hbar__track" aria-hidden="true"><span style={{ width: `${w}%`, background: it.key === "OTHERS" || it.key === "NONE" ? "var(--viz-other)" : "var(--viz-1)" }} /></span>
            <span className="dsh-hbar__val">{fmt(it.value, format)}</span>
          </>
        );
        const tip = `${it.label}: ${fmt(it.value, format)}${it.count != null && format !== "count" ? ` (${it.count} record${it.count === 1 ? "" : "s"})` : ""}`;
        return <li key={it.key}>{to ? <Link to={to} className="dsh-hbar" title={tip}>{inner}</Link> : <span className="dsh-hbar" title={tip}>{inner}</span>}</li>;
      })}
    </ul>
  );
}

export function BreakdownCard({ b, dashId, query }) {
  const navigate = useNavigate();
  const [table, setTable] = useState(false);
  /* A donut has six colours: the smallest categories beyond five fold into "Others" (bars keep every row). */
  const items = useMemo(() => colourByKey(b.kind === "donut" ? foldTo(b.items || [], 6) : (b.items || [])), [b.items, b.kind]);
  const total = items.reduce((t, i) => t + (Number(i.value) || 0), 0);
  const all = b.drill ? drillHref(dashId, b.drill, query) : null;
  return (
    <Card title={b.title} hint={b.hint} actions={<>{items.length > 0 && <TableToggle on={table} onClick={() => setTable((t) => !t)} />}{all && <Link className="dsh-viewall" to={all}>View all</Link>}</>} className="dsh-breakdown">
      {!items.length || !total ? <p className="dsh-empty">Nothing recorded for this yet.</p> : table ? (
        <DataTable caption={b.title} columns={[{ key: "label", label: "" }, { key: "value", label: "Value", num: true, format: (v, r) => (r.drill ? <Link to={drillHref(dashId, r.drill, query)}>{fmt(v, b.format)}</Link> : fmt(v, b.format)) }, { key: "share", label: "Share", num: true, format: (v, r) => `${total ? Math.round(((Number(r.value) || 0) / total) * 100) : 0}%` }]} rows={items} />
      ) : b.kind === "donut" ? (
        <div className="mgd-donutrow">
          <Donut segments={items.map((i) => ({ ...i, onClick: i.drill ? () => navigate(drillHref(dashId, i.drill, query)) : undefined }))} center={fmt(total, b.format)} centerSub="total" label={b.title} format={(v) => fmt(v, b.format)} />
          <Legend items={items.map((i) => ({ ...i, onClick: i.drill ? () => navigate(drillHref(dashId, i.drill, query)) : undefined }))} format={(v) => fmt(v, b.format)} total={total} />
        </div>
      ) : (
        <HBars items={items} format={b.format} dashId={dashId} query={query} />
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ lists */

export function Cell({ value, format }) {
  if (format === "status") return value ? <StatusPill value={String(value)} /> : <span className="muted">—</span>;
  if (format === "progress") return value == null ? "—" : <span className="dsh-progress"><span className="dsh-progress__track" aria-hidden="true"><span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></span><b>{value}%</b></span>;
  if (format === "days") return value == null ? "—" : <span className={value > 0 ? "dsh-late" : undefined}>{fmt(value, "days")}</span>;
  return fmt(value, format, { compact: false });
}

const LIST_ICON = { alerts: TriangleAlert, table: Inbox };
export function ListCard({ l, dashId, query }) {
  const navigate = useNavigate();
  const all = l.drill ? drillHref(dashId, l.drill, query) : null;
  const Icon = LIST_ICON[l.kind] || Inbox;
  const total = l.total ?? l.rows.length;
  return (
    <Card title={l.title} hint={l.hint} icon={Icon} tone={l.kind === "alerts" && l.rows.length ? "alert" : null}
      actions={all && total > 0 ? <Link className="dsh-viewall" to={all}>View all{total ? ` (${total})` : ""}</Link> : null} className="dsh-list">
      {!l.rows.length ? <p className="dsh-empty"><CheckCircle2 size={14} aria-hidden="true" /> {l.empty}</p> : (
        <div className="table-wrap dsh-tablewrap">
          <table className="grid-table dsh-table">
            <thead><tr>{l.columns.map((c) => <th key={c.key} className={["money", "count", "qty", "pct", "days", "minutes", "hours"].includes(c.format) ? "num" : undefined}>{c.label}</th>)}</tr></thead>
            <tbody>
              {l.rows.map((r, i) => (
                <tr key={i} className={r._link ? "is-link" : undefined} onClick={() => r._link && navigate(r._link)} onKeyDown={(e) => { if (r._link && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); navigate(r._link); } }} tabIndex={r._link ? 0 : undefined}>
                  {l.columns.map((c) => <td key={c.key} className={["money", "count", "qty", "pct", "days", "minutes", "hours"].includes(c.format) ? "num" : undefined}><Cell value={r[c.key]} format={c.format} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ departments (command center) */

export function Departments({ items = [] }) {
  if (!items.length) return null;
  return (
    <Card title="Departments at a glance" hint="Each department's two most telling figures now. Open a department for its full dashboard." icon={ListChecks}>
      <div className="dsh-depts">
        {items.map((d) => (
          <Link key={d.id} to={d.link} className="dsh-dept">
            <span className="dsh-dept__title">{d.title}<ChevronRight size={14} aria-hidden="true" /></span>
            {d.figures.map((f) => (
              <span key={f.label} className={`dsh-dept__fig${f.tone ? ` dsh-tone--${f.tone}` : ""}`}><span>{f.label}</span><b>{fmt(f.value, f.format)}</b></span>
            ))}
          </Link>
        ))}
      </div>
    </Card>
  );
}

export function Notes({ notes = [], errors = [] }) {
  if (!notes.length && !errors.length) return null;
  return (
    <div className="dsh-notes">
      {errors.length > 0 && <p className="dsh-note dsh-note--warn" role="status"><CircleAlert size={15} aria-hidden="true" /> {errors.length === 1 ? "One section" : `${errors.length} sections`} could not be computed just now ({errors.map((e) => words(e.section)).join(", ")}). The rest is current; try Refresh in a moment.</p>}
      {notes.map((n) => <p key={n} className="dsh-note"><Lightbulb size={15} aria-hidden="true" /> {n}</p>)}
    </div>
  );
}
