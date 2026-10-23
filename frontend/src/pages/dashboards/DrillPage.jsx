import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Download, Search, ChevronLeft, ChevronRight, ArrowUpDown, ArrowUp, ArrowDown, CircleAlert, ShieldOff, Inbox } from "lucide-react";
import { useResource, useDebounced } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { Skeleton } from "../../components/primitives.jsx";
import { Cell, day, apiMissing, API_MISSING_TEXT } from "./parts.jsx";
import "../../styles/admin-dashboard.css";
import "../../styles/dashboards.css";

/**
 * The records behind a dashboard figure (/dashboards/:id/drill/:key?view=…).
 * Server-side paging, search, sort and CSV export (GET /api/dashboards/:id/drill/:key); a row
 * opens the record itself. The figure's own parameters and the dashboard's filters stay in the
 * address, so the list is the same one the figure counted.
 */

const NUMERIC = ["money", "count", "qty", "pct", "days", "minutes", "hours"];
const PAGE_SIZES = [25, 50, 100];

export default function DrillPage() {
  const { id, key } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [text, setText] = useState(params.get("search") || "");
  const search = useDebounced(text.trim(), 350);
  const [busy, setBusy] = useState(false);

  /* Everything in the address except the list's own controls is the figure's definition. */
  const base = useMemo(() => {
    const o = {};
    for (const [k, v] of params.entries()) if (!["page", "limit", "sort", "dir", "search"].includes(k)) o[k] = v;
    return o;
  }, [params]);
  const page = Math.max(1, Number(params.get("page")) || 1);
  const limit = PAGE_SIZES.includes(Number(params.get("limit"))) ? Number(params.get("limit")) : 25;
  const sort = params.get("sort") || "";
  const dir = params.get("dir") === "asc" ? "asc" : "desc";

  const set = (patch) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === "") next.delete(k); else next.set(k, String(v)); }
    setParams(next, { replace: true });
  };
  useEffect(() => { if ((params.get("search") || "") !== search) set({ search, page: "" }); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [search]);

  const query = { ...base, page, limit, ...(sort ? { sort, dir } : {}), ...(search ? { search } : {}) };
  const { data: d, loading, error, refreshing } = useResource(`/dashboards/${id}/drill/${key}`, query, { quiet: true });

  const download = async () => {
    setBusy(true);
    try {
      const res = await api.get(`/dashboards/${id}/drill/${key}`, { params: { ...base, ...(sort ? { sort, dir } : {}), ...(search ? { search } : {}), format: "csv" }, responseType: "blob" });
      const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || `${id}-${key}.csv`;
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(res.data), download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 20000);
    } finally { setBusy(false); }
  };

  const back = useMemo(() => {
    const qs = new URLSearchParams();
    for (const k of ["preset", "from", "to", "customer", "supplier", "item", "material", "department", "warehouse", "machine", "status"]) if (base[k] && !(k === "status" && base.view)) qs.set(k, base[k]);
    return `/dashboards/${id}${qs.toString() ? `?${qs}` : ""}`;
  }, [base, id]);

  if (error && !d) {
    const refused = error.status === 403;
    return (
      <div className="mgd dsh">
        <div className={refused ? "dsh-refused" : "mgd-error"} role="alert">
          {refused ? <ShieldOff size={18} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
          <span>{refused ? "These records belong to another desk — they are not part of your role." : apiMissing(error) ? API_MISSING_TEXT : `The list could not be loaded: ${error.message}`}</span>
          <Link className="btn btn--sm" to={back}>Back to the dashboard</Link>
        </div>
      </div>
    );
  }

  const pages = d ? Math.max(1, Math.ceil(d.total / d.limit)) : 1;
  const from = d && d.total ? (d.page - 1) * d.limit + 1 : 0;
  const to = d ? Math.min(d.total, d.page * d.limit) : 0;
  const sortBy = (c) => { if (!c.sortable) return; set({ sort: c.key, dir: sort === c.key && dir === "desc" ? "asc" : "desc", page: "" }); };

  return (
    <div className="mgd dsh dsh-drill">
      <header className="dsh-head">
        <div>
          <p className="dsh-eyebrow"><Link to={back}><ArrowLeft size={13} aria-hidden="true" /> {d?.dashboard?.title || "Dashboard"}</Link></p>
          <h1>{d?.title || <Skeleton height={28} width={320} />}</h1>
          <p className="dsh-sub">{d ? <>{d.period?.label}{d.period?.from ? ` (${day(d.period.from)} – ${day(d.period.to)})` : ""}{d.hint ? ` · ${d.hint}` : ""}</> : " "}</p>
        </div>
        <div className="dsh-head__right">
          <button type="button" className="btn btn--sm" onClick={download} disabled={busy || !d?.total}><Download size={14} aria-hidden="true" /> {busy ? "Preparing…" : "Export CSV"}</button>
        </div>
      </header>

      <div className="dsh-drillbar">
        <label className="dsh-search">
          <Search size={15} aria-hidden="true" />
          <span className="sr-only">Search these records</span>
          <input type="search" className="input" placeholder="Search number, party, reference…" value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <span className="dsh-count" role="status">{d ? (d.total ? `${from.toLocaleString("en-IN")}–${to.toLocaleString("en-IN")} of ${d.total.toLocaleString("en-IN")}` : "No records") : ""}{refreshing ? " · updating…" : ""}</span>
        <label className="dsh-pagesize"><span>Rows</span>
          <select className="input" value={limit} onChange={(e) => set({ limit: e.target.value, page: "" })}>{PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}</select>
        </label>
      </div>

      <section className="dsh-card">
        {loading && !d ? <Skeleton height={320} /> : !d?.rows?.length ? (
          <p className="dsh-empty dsh-empty--big"><Inbox size={18} aria-hidden="true" /> {search ? `Nothing matches "${search}".` : "There are no records for this figure in the period."}</p>
        ) : (
          <div className="table-wrap dsh-tablewrap">
            <table className="grid-table dsh-table dsh-table--full">
              <thead>
                <tr>
                  {d.columns.map((c) => {
                    const on = sort === c.key;
                    const Icon = on ? (dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
                    return (
                      <th key={c.key} className={NUMERIC.includes(c.format) ? "num" : undefined} aria-sort={on ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                        {c.sortable ? <button type="button" className="dsh-sort" onClick={() => sortBy(c)}>{c.label}<Icon size={12} aria-hidden="true" /></button> : c.label}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r, i) => (
                  <tr key={i} className={r._link ? "is-link" : undefined} tabIndex={r._link ? 0 : undefined} onClick={() => r._link && navigate(r._link)} onKeyDown={(e) => { if (r._link && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); navigate(r._link); } }}>
                    {d.columns.map((c) => <td key={c.key} className={NUMERIC.includes(c.format) ? "num" : undefined}><Cell value={r[c.key]} format={c.format} /></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d && pages > 1 && (
          <nav className="dsh-pager" aria-label="Pages">
            <button type="button" className="btn btn--sm" disabled={d.page <= 1} onClick={() => set({ page: d.page - 1 })}><ChevronLeft size={14} aria-hidden="true" /> Previous</button>
            <span>Page {d.page} of {pages}</span>
            <button type="button" className="btn btn--sm" disabled={d.page >= pages} onClick={() => set({ page: d.page + 1 })}>Next <ChevronRight size={14} aria-hidden="true" /></button>
          </nav>
        )}
      </section>
    </div>
  );
}
