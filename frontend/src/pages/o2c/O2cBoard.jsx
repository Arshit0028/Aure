import { useRef } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert, RadioTower } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtMoney } from "../../components/primitives.jsx";
import { JourneyDots, JOURNEY_STATUS } from "./journey.jsx";
import "../../styles/tower.css";

/**
 * SO control tower — every open sales order and where it is on its journey:
 * SO received → Design → Production → Quality → Dispatch → Invoice → Payment → Closed.
 * Read-only: each department works in its own module and the board updates from it.
 * Filters live in the address (/o2c?journey=DESIGN).
 */
const JOURNEY = [
  ["SO_RECEIVED", "SO received"], ["DESIGN", "Design"], ["PRODUCTION", "Production"], ["QUALITY", "Quality"],
  ["DISPATCH", "Dispatch"], ["INVOICE", "Invoice"], ["PAYMENT", "Payment"], ["CLOSED", "Closed"],
];

export default function O2cBoard() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const params = {
    search: sp.get("search") || undefined, journey: sp.get("journey") || undefined,
    attention: sp.get("attention") === "true" ? "true" : undefined, include: sp.get("include") || undefined, limit: 200,
  };
  const { data, meta, loading, error, reload } = useResource("/o2c/orders", params, { live: ["SalesOrder", "Shipment", "WorkOrder", "SalesInvoice"] });
  const rows = data || [];
  const setParam = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  /* Each search re-derives every order on the server: wait for a pause in typing. */
  const typing = useRef(null);
  const searchLater = (v) => { clearTimeout(typing.current); typing.current = setTimeout(() => setParam("search", v), 350); };
  const counts = meta?.byJourney || {};
  const stageOf = (r) => r.journey?.stages?.find((s) => s.key === r.journey.current);

  return (
    <>
      <PageHeader eyebrow="Order to cash" title={<><RadioTower size={20} style={{ verticalAlign: -3 }} /> SO control tower</>}
        subtitle="Where every sales order stands, from receipt to payment and closure. Each department works in its own module; this view tracks it." />
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Order number or customer PO…" defaultValue={params.search || ""}
          onChange={(e) => searchLater(e.target.value.trim())} aria-label="Search orders" />
        <label className="o2c-chip" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={params.attention === "true"} onChange={(e) => setParam("attention", e.target.checked ? "true" : "")} /> Needs attention
        </label>
        <label className="o2c-chip" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={params.include === "closed"} onChange={(e) => setParam("include", e.target.checked ? "closed" : "")} /> Include closed
        </label>
      </div>
      <div className="twr-tabs" role="tablist" aria-label="Orders by journey stage">
        <button type="button" role="tab" aria-selected={!params.journey} className={`twr-tab${!params.journey ? " is-on" : ""}`} onClick={() => setParam("journey", "")}>All</button>
        {JOURNEY.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={params.journey === k} className={`twr-tab${params.journey === k ? " is-on" : ""}`} onClick={() => setParam("journey", params.journey === k ? "" : k)}>
            {label}<b>{counts[k] ?? 0}</b>
          </button>
        ))}
      </div>
      <Panel padded={false}>
        {error && !rows.length ? (
          <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The board could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
        ) : loading && !rows.length ? <TableSkeleton rows={8} cols={5} /> : !rows.length ? (
          <EmptyState title="Nothing here" body={params.journey || params.attention ? "No order matches these filters." : "Sales orders appear here once they are punched."} />
        ) : (
          <div className="table-wrap">
            <table className="grid-table o2c-table">
              <thead><tr><th>Order</th><th>Stage</th><th>With</th><th>Journey</th><th className="num">Value</th></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const st = stageOf(r);
                  return (
                    <tr key={r.order._id} className="o2c-row" tabIndex={0} onClick={() => navigate(`/o2c/orders/${r.order._id}`)}
                      onKeyDown={(e) => { if (e.key === "Enter") navigate(`/o2c/orders/${r.order._id}`); }}>
                      <td data-label="Order">
                        <Link to={`/o2c/orders/${r.order._id}`} onClick={(e) => e.stopPropagation()}><b>{r.order.number}</b></Link>
                        <div className="o2c-small">{r.order.customer?.name || "—"}</div>
                        <div className="o2c-muted o2c-small">{r.order.customerPoNumber ? `PO ${r.order.customerPoNumber} · ` : ""}{fmtDate(r.order.date)}</div>
                      </td>
                      <td data-label="Stage">
                        <b>{st?.label || "—"}</b>
                        <div><StatusPill value={JOURNEY_STATUS[st?.status] || "—"} tone={st?.status === "ATTENTION" ? "alert" : st?.status === "DONE" ? "ok" : "info"} />{r.attention.length > 0 && <> <StatusPill value={`${r.attention.length} to look at`} tone="alert" /></>}</div>
                        <div className="o2c-muted o2c-small">{r.current.name}</div>
                      </td>
                      <td data-label="With">{st?.department || r.current.department}</td>
                      <td data-label="Journey"><JourneyDots journey={r.journey} /></td>
                      <td data-label="Value" className="num">{fmtMoney(r.order.grandTotal)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {meta?.count != null && <p className="o2c-muted o2c-small">{meta.count} order(s) shown.</p>}
    </>
  );
}
