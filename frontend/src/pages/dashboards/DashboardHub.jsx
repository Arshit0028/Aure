import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Gauge, TrendingUp, Users, FileText, ClipboardList, Building2, LifeBuoy, ShoppingCart, Truck, Boxes, Factory, CalendarRange,
  PencilRuler, FolderKanban, ShieldCheck, Landmark, Receipt, UserRound, Wrench, Building, BarChart3, LayoutGrid, Search, ChevronRight, CircleAlert,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { Skeleton } from "../../components/primitives.jsx";
import { apiMissing, API_MISSING_TEXT } from "./parts.jsx";
import "../../styles/admin-dashboard.css";
import "../../styles/dashboards.css";

/** Every dashboard this person may open (GET /api/dashboards), grouped along the plant flow. */

const ICONS = { Gauge, TrendingUp, Users, FileText, ClipboardList, Building2, LifeBuoy, ShoppingCart, Truck, Boxes, Factory, CalendarRange, PencilRuler, FolderKanban, ShieldCheck, Landmark, Receipt, UserRound, Wrench, Building, BarChart3 };
const ORDER = ["Management", "Sales & customers", "Supply chain", "Production & engineering", "Quality & dispatch", "Finance", "People & plant"];

export default function DashboardHub() {
  const { data, loading, error, reload } = useResource("/dashboards", null, { quiet: true });
  const [q, setQ] = useState("");
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = (data || []).filter((d) => !needle || `${d.title} ${d.subtitle} ${d.group}`.toLowerCase().includes(needle));
    const by = new Map();
    for (const d of rows) { if (!by.has(d.group)) by.set(d.group, []); by.get(d.group).push(d); }
    const rank = (g) => { const i = ORDER.indexOf(g); return i < 0 ? ORDER.length : i; };
    return [...by.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  }, [data, q]);

  return (
    <div className="mgd dsh">
      <header className="dsh-head">
        <div>
          <p className="dsh-eyebrow"><LayoutGrid size={13} aria-hidden="true" /> NEMR Industries</p>
          <h1>Dashboards</h1>
          <p className="dsh-sub">One dashboard per department, each built from the ERP's own transactions. Open one to see its KPIs, workflow, trends, approvals, delays and alerts.</p>
        </div>
        <label className="dsh-search dsh-search--hub">
          <Search size={15} aria-hidden="true" />
          <span className="sr-only">Find a dashboard</span>
          <input type="search" className="input" placeholder="Find a dashboard…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </header>
      {loading && !data ? <div className="dsh-hub">{Array.from({ length: 9 }).map((_, i) => <Skeleton key={i} height={96} />)}</div> : null}
      {error && !data ? <div className="mgd-error" role="alert"><CircleAlert size={16} aria-hidden="true" /> {apiMissing(error) ? API_MISSING_TEXT : `The dashboards could not be listed: ${error.message}`} <button className="btn btn--sm" onClick={reload}>Retry</button></div> : null}
      {data && !data.length && <p className="dsh-empty dsh-empty--big">No dashboard is part of your role yet. An administrator can add the read permission for your department on the Roles screen.</p>}
      {groups.map(([group, items]) => (
        <section key={group} className="dsh-hubgroup" aria-labelledby={`g-${group}`}>
          <h2 id={`g-${group}`}>{group}</h2>
          <div className="dsh-hub">
            {items.map((d) => {
              const Icon = ICONS[d.icon] || LayoutGrid;
              return (
                <Link key={d.id} to={`/dashboards/${d.id}`} className={`dsh-hubcard${d.id === "command" ? " is-featured" : ""}`}>
                  <span className="dsh-hubcard__ic" aria-hidden="true"><Icon size={20} /></span>
                  <span className="dsh-hubcard__body"><b>{d.title}</b><span>{d.subtitle}</span></span>
                  <ChevronRight size={16} aria-hidden="true" className="dsh-hubcard__go" />
                </Link>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
