import { useMemo, useRef } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert, Workflow } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import { PhaseBar, StageStatus, DEPARTMENTS } from "./common.jsx";

/**
 * Order-to-cash board — every open sales order and the step it is at (O2C-xxx), so each desk
 * sees what is waiting on it. Filters live in the URL: /o2c?department=Design is Design's
 * queue, /o2c?stage=O2C-304 is management's costing approvals.
 */
export default function O2cBoard() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const params = {
    search: sp.get("search") || undefined, stage: sp.get("stage") || undefined, department: sp.get("department") || undefined,
    attention: sp.get("attention") === "true" ? "true" : undefined, include: sp.get("include") || undefined, limit: 200,
  };
  const { data, meta, loading, error, reload } = useResource("/o2c/orders", params, { live: ["SalesOrder", "Shipment", "WorkOrder", "SalesInvoice"] });
  const { data: proc } = useResource("/o2c/process");
  const rows = data || [];
  const setParam = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  /* Each search re-derives every order on the server: wait for a pause in typing. */
  const typing = useRef(null);
  const searchLater = (v) => { clearTimeout(typing.current); typing.current = setTimeout(() => setParam("search", v), 350); };
  const stageName = useMemo(() => Object.fromEntries((proc?.stages || []).map((s) => [s.code, s.name])), [proc]);
  const counts = Object.entries(meta?.byStage || {}).sort(([a], [b]) => a.localeCompare(b));

  return (
    <>
      <PageHeader eyebrow="Order to cash" title={<><Workflow size={20} style={{ verticalAlign: -3 }} /> Order workflow</>}
        subtitle="Where every open order stands, from enquiry to payment — and which desk it is waiting on." />
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Order number or customer PO…" defaultValue={params.search || ""}
          onChange={(e) => searchLater(e.target.value.trim())} aria-label="Search orders" />
        <select className="select" value={params.department || ""} onChange={(e) => setParam("department", e.target.value)} aria-label="Waiting on department">
          <option value="">Every desk</option>
          {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select className="select" value={params.stage || ""} onChange={(e) => setParam("stage", e.target.value)} aria-label="At stage">
          <option value="">Any stage</option>
          {(proc?.stages || []).map((s) => <option key={s.code} value={s.code}>{s.code} · {s.name}</option>)}
        </select>
        <label className="o2c-chip" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={params.attention === "true"} onChange={(e) => setParam("attention", e.target.checked ? "true" : "")} /> Needs attention
        </label>
        <label className="o2c-chip" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={params.include === "closed"} onChange={(e) => setParam("include", e.target.checked ? "closed" : "")} /> Include closed
        </label>
      </div>
      {counts.length > 0 && (
        <div className="o2c-chips" aria-label="Orders by stage">
          {counts.map(([code, n]) => (
            <button key={code} type="button" className={`o2c-chip${params.stage === code ? " is-on" : ""}`} onClick={() => setParam("stage", params.stage === code ? "" : code)} title={stageName[code]}>
              <span className="o2c-code">{code}</span> {stageName[code] || ""}<b>{n}</b>
            </button>
          ))}
        </div>
      )}
      <Panel padded={false}>
        {error && !rows.length ? (
          <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The board could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        ) : loading && !rows.length ? <TableSkeleton rows={8} cols={5} /> : !rows.length ? (
          <EmptyState title="Nothing here" body={params.stage || params.department || params.attention ? "No open order matches these filters." : "Open sales orders appear here once they are punched."} />
        ) : (
          <div className="table-wrap">
            <table className="grid-table o2c-table">
              <thead><tr><th>Order</th><th>At stage</th><th>Waiting on</th><th>Progress</th><th className="num">Value</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.order._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/o2c/orders/${r.order._id}`)}
                    onKeyDown={(e) => { if (e.key === "Enter") navigate(`/o2c/orders/${r.order._id}`); }}>
                    <td data-label="Order">
                      <Link to={`/o2c/orders/${r.order._id}`} onClick={(e) => e.stopPropagation()}><b>{r.order.number}</b></Link>
                      <div className="o2c-small">{r.order.customer?.name || "—"}</div>
                      <div className="o2c-muted o2c-small">{r.order.customerPoNumber ? `PO ${r.order.customerPoNumber} · ` : ""}{fmtDate(r.order.date)}{!r.enforced ? " · tracked (confirmed before go-live)" : ""}</div>
                    </td>
                    <td data-label="At stage">
                      <span className="o2c-code">{r.current.code}</span> <b>{r.current.name}</b>
                      <div><StageStatus status={r.current.status} />{r.attention.length > 0 && <> <StatusPill value={`${r.attention.length} to look at`} tone="alert" /></>}</div>
                      {r.current.summary && <div className="o2c-muted o2c-small">{r.current.summary}</div>}
                    </td>
                    <td data-label="Waiting on">{r.current.department}</td>
                    <td data-label="Progress"><PhaseBar phases={r.phases} /></td>
                    <td data-label="Value" className="num">{fmtMoney(r.order.grandTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {meta?.count != null && <p className="o2c-muted o2c-small">{meta.count} order(s) shown.</p>}
    </>
  );
}
