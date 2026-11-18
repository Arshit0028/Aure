import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Factory, LayoutGrid, Inbox, CircleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import PlantFlow from "./PlantFlow.jsx";
import ShopfloorWorkOrders from "./ShopfloorWorkOrders.jsx";
import Handovers from "./Handovers.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";

/**
 * Production's work orders, in one screen.
 *
 * There used to be three: the board, the shop-floor queue and the handovers inbox. Each showed a
 * different slice of the same work orders, and the slice a work order fell into depended on how far
 * along it was — so "where is WO/2026/00021?" meant checking three screens, and the ones still with
 * Design appeared on none of them, only as a number in a footnote.
 *
 * One screen, three views of the same thing:
 *
 *   Work orders   the floor queue — what can be built now, by shop floor
 *   Board         the same work orders as a pipeline, to see what is stuck
 *   Incoming      what has not reached the floor yet: orders Design has handed over and are
 *                 waiting to be received and planned, and above them the work orders still with
 *                 Design — visible and chaseable instead of only counted
 *
 * Only the open view fetches; switching views is a URL change (?view=), so a link or a refresh
 * lands on the same place.
 */

const TABS = [
  { key: "list", label: "Work orders", icon: Factory },
  { key: "board", label: "Board", icon: LayoutGrid },
  { key: "incoming", label: "Incoming", icon: Inbox },
];

/**
 * The work orders a sales order has raised that Design has not handed over yet (O2C-309). They
 * cannot be built, so they are not in the floor queue — but they exist, they are someone's, and
 * leaving them off every screen is what made work orders look like they had gone missing.
 */
function StillWithDesign() {
  const navigate = useNavigate();
  const { data, meta, loading, error, reload } = useResource(
    "/production/floor/work-orders",
    { view: "waiting", status: "open", limit: 100 },
    { live: ["WorkOrder", "SalesOrder"] },
  );
  const rows = data || [];
  if (!loading && !error && !rows.length) return null;
  return (
    <Panel
      title="Still with Design"
      subtitle="Raised, but not yet handed over to Production. They join the floor queue once Design freezes and hands the order over."
      padded={false}
    >
      {error ? (
        <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "These could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>
      ) : loading && !data ? (
        <TableSkeleton rows={3} cols={5} />
      ) : (
        <div className="table-wrap">
          <table className="grid-table o2c-table">
            <thead><tr><th>Work order</th><th>Product</th><th>Floor</th><th className="num">Qty</th><th>Needed by</th></tr></thead>
            <tbody>{rows.map((w) => (
              <tr key={w._id} className="o2c-row" tabIndex={0}
                onClick={() => navigate(`/production/work-orders/${w._id}`)}
                onKeyDown={(e) => { if (e.key === "Enter") navigate(`/production/work-orders/${w._id}`); }}>
                <td data-label="Work order">
                  <Link to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}><b>{w.number}</b></Link>
                  <div className="o2c-muted o2c-small">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div>
                </td>
                <td data-label="Product">{w.item?.name || "—"}<div className="o2c-muted o2c-small">{w.item?.sku}</div></td>
                <td data-label="Floor">{w.shopfloorLabel}</td>
                <td data-label="Qty" className="num">{fmtNum(w.quantity, 0)}</td>
                <td data-label="Needed by" className="o2c-small">{w.requiredBy ? fmtDate(w.requiredBy) : "—"}<div className="o2c-muted">{words(w.productionStage)}</div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {meta?.total > rows.length && <p className="o2c-muted o2c-small" style={{ padding: "8px 12px" }}>Showing {rows.length} of {meta.total}.</p>}
    </Panel>
  );
}

export default function WorkOrders() {
  const [sp, setSp] = useSearchParams();
  const view = TABS.some((t) => t.key === sp.get("view")) ? sp.get("view") : "list";
  const go = (key) => { const n = new URLSearchParams(sp); if (key === "list") n.delete("view"); else n.set("view", key); setSp(n, { replace: true }); };

  /* One small call for the tab badges. It asks for a single row — the counts come from the
     database either way, so the badges are exact without pulling the queue twice. */
  const { meta } = useResource("/production/floor/work-orders", { status: "open", limit: 1 }, { live: ["WorkOrder"] });
  const badge = { list: meta?.counts?.ALL, incoming: meta?.waitingOnDesign };

  return (
    <>
      <PageHeader
        eyebrow="Production"
        title={<><Factory size={20} style={{ verticalAlign: -3 }} /> Work orders</>}
        subtitle="What the floor is making, what is stuck, and what has not arrived yet — in one place."
      />
      <div className="twr-tabs" role="tablist" aria-label="Work order views">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={view === t.key}
            className={`twr-tab${view === t.key ? " is-on" : ""}`}
            onClick={() => go(t.key)}
          >
            <t.icon size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
            {t.label}
            {Number.isFinite(badge[t.key]) && badge[t.key] > 0 ? <b>{badge[t.key]}</b> : null}
          </button>
        ))}
      </div>

      {view === "list" && <ShopfloorWorkOrders embedded />}
      {view === "board" && <PlantFlow embedded />}
      {view === "incoming" && (
        <>
          <StillWithDesign />
          <Handovers embedded />
        </>
      )}
    </>
  );
}
