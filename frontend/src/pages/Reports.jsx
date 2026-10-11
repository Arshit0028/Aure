import { useEffect, useMemo, useState } from "react";
import { BarChart3, Download, Play, Search, ShieldCheck, AlertTriangle, CheckCircle2, ArrowUpDown } from "lucide-react";
import { api } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import "../styles/reports.css";

/**
 * Reports.
 *
 * Audit-grade reports come from the report centre (/api/report-center): each
 * states its basis, runs on whole India-time days inclusive at both ends, can
 * be limited to a plant, totals on the server, checks itself (invoice number
 * gaps and duplicates, line-to-invoice reconciliation) and carries a checksum.
 * CSV is produced by the server — the same rows, totals and checksum as the
 * screen — and every export is audit-logged.
 *
 * Operational reports not yet moved to the report centre still read their
 * original endpoints; they show in a typed table and export from the browser.
 */

const LEGACY = [
  { key: "supplier-performance", label: "Supplier performance", group: "Purchase" },
  { key: "stock-summary", label: "Stock summary (now)", group: "Inventory" },
  { key: "material-variance", label: "Material variance", group: "Inventory" },
  { key: "work-order-status", label: "Work order status", group: "Production" },
  { key: "scrap-analysis", label: "Scrap analysis", group: "Production", dated: true },
  { key: "bom-usage", label: "BOM usage", group: "Production" },
  { key: "qc-rejection", label: "QC rejection", group: "Quality", dated: true },
  { key: "downtime-analysis", label: "Downtime analysis", group: "Maintenance", dated: true },
  { key: "machine-utilisation", label: "Machine utilisation", group: "Maintenance", dated: true },
  { key: "trial-balance", label: "Trial balance", group: "Accounts", url: "/accounts/trial-balance" },
  { key: "profit-and-loss", label: "Profit and loss", group: "Accounts", url: "/accounts/profit-and-loss", dated: true },
  { key: "balance-sheet", label: "Balance sheet", group: "Accounts", url: "/accounts/balance-sheet" },
  { key: "receivable-aging", label: "Receivable ageing", group: "Accounts", url: "/accounts/receivable-aging" },
  { key: "payable-aging", label: "Payable ageing", group: "Accounts", url: "/accounts/payable-aging" },
].map((r) => ({ ...r, legacy: true }));

const unwrap = (res) => res?.data?.data ?? res?.data;
const errText = (e) => e?.response?.data?.error?.message || e?.message || "The report could not be produced.";
const nf = (d) => new Intl.NumberFormat("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
const FMT = {
  money: (v) => nf(2).format(v),
  qty: (v) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(v),
  int: (v) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(v),
  pct: (v) => `${nf(2).format(v)}%`,
  date: (v) => new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }),
  text: (v) => String(v),
};
const fmt = (v, type) => (v == null || v === "" ? "—" : (FMT[type] || FMT.text)(v));
const isNumType = (t) => ["money", "qty", "int", "pct"].includes(t);
const label = (k) => k.replace(/([A-Z])/g, " $1").replace(/^./, (s) => s.toUpperCase());
const flatten = (v) => (v && typeof v === "object" ? (v.name || v.sku || v.code || v.number || "") : v);

/** Columns for an original-endpoint report, inferred from the first row. */
function inferColumns(rows) {
  const first = rows.find((r) => r && typeof r === "object") || {};
  return Object.keys(first).filter((k) => !["_id", "__v", "id"].includes(k)).map((k) => {
    const v = first[k];
    const type = typeof v === "number" ? (/pct|percent/i.test(k) ? "pct" : /qty|count|orders|invoices|events|minutes|receipts|entries|workOrders|components|scrap|ok|received|rejected|accepted/i.test(k) ? "qty" : "money")
      : typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? "date" : "text";
    return { key: k, label: label(k), type };
  });
}

/** Browser CSV for original-endpoint reports — same rules as the server's (BOM, Excel-safe, plain numbers). */
function browserCsv({ title, from, to, columns, rows }) {
  const cell = (v, type) => {
    if (v == null) return "";
    let s = type === "money" || type === "pct" ? Number(v).toFixed(2) : String(flatten(v));
    if (type === "date") s = new Date(v).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }).replace(/\//g, "-");
    if (type === "text" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    `Report,${cell(title, "text")}`,
    `Period,${from ? `${from} to ${to} (IST)` : "As of generation time"}`,
    `Generated,${cell(`${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`, "text")}`,
    `Rows,${rows.length}`, "",
    columns.map((c) => cell(c.label, "text")).join(","),
    ...rows.map((r) => columns.map((c) => cell(r[c.key], c.type)).join(",")),
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
function saveBlob(blob, name) {
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 20000);
}

export default function Reports() {
  const { data: cat } = useResource("/report-center/catalogue");
  const { data: plantsData } = useResource("/admin/plants", { limit: 50 });
  const plants = Array.isArray(plantsData) ? plantsData : [];
  const catalogue = useMemo(() => [...(cat?.reports || []), ...LEGACY], [cat]);
  const presets = cat?.presets || [];

  const [active, setActive] = useState(null);
  const [search, setSearch] = useState("");
  const [range, setRange] = useState(null);
  const [plant, setPlant] = useState("");
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);
  const [sort, setSort] = useState(null);

  useEffect(() => { if (!active && catalogue.length) setActive(catalogue[0]); }, [catalogue, active]);
  useEffect(() => {
    if (!range && presets.length) { const p = presets.find((x) => x.key === "THIS_FY") || presets[0]; setRange({ from: p.from, to: p.to, preset: p.key }); }
  }, [presets, range]);

  const params = () => ({ ...(active?.dated ? { from: range?.from, to: range?.to } : {}), ...(plant && !active?.legacy ? { plant } : {}) });

  const run = async () => {
    if (!active) return;
    setBusy(true); setError(null); setSort(null);
    try {
      if (!active.legacy) {
        setResult({ ...unwrap(await api.get(`/report-center/${active.key}`, { params: params() })), legacy: false });
      } else {
        const body = unwrap(await api.get(active.url || `/reports/${active.key}`, { params: params() }));
        const list = Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : Array.isArray(body?.lines) ? body.lines : Array.isArray(body?.open) ? body.open
          : body && typeof body === "object" ? Object.entries(body).filter(([, v]) => typeof v !== "object" || v == null).map(([k, v]) => ({ item: label(k), value: v })) : [];
        const rows = list.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, flatten(v)])));
        setResult({ legacy: true, report: { label: active.label, basis: "Operational report (original endpoint)." }, columns: inferColumns(rows), rows, totals: {}, warnings: [],
          meta: { rowCount: rows.length, from: active.dated ? range?.from : null, to: active.dated ? range?.to : null } });
      }
    } catch (e) { setResult(null); setError(errText(e)); } finally { setBusy(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (active && (range || !active.dated)) run(); }, [active, range?.from, range?.to, plant]);

  const exportCsv = async () => {
    if (!result) return;
    setExporting(true); setError(null);
    try {
      if (!result.legacy) {
        const res = await api.get(`/report-center/${active.key}/csv`, { params: params(), responseType: "blob" });
        const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || `${active.key}.csv`;
        saveBlob(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "text/csv" }), name);
      } else {
        saveBlob(new Blob([browserCsv({ title: active.label, from: result.meta.from, to: result.meta.to, columns: result.columns, rows: result.rows })], { type: "text/csv;charset=utf-8" }),
          `${active.key}${result.meta.from ? `_${result.meta.from}_${result.meta.to}` : ""}.csv`);
      }
    } catch (e) {
      let msg = errText(e);
      if (e?.response?.data instanceof Blob) { try { msg = JSON.parse(await e.response.data.text()).error?.message || msg; } catch { /* keep */ } }
      setError(msg);
    } finally { setExporting(false); }
  };

  const rows = useMemo(() => {
    const list = result?.rows || [];
    if (!sort) return list;
    const col = result.columns.find((c) => c.key === sort.key);
    const num = isNumType(col?.type);
    return [...list].sort((a, b) => {
      const x = a[sort.key]; const y = b[sort.key];
      const cmp = num ? (Number(x) || 0) - (Number(y) || 0) : String(x ?? "").localeCompare(String(y ?? ""), "en", { numeric: true });
      return sort.dir === "asc" ? cmp : -cmp;
    });
  }, [result, sort]);

  const groups = [...new Set(catalogue.map((r) => r.group))];
  const q = search.trim().toLowerCase();
  const hasTotals = result && Object.keys(result.totals || {}).length > 0;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Reports</h1>
          <p>Figures from posted documents only, computed when you run them. Audit reports state their basis, check themselves and carry a checksum; every CSV export is logged.</p>
        </div>
      </div>

      <div className="rp-layout">
        <aside className="card rp-catalogue">
          <div className="card__head"><BarChart3 size={15} /><h2>Catalogue</h2></div>
          <label className="rp-search"><Search size={13} aria-hidden="true" /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a report" aria-label="Find a report" /></label>
          <nav aria-label="Reports">
            {groups.map((g) => {
              const items = catalogue.filter((r) => r.group === g && (!q || r.label.toLowerCase().includes(q)));
              if (!items.length) return null;
              return (
                <div key={g} className="rp-group">
                  <div className="rp-group__label">{g}</div>
                  {items.map((r) => (
                    <button key={r.key} type="button" className={`rp-item${active?.key === r.key ? " is-on" : ""}`} aria-current={active?.key === r.key} onClick={() => { setActive(r); setResult(null); }}>
                      <span>{r.label}</span>{r.audit && <ShieldCheck size={13} className="rp-audit" aria-label="Audit report" />}
                    </button>
                  ))}
                </div>
              );
            })}
          </nav>
        </aside>

        <section className="card rp-main">
          <div className="rp-head">
            <div>
              <h2 className="rp-title">{active?.label || "—"}{active?.audit && <span className="rp-badge"><ShieldCheck size={12} /> Audit report</span>}</h2>
              {(result?.report?.basis || active?.basis) && <p className="rp-basis">{result?.report?.basis || active?.basis}</p>}
            </div>
            <div className="rp-actions">
              <button className="btn" onClick={run} disabled={busy || !active}><Play size={13} /> {busy ? "Running…" : "Run"}</button>
              <button className="btn btn--primary" onClick={exportCsv} disabled={exporting || !result || !result.rows?.length}><Download size={13} /> {exporting ? "Preparing…" : "Export CSV"}</button>
            </div>
          </div>

          <div className="rp-filters">
            {active?.dated && (
              <>
                <div className="rp-presets" role="group" aria-label="Period">
                  {presets.map((p) => (
                    <button key={p.key} type="button" className={`chip${range?.preset === p.key ? " is-on" : ""}`} onClick={() => setRange({ from: p.from, to: p.to, preset: p.key })}>{p.label}</button>
                  ))}
                </div>
                <label className="rp-field"><span>From</span><input className="input" type="date" value={range?.from || ""} max={range?.to} onChange={(e) => setRange({ ...range, from: e.target.value, preset: null })} /></label>
                <label className="rp-field"><span>To</span><input className="input" type="date" value={range?.to || ""} min={range?.from} onChange={(e) => setRange({ ...range, to: e.target.value, preset: null })} /></label>
              </>
            )}
            {!active?.legacy && plants.length > 1 && (
              <label className="rp-field"><span>Plant</span>
                <select className="input" value={plant} onChange={(e) => setPlant(e.target.value)}>
                  <option value="">All plants</option>
                  {plants.map((p) => <option key={p._id} value={p._id}>{p.code} — {p.name}</option>)}
                </select>
              </label>
            )}
          </div>

          {error && <div className="rp-warn rp-warn--bad" role="alert"><AlertTriangle size={14} /> {error}</div>}
          {result?.warnings?.map((w, i) => (
            <div key={i} className={`rp-warn${w.level === "ok" ? " rp-warn--ok" : ""}`}>{w.level === "ok" ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />} {w.message}</div>
          ))}

          {busy && !result && <div className="rp-empty">Running…</div>}
          {result && !rows.length && !busy && <div className="rp-empty">No documents in this period{plant ? " for this plant" : ""}.</div>}
          {result && rows.length > 0 && (
            <div className="rp-table-wrap">
              <table className="grid-table rp-table">
                <thead>
                  <tr>
                    {result.columns.map((c) => (
                      <th key={c.key} className={isNumType(c.type) ? "right" : ""} aria-sort={sort?.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                        <button type="button" className="rp-sort" onClick={() => setSort((s) => ({ key: c.key, dir: s?.key === c.key && s.dir === "desc" ? "asc" : "desc" }))}>
                          {c.label} <ArrowUpDown size={11} aria-hidden="true" />
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i} className={r.status === "CANCELLED" ? "rp-cancelled" : ""}>
                      {result.columns.map((c) => <td key={c.key} className={isNumType(c.type) ? "right cell-num" : ""}>{fmt(r[c.key], c.type)}</td>)}
                    </tr>
                  ))}
                </tbody>
                {hasTotals && (
                  <tfoot>
                    <tr>
                      {result.columns.map((c, i) => (
                        <td key={c.key} className={isNumType(c.type) ? "right cell-num" : ""}>{i === 0 ? "Total" : c.key in result.totals ? fmt(result.totals[c.key], c.type) : ""}</td>
                      ))}
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}

          {result && (
            <div className="rp-foot">
              {result.meta.from && <span>{fmt(`${result.meta.from}T00:00:00+05:30`, "date")} – {fmt(`${result.meta.to}T00:00:00+05:30`, "date")} (IST, both days included)</span>}
              {result.meta.plant && <span>{result.meta.plant}</span>}
              <span>{result.meta.rowCount} row{result.meta.rowCount === 1 ? "" : "s"}</span>
              {result.meta.generatedAt && <span>Generated {new Date(result.meta.generatedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}{result.meta.generatedBy ? ` by ${result.meta.generatedBy}` : ""}</span>}
              {result.meta.checksum && <span className="rp-mono" title="The same period, plant and data always give the same checksum">Checksum {result.meta.checksum}</span>}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
