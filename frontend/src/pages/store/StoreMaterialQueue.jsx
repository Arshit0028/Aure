import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ClipboardList,
  PackageCheck,
  Search,
  TriangleAlert,
  RefreshCw,
  Wrench,
  ArrowRight,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useStoreAccess } from "./storeAccess.js";
import {
  PageHeader,
  Panel,
  StatusPill,
  Skeleton,
  EmptyState,
  fmtDate,
} from "../../components/primitives.jsx";

/**
 * What is waiting on the store.
 *
 * Everything needed to issue material against a work order's BOM was already
 * built — the check, the issue, the requisition for the shortfall, the screen
 * behind all three. None of it was reachable from the Store module. The
 * material screen hangs off a work order, work orders live under Production,
 * and the store's navigation offered stock, movements, gate entries and
 * masters: everything except the job that takes most of the day.
 *
 * So this is a front door, not a feature. It answers the question a storekeeper
 * actually arrives with — not "show me work order 47", which presumes they
 * already know, but "what is waiting on me". Clicking a row lands on the
 * material screen that already exists, untouched.
 *
 * ── Why the rows are sorted by what to do, not by status ──────────────────
 *
 * `materialStatus` is a state. "Check the stock", "issue it", "this one is
 * short" are actions, and a work list that names states makes every reader
 * translate. The server derives `nextAction` so the list, and anything else
 * that ever reads this queue, agree on what short means.
 */

const VIEWS = [
  { key: "", label: "Everything", icon: ClipboardList },
  { key: "CHECK", label: "To check", icon: Search },
  { key: "ISSUE", label: "Ready to issue", icon: PackageCheck },
  { key: "SHORT", label: "Short", icon: TriangleAlert },
];

const ACTION_COPY = {
  CHECK: { label: "Check stock", tone: "info" },
  ISSUE: { label: "Issue material", tone: "ok" },
  SHORT: { label: "Shortage", tone: "warn" },
  AWAITING_ENGINEERING: { label: "With engineering", tone: "neutral" },
};

export default function StoreMaterialQueue() {
  const navigate = useNavigate();
  /*
   * This screen had no permission check at all. It is a work list, so reading
   * it is right for anyone on the store desk — but every row leads to a screen
   * that issues material, and sending someone there only to be refused at the
   * point of the click is worse than telling them here.
   */
  const access = useStoreAccess();
  const [view, setView] = useState("");
  const [search, setSearch] = useState("");
  /*
   * Live re-reads free stock per component on the server. It costs a query per
   * BOM line, so it is off by default — the stored snapshot is enough to decide
   * which row to open, and the material screen itself always reads live.
   */
  const [live, setLive] = useState(false);

  const {
    data: rows,
    loading,
    error,
    reload: refresh,
  } = useResource("/store/material-queue", {
    search: search || undefined,
    live: live || undefined,
    limit: 100,
  }, { live: ["inventory", "production", "purchase"] });

  const filtered = useMemo(() => {
    if (!rows) return [];
    if (!view) return rows;
    return rows.filter((r) => r.nextAction === view);
  }, [rows, view]);

  const counts = useMemo(() => {
    const c = { "": rows?.length || 0 };
    for (const v of VIEWS.slice(1)) {
      c[v.key] = (rows || []).filter((r) => r.nextAction === v.key).length;
    }
    return c;
  }, [rows]);

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Material issues"
        subtitle="Work orders waiting on material from this store."
        actions={
          <>
            <button
              className={`btn btn--ghost${live ? " is-active" : ""}`}
              onClick={() => setLive((v) => !v)}
              title="Re-read free stock for every BOM line instead of using the last check"
            >
              <Wrench size={14} /> {live ? "Live stock on" : "Live stock off"}
            </button>
            <button className="btn btn--ghost" onClick={refresh} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
          </>
        }
      />

      <Panel padded={false}>
        <div className="queue-bar">
          <div className="queue-views">
            {VIEWS.map(({ key, label, icon: Icon }) => (
              <button
                key={key || "all"}
                className={`chip${view === key ? " is-on" : ""}`}
                onClick={() => setView(key)}
                aria-pressed={view === key}
              >
                <Icon size={13} aria-hidden="true" />
                {label}
                <span className="chip__count">{counts[key] ?? 0}</span>
              </button>
            ))}
          </div>

          <div className="queue-search">
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Work order, item or customer"
              aria-label="Search the queue"
            />
          </div>
        </div>

        {error && (
          <div className="banner banner--alert" role="alert">
            {error.message || "Could not load the queue."}
          </div>
        )}

        {loading && !rows && (
          <div className="stack" style={{ padding: 16 }}>
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} height={44} />
            ))}
          </div>
        )}

        {!access.mayIssueMaterial && (
          <div className="banner banner--info" role="note">
            You can see what the floor is waiting for, but issuing material needs{" "}
            <code className="mono-xs">inventory.post</code>. {access.reason("post")}
          </div>
        )}

        {rows && filtered.length === 0 && (
          <EmptyState
            title={view ? "Nothing in this view" : "Nothing is waiting on the store"}
            body={
              view
                ? "Try another filter — the work may be sitting in a different state."
                : "Work orders appear here once production attaches a BOM and moves them across. Until then there is nothing to issue against."
            }
          />
        )}

        {filtered.length > 0 && (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Work order</th>
                  <th>Building</th>
                  <th>For</th>
                  <th className="right">BOM lines</th>
                  <th>Material</th>
                  <th>Needed by</th>
                  <th className="right">Action</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((wo) => {
                  const action = ACTION_COPY[wo.nextAction] || ACTION_COPY.CHECK;
                  const blocked = wo.nextAction === "AWAITING_ENGINEERING";
                  return (
                    <tr
                      key={wo._id}
                      className={blocked ? "is-muted" : "is-clickable"}
                      onClick={() => !blocked && navigate(`/workflow/work-orders/${wo._id}/material`)}
                    >
                      <td>
                        <div className="mono">{wo.number}</div>
                        {wo.salesOrderNumber && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            for {wo.salesOrderNumber}
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{wo.itemName || wo.item?.name || "—"}</div>
                        {wo.item?.sku && (
                          <div className="muted mono-xs">{wo.item.sku}</div>
                        )}
                      </td>
                      <td>{wo.customerName || wo.customer?.name || <span className="muted">—</span>}</td>
                      <td className="right cell-num">
                        {/* Outstanding over total, because "4 of 27 still owed" is
                            the number that decides whether to open the row. */}
                        {wo.lines.outstanding}
                        <span className="muted"> / {wo.lines.total}</span>
                        {wo.lines.short > 0 && (
                          <div className="muted" style={{ fontSize: 12, color: "var(--color-amber-600)" }}>
                            {wo.lines.short} short
                          </div>
                        )}
                      </td>
                      <td>
                        <StatusPill value={wo.materialStatus} />
                        {wo.openRequisitions > 0 && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {wo.openRequisitions} requisition{wo.openRequisitions === 1 ? "" : "s"}
                          </div>
                        )}
                      </td>
                      <td>{wo.requiredBy ? fmtDate(wo.requiredBy) : <span className="muted">—</span>}</td>
                      <td className="right">
                        {blocked ? (
                          <span className="muted" style={{ fontSize: 12 }}>
                            {action.label}
                          </span>
                        ) : (
                          <span className={`pill pill--${action.tone}`}>
                            {access.mayIssueMaterial ? action.label : "View"}{" "}
                            <ArrowRight size={11} aria-hidden="true" />
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
