import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { RefreshCw, Download, Printer, CircleAlert, ShieldOff, CalendarDays, FilterX, LayoutGrid } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { Skeleton } from "../../components/primitives.jsx";
import PlantSwitcher from "../../components/PlantSwitcher.jsx";
import { KpiCard, Attention, FlowStrip, TrendCard, PlanActualCard, BreakdownCard, ListCard, Departments, Notes, drillHref, apiMissing, API_MISSING_TEXT } from "./parts.jsx";
import "../../styles/admin-dashboard.css";
import "../../styles/dashboards.css";

/**
 * One department dashboard (/dashboards/:id), drawn from GET /api/dashboards/:id.
 *
 * The same layout for every module: header and filters, what needs attention, the KPI row, the
 * department's workflow, the monthly trend beside plan vs actual, the status and category
 * breakdowns, then the lists (pending approvals, delayed, recent, critical). Every figure opens the
 * records behind it. Filters live in the address, so a view can be bookmarked or shared and its
 * drill-downs carry the same filters.
 */

const QUERY_KEYS = ["preset", "from", "to", "customer", "supplier", "item", "material", "department", "warehouse", "machine", "status"];

function csvCell(v) {
  if (v == null) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The figures on screen as a CSV (no new data leaves: it is what this person is looking at). */
function exportSummary(d) {
  const rows = [[d.title, d.period?.label || ""], [`As of ${new Date(d.asOf).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`], []];
  rows.push(["Key figures"], ["Figure", "Value", "Detail"]);
  for (const k of d.kpis) rows.push([k.label, k.value ?? "", k.sub || ""]);
  if (d.flow) { rows.push([], [d.flow.title], ["Step", "Count", "Value"]); for (const s of d.flow.steps) rows.push([s.label, s.count ?? "", s.value ?? ""]); }
  if (d.planActual) { rows.push([], [d.planActual.title], ["", d.planActual.planLabel || "Plan", d.planActual.actualLabel || "Actual"]); for (const r of d.planActual.rows) rows.push([r.label, r.plan, r.actual]); }
  if (d.trend) { rows.push([], [d.trend.title], ["Month", ...d.trend.series.map((s) => s.label)]); for (const p of d.trend.points) rows.push([p.label, ...d.trend.series.map((s) => p[s.key])]); }
  for (const b of d.breakdowns) { rows.push([], [b.title], ["", "Value"]); for (const i of b.items) rows.push([i.label, i.value]); }
  if (d.attention?.length) { rows.push([], ["Needs your attention"]); for (const a of d.attention) rows.push([a.count ?? "", a.text]); }
  const blob = new Blob([`﻿${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${d.id}-dashboard-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 20000);
}

function FilterBar({ d, query, setParam, clear }) {
  const [from, setFrom] = useState(query.from || "");
  const [to, setTo] = useState(query.to || "");
  const presets = d.period?.presets || [];
  const preset = query.preset || d.period?.preset || "12m";
  const active = Object.keys(query).some((k) => k !== "preset" && k !== "from" && k !== "to") || (query.preset && query.preset !== "12m");
  return (
    <div className="dsh-filters" role="group" aria-label="Filters">
      <label className="dsh-filter">
        <span><CalendarDays size={13} aria-hidden="true" /> Period</span>
        <select className="input" value={preset} onChange={(e) => setParam({ preset: e.target.value, ...(e.target.value !== "custom" ? { from: "", to: "" } : {}) })}>
          {presets.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
      </label>
      {preset === "custom" && (
        <form className="dsh-filter dsh-filter--range" onSubmit={(e) => { e.preventDefault(); if (from && to) setParam({ preset: "custom", from, to }); }}>
          <span>From – to</span>
          <span className="dsh-range">
            <input type="date" className="input" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
            <input type="date" className="input" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
            <button type="submit" className="btn btn--sm" disabled={!from || !to}>Apply</button>
          </span>
        </form>
      )}
      <div className="dsh-filter"><span>Plant</span><PlantSwitcher variant="side" /></div>
      {(d.filters?.available || []).map((f) => (
        <label key={f.key} className="dsh-filter">
          <span>{f.label}</span>
          <select className="input" value={query[f.key] || ""} onChange={(e) => setParam({ [f.key]: e.target.value })}>
            <option value="">All</option>
            {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
      ))}
      {active && <button type="button" className="btn btn--sm btn--ghost dsh-clear" onClick={clear}><FilterX size={14} aria-hidden="true" /> Clear filters</button>}
    </div>
  );
}

function Siblings({ id, group, cat }) {
  const mine = (cat || []).filter((c) => c.group === group);
  if (mine.length < 2) return null;
  return (
    <nav className="dsh-tabs" aria-label={`${group} dashboards`}>
      {mine.map((c) => <Link key={c.id} to={`/dashboards/${c.id}`} className={`dsh-tab${c.id === id ? " is-active" : ""}`} aria-current={c.id === id ? "page" : undefined}>{c.title}</Link>)}
    </nav>
  );
}

export default function ModuleDashboard() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const query = useMemo(() => Object.fromEntries(QUERY_KEYS.filter((k) => params.get(k)).map((k) => [k, params.get(k)])), [params]);
  const { data: d, loading, error, reload, refreshing } = useResource(`/dashboards/${id}`, query, { quiet: true });
  const { data: cat } = useResource("/dashboards", null, { quiet: true });
  const meta = (cat || []).find((c) => c.id === id);

  const setParam = (patch) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === "") next.delete(k); else next.set(k, v); }
    setParams(next, { replace: true });
  };
  const clear = () => setParams(new URLSearchParams(), { replace: true });

  if (loading && !d) {
    return (
      <div className="mgd dsh">
        <Skeleton height={40} width={360} />
        <div className="dsh-kpis">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} height={104} />)}</div>
        <Skeleton height={120} />
        <div className="dsh-row2"><Skeleton height={280} /><Skeleton height={280} /></div>
      </div>
    );
  }
  if (error && !d) {
    const refused = error.status === 403;
    return (
      <div className="mgd dsh">
        <div className={refused ? "dsh-refused" : "mgd-error"} role="alert">
          {refused ? <ShieldOff size={18} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
          <span>{refused ? "This dashboard belongs to another desk — it is not part of your role." : apiMissing(error) ? API_MISSING_TEXT : error.status === 404 ? "There is no such dashboard." : `The dashboard could not be loaded: ${error.message}`}</span>
          {!refused && (error.status !== 404 || apiMissing(error)) && <button className="btn btn--sm" onClick={reload}>Retry</button>}
          <Link className="btn btn--sm" to="/dashboards">All dashboards</Link>
        </div>
      </div>
    );
  }
  if (!d || typeof d !== "object" || !Array.isArray(d.kpis)) {
    return <div className="mgd dsh"><div className="mgd-error" role="alert"><CircleAlert size={16} aria-hidden="true" /> The server answered without the dashboard figures — the API may not be updated to this release yet. <button className="btn btn--sm" onClick={reload}>Retry</button></div></div>;
  }

  const q = { ...query };
  const kpiHref = (k) => (k.drill ? drillHref(id, k.drill, q) : k.link || null);
  const tables = d.lists || [];
  return (
    <div className="mgd dsh">
      <header className="dsh-head">
        <div>
          <p className="dsh-eyebrow"><Link to="/dashboards"><LayoutGrid size={13} aria-hidden="true" /> Dashboards</Link>{meta?.group ? ` · ${meta.group}` : ""}</p>
          <h1>{d.title}</h1>
          <p className="dsh-sub">{d.subtitle}</p>
        </div>
        <div className="dsh-head__right">
          <span className="dsh-asof" title="Figures are held for one minute; Refresh reads them again.">{d.period?.label} · updated {new Date(d.asOf).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}</span>
          <button type="button" className="dsh-iconbtn" onClick={() => reload({ fresh: true })} title="Refresh"><RefreshCw size={15} className={refreshing ? "mgd-spin" : undefined} aria-hidden="true" /><span className="sr-only">Refresh</span></button>
          <button type="button" className="dsh-iconbtn" onClick={() => exportSummary(d)} title="Export these figures (CSV)"><Download size={15} aria-hidden="true" /><span className="sr-only">Export these figures</span></button>
          <button type="button" className="dsh-iconbtn" onClick={() => window.print()} title="Print"><Printer size={15} aria-hidden="true" /><span className="sr-only">Print</span></button>
        </div>
      </header>
      {meta?.group && <Siblings id={id} group={meta.group} cat={cat} />}
      <FilterBar key={id} d={d} query={query} setParam={setParam} clear={clear} />

      <div className="dsh-top">
        <div className="dsh-kpis">{d.kpis.map((k, i) => <KpiCard key={k.key} k={k} i={i} href={kpiHref(k)} />)}</div>
        <Attention items={d.attention} dashId={id} query={q} />
      </div>

      <FlowStrip flow={d.flow} dashId={id} query={q} />
      <Departments items={d.departments} />

      {(d.trend || d.planActual) && (
        <div className={d.trend && d.planActual ? "dsh-row2" : "dsh-row1"}>
          <TrendCard trend={d.trend} dashId={id} query={q} />
          <PlanActualCard pa={d.planActual} dashId={id} query={q} />
        </div>
      )}

      {d.breakdowns?.length > 0 && <div className="dsh-grid">{d.breakdowns.map((b) => <BreakdownCard key={b.key} b={b} dashId={id} query={q} />)}</div>}

      {tables.length > 0 && <div className="dsh-lists">{tables.map((l, i) => <ListCard key={`${l.key}-${i}`} l={l} dashId={id} query={q} />)}</div>}

      <Notes notes={d.notes} errors={d.sectionErrors} />
      <p className="dsh-foot">Every figure is read from the ERP's own records for the plants you can see. Click any figure, step, bar or row for the records behind it. Values are excluding GST unless a figure says otherwise.</p>
    </div>
  );
}
