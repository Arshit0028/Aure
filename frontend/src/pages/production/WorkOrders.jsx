import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { words } from "../o2c/common.jsx";
import "../../styles/focused-workspace.css";
import PlantFlow from "./PlantFlow.jsx";
import ShopfloorWorkOrders from "./ShopfloorWorkOrders.jsx";
import "../../styles/o2c.css";
import "../../styles/tower.css";
import "../../styles/easy-workspace.css";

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



/**
 * The work orders a sales order has raised that Design has not handed over yet (O2C-309). They
 * cannot be built, so they are not in the floor queue — but they exist, they are someone's, and
 * leaving them off every screen is what made work orders look like they had gone missing.
 */
function StillWithDesign() {
  const navigate = useNavigate();
  const [sp] = useSearchParams();
  const floor = sp.get("floor") || undefined;
  const { data, meta, loading, error, reload } = useResource(
    "/production/floor/work-orders",
    { view: "waiting", floor, status: "open", limit: 100 },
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
        <div className="prod-card-grid prod-card-grid--compact">
          {rows.map((w) => (
            <article
              key={w._id}
              className="prod-card prod-card--click"
              tabIndex={0}
              onClick={() => navigate(`/production/work-orders/${w._id}`)}
              onKeyDown={(e) => { if (e.key === "Enter") navigate(`/production/work-orders/${w._id}`); }}
            >
              <div className="prod-card__head">
                <div style={{ minWidth: 0 }}>
                  <Link className="prod-card__id" to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}>{w.number}</Link>
                  <div className="prod-card__sub">{w.salesOrderNumber || "For stock"}{w.customer ? ` · ${w.customer}` : ""}</div>
                </div>
                {w.shopfloorLabel && <span className="prod-card__floor">{w.shopfloorLabel}</span>}
              </div>
              <div className="prod-card__product">
                <strong>{w.item?.name || "—"}</strong>
                {w.item?.sku && <span className="mono-xs">{w.item.sku}</span>}
              </div>
              <div className="prod-card__metrics">
                <div className="prod-card__metric">
                  <small>Quantity</small>
                  <strong>{fmtNum(w.quantity, 6)}</strong>
                </div>
                <div className="prod-card__metric">
                  <small>Needed by</small>
                  <strong>{w.requiredBy ? fmtDate(w.requiredBy) : "—"}</strong>
                </div>
              </div>
              <div className="prod-card__foot">
                <StatusPill value={words(w.productionStage)} />
                <Link className="btn btn--ghost btn--sm" to={`/production/work-orders/${w._id}`} onClick={(e) => e.stopPropagation()}>Open WO</Link>
              </div>
            </article>
          ))}
        </div>
      )}
      {meta?.total > rows.length && <p className="o2c-muted o2c-small" style={{ padding: "8px 12px" }}>Showing {rows.length} of {meta.total}.</p>}
    </Panel>
  );
}

export default function WorkOrders() {
  const [sp]=useSearchParams();
  const [showWaiting,setShowWaiting]=useState(sp.get("view")==="incoming");
  // Retain old bookmarks to the board; it is no longer a work-desk choice.
  if(sp.get("view")==="board")return <><PageHeader eyebrow="Production" title="Production progress" actions={<Link className="btn" to="/production/work-orders">Back to work desk</Link>}/><PlantFlow embedded/></>;
  return <>
    <PageHeader eyebrow="Production" title="Production work desk" subtitle="Receive and plan incoming jobs, then complete the next permitted action on each Work Order."/>
    <ShopfloorWorkOrders embedded />
    <details className="focus-progress" open={showWaiting} onToggle={e=>setShowWaiting(e.currentTarget.open)}><summary>Work Orders still with Design</summary>{showWaiting&&<StillWithDesign />}</details>
  </>;
}
