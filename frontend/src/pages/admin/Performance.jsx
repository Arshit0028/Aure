import { useState } from "react";
import { Gauge, RotateCcw } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton } from "../../components/primitives.jsx";
import "../../styles/performance.css";

/**
 * Setup › Performance (round 117): what the server has been spending its time on since it started
 * — the routes that cost the most, the last slow requests, the cache, and the process itself.
 * Every API answer also carries a Server-Timing header (total, database, CPU), visible in the
 * browser's network panel.
 */
const SORTS = [
  ["total", "Most time in total"],
  ["avg", "Slowest on average"],
  ["p95", "Slowest p95 (estimated)"],
  ["totalQueries", "Most database commands in total"],
  ["totalKb", "Largest total response volume"],
  ["count", "Most called"],
  ["queries", "Most database queries"],
  ["kb", "Largest answers"],
];
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
const num = (v) => Number(v || 0).toLocaleString("en-IN");

export default function Performance() {
  const { can } = useAuth();
  const toast = useToast();
  const [sort, setSort] = useState("total");
  const { data, loading, error, refreshing, reload } = useResource("/admin/performance", { sort, limit: 40 });

  const reset = async () => {
    if (!window.confirm("Start the figures again from now? Nothing else changes.")) return;
    try { await api.post("/admin/performance/reset", {}); toast.success("Figures reset"); reload(); }
    catch (e) { toast.error(e?.message || "That did not work."); }
  };

  const p = data?.process;
  const c = data?.cache;
  return (
    <>
      <PageHeader
        eyebrow="Setup"
        title="Performance"
        subtitle="Where this server's time goes: the costliest routes, the last slow requests, the cache and the process."
        actions={
          <div className="pf-actions">
            <button className="btn" disabled={loading || refreshing} onClick={reload}><Gauge size={14} /> {refreshing ? "Refreshing…" : "Refresh"}</button>
            {can("admin.update") && <button className="btn btn--ghost" onClick={reset}><RotateCcw size={14} /> Reset figures</button>}
          </div>
        }
      />

      {error && <p role="alert" className="pf-muted">Performance figures could not be refreshed. Retry before comparing results.</p>}
      {loading && !data ? <Skeleton height={220} /> : !data ? null : (
        <>
          <div className="pf-kpis">
            <Kpi label="Up for" value={dur(p.uptimeS)} note={`figures since ${when(data.since)}`} />
            <Kpi label="Memory" value={`${num(p.rssMb)} MB`} note={`${num(p.heapMb)} MB in use by the app`} />
            <Kpi
              label="Event-loop delay (p99)"
              value={`${p.eventLoopDelayMs.p99} ms`}
              note="how late the server answers because it was busy computing"
              tone={p.eventLoopDelayMs.p99 > 200 ? "bad" : p.eventLoopDelayMs.p99 > 50 ? "warn" : "ok"}
            />
            {c && (
              <Kpi
                label="Cache"
                value={c.hitRate == null ? "—" : `${Math.round(c.hitRate * 100)}% hits`}
                note={`${num(c.l1Entries)} values · ${c.l1Mb} of ${c.l1MaxMb} MB · Redis ${c.redis === "ready" ? "on" : c.redis === "off" ? "not set up" : c.redis} · change stream ${c.changeStream ? "on" : "off"}`}
              />
            )}
          </div>

          <Panel
            title="Routes"
            actions={
              <select className="input" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Order routes by">
                {SORTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            }
          >
            {data.routes.length === 0 ? <p className="pf-muted">No requests yet.</p> : (
              <div className="pf-scroll">
                <table className="pf-table">
                  <thead>
                    <tr><th>Route</th><th className="r">Calls</th><th className="r">Avg ms</th><th className="r">p95 ≤ ms</th><th className="r">Max ms</th><th className="r">Queries/call</th><th className="r">Total queries</th><th className="r">DB ms</th><th className="r">CPU ms</th><th className="r">KB/call</th><th className="r">Total KB</th><th className="r">Slow</th><th className="r">Errors</th></tr>
                  </thead>
                  <tbody>
                    {data.routes.map((r) => (
                      <tr key={r.route}>
                        <td className="mono pf-route">{r.route}</td>
                        <td className="r">{num(r.count)}</td>
                        <td className={`r${r.avgMs > data.slowMs ? " pf-bad" : r.avgMs > data.slowMs / 2 ? " pf-warn" : ""}`}>{num(r.avgMs)}</td>
                        <td className="r">{r.p95Ms == null ? "—" : num(r.p95Ms)}</td>
                        <td className="r">{num(r.maxMs)}</td>
                        <td className={`r${r.avgQueries > 50 ? " pf-warn" : ""}`}>{r.avgQueries}</td>
                        <td className="r">{r.totalQueries == null ? "—" : num(r.totalQueries)}</td>
                        <td className="r">{num(r.avgDbMs)}</td>
                        <td className="r">{num(r.avgCpuMs)}</td>
                        <td className={`r${r.avgKb > 500 ? " pf-warn" : ""}`}>{num(r.avgKb)}</td>
                        <td className="r">{r.totalKb == null ? "—" : num(r.totalKb)}</td>
                        <td className="r">{r.slow || ""}</td>
                        <td className={`r${r.errors ? " pf-bad" : ""}`}>{r.errors || ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="pf-muted">p95 is a bucketed upper-bound estimate, not an exact percentile. Response KB is application-observed volume, not hosting invoice bandwidth. Average per call. Queries and DB ms are MongoDB commands sent while answering; CPU is the server's while the request was open (other requests at the same moment share it).</p>
          </Panel>

          <Panel title={`Slow requests (over ${num(data.slowMs)} ms)`}>
            {data.slow.length === 0 ? <p className="pf-muted">None since the figures started.</p> : (
              <div className="pf-scroll">
                <table className="pf-table">
                  <thead><tr><th>When</th><th>Request</th><th className="r">Status</th><th className="r">ms</th><th className="r">Queries</th><th className="r">DB ms</th><th className="r">CPU ms</th><th className="r">KB</th><th>Who</th></tr></thead>
                  <tbody>
                    {data.slow.map((s, i) => (
                      <tr key={`${s.at}-${i}`}>
                        <td className="pf-nowrap">{when(s.at)}</td>
                        <td className="mono pf-route">{s.method} {s.path}</td>
                        <td className={`r${s.status >= 500 ? " pf-bad" : ""}`}>{s.status}</td>
                        <td className="r pf-bad">{num(s.ms)}</td>
                        <td className="r">{s.db}</td>
                        <td className="r">{num(s.dbMs)}</td>
                        <td className="r">{num(s.cpuMs)}</td>
                        <td className="r">{num(s.kb)}</td>
                        <td>{s.user || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}
    </>
  );
}

function Kpi({ label, value, note, tone }) {
  return (
    <div className={`pf-kpi${tone ? ` pf-kpi--${tone}` : ""}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{note}</small>
    </div>
  );
}

function dur(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
