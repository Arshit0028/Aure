import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Search,
  RefreshCw,
  TriangleAlert,
  Clock,
  CalendarX,
  Factory,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, Skeleton, EmptyState, fmtDate } from "../../components/primitives.jsx";

/**
 * The plant, as one board.
 *
 * Every other screen in this module answers a question about one work order.
 * This answers the one a plant head actually walks in with: where is everything,
 * and what is stuck.
 *
 * ── Why columns ───────────────────────────────────────────────────────────
 *
 * A list sorted by date tells you what exists. It does not tell you that eleven
 * work orders have been sitting in material shortage for a fortnight while the
 * floor runs out of work — and that is the only thing anyone wants from a
 * production overview. The shape of the problem is a pipeline with a blockage
 * in it, and a pipeline reads as columns.
 *
 * ── Stuck and overdue are different, and shown differently ────────────────
 *
 * Stuck is about us: this has been in one stage longer than that stage takes.
 * Overdue is about the customer: the date has passed. A work order can be
 * either, both or neither, and they are acted on differently — stuck means
 * chase a desk, overdue means pick up the phone. Collapsing them into one red
 * badge loses the distinction that decides what you do next.
 *
 * Neither is a flag anyone sets. Both are derived, because asking people to
 * mark their own work as late has never produced an accurate board.
 */

const TONE_OF = {
  ORDER_RECEIVED: "iris",
  ENGINEERING: "iris",
  READY_FOR_PRODUCTION: "teal",
  MATERIAL_CHECK: "amber",
  MATERIAL_SHORTAGE: "amber",
  MATERIAL_READY: "amber",
  IN_PRODUCTION: "teal",
  COMPLETED: "teal",
  INSPECTION: "rose",
  QC_PASSED: "rose",
  INVOICING: "emer",
};

export default function PlantFlow({ embedded = false }) {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [hideEmpty, setHideEmpty] = useState(true);

  const { data, loading, reload: refresh } = useResource("/production/plant-flow", {
    search: search || undefined,
  });

  const columns = useMemo(() => {
    const cols = data?.columns || [];
    return hideEmpty ? cols.filter((c) => c.cards.length > 0) : cols;
  }, [data, hideEmpty]);

  const summary = data?.summary;

  /* The board's own controls. As a tab inside Work orders the page header belongs to the shell, so
     these move into a thin toolbar rather than disappearing with it. */
  const controls = (
    <>
      <button
        className={`btn btn--ghost${hideEmpty ? " is-active" : ""}`}
        onClick={() => setHideEmpty((v) => !v)}
      >
        {hideEmpty ? "Showing active stages" : "Showing all stages"}
      </button>
      <button className="btn btn--ghost" onClick={refresh} disabled={loading}>
        <RefreshCw size={14} /> Refresh
      </button>
    </>
  );

  return (
    <>
      {embedded ? (
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", margin: "0 0 12px" }}>{controls}</div>
      ) : (
        <PageHeader
          eyebrow="Production"
          title="Work order board"
          subtitle="Every open work order, by the desk that has to act on it next."
          actions={controls}
        />
      )}

      <div className="flow-toolbar">
        <div className="queue-search">
          <Search size={14} aria-hidden="true" />
          <input
            className="input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Work order, product or customer"
            aria-label="Search the plant"
          />
        </div>

        {summary && (
          <div className="flow-summary">
            <span><Factory size={13} aria-hidden="true" /> {summary.total} open</span>
            {summary.stuck > 0 && (
              <span className="is-stuck"><Clock size={13} aria-hidden="true" /> {summary.stuck} stuck</span>
            )}
            {summary.overdue > 0 && (
              <span className="is-overdue"><CalendarX size={13} aria-hidden="true" /> {summary.overdue} past due</span>
            )}
          </div>
        )}
      </div>

      {/*
        The bottleneck, named. A board of thirteen columns still leaves the
        reader to find where the plant is blocked; saying it is the difference
        between a dashboard and an answer.
      */}
      {summary?.bottleneck && summary.stuck > 0 && (
        <div className="banner banner--warn" role="note">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>
            The plant is backing up at{" "}
            <strong>{summary.bottleneck.toLowerCase().replace(/_/g, " ")}</strong> —{" "}
            {columns.find((c) => c.stage === summary.bottleneck)?.owner} has the most work
            sitting longer than it should.
          </span>
        </div>
      )}

      {loading && !data && (
        <div className="flow-board">
          {Array.from({ length: 5 }, (_, i) => <Skeleton key={i} height={260} />)}
        </div>
      )}

      {data && columns.length === 0 && (
        <EmptyState
          title="Nothing open in the plant"
          body="Work orders appear here from the moment they are raised until they are closed."
        />
      )}

      <div className="flow-board">
        {columns.map((col) => (
          <section key={col.stage} className={`flow-col tone-${TONE_OF[col.stage] || "iris"}`}>
            <header className="flow-col__head">
              <div className="flow-col__title">
                <span className="flow-col__label">{col.label}</span>
                <span className="flow-col__count">{col.cards.length}</span>
              </div>
              <div className="flow-col__owner">{col.owner}</div>
              {col.nextAction && <div className="flow-col__action">{col.nextAction}</div>}
              {col.stuck > 0 && (
                <div className="flow-col__stuck">
                  {col.stuck} over {col.expectedDays}d
                </div>
              )}
            </header>

            <div className="flow-col__cards">
              {col.cards.length === 0 && (
                <p className="muted" style={{ fontSize: 12, padding: "8px 2px" }}>Nothing here.</p>
              )}

              {col.cards.map((wo) => (
                <button
                  key={wo._id}
                  className={`flow-card${wo.stuck ? " is-stuck" : ""}${wo.overdue ? " is-overdue" : ""}`}
                  onClick={() => navigate(`/production/work-orders/${wo._id}`)}
                >
                  <span className="flow-card__no mono">{wo.number}</span>
                  <span className="flow-card__item">{wo.itemName || wo.sku || "—"}</span>
                  {wo.customerName && (
                    <span className="flow-card__customer">{wo.customerName}</span>
                  )}

                  <span className="flow-card__meta">
                    {wo.daysInStage != null && (
                      <span className={wo.stuck ? "is-stuck" : ""}>
                        {wo.daysInStage}d here
                      </span>
                    )}
                    {wo.requiredBy && (
                      <span className={wo.overdue ? "is-overdue" : ""}>
                        due {fmtDate(wo.requiredBy)}
                      </span>
                    )}
                  </span>

                  {/* Only the flags that mean something at this stage. A card
                      listing every attribute is a card nobody scans. */}
                  {col.stage === "MATERIAL_SHORTAGE" && wo.shortLines > 0 && (
                    <span className="flow-card__flag">{wo.shortLines} lines short
                      {wo.openRequisitions > 0 ? ` · ${wo.openRequisitions} PR` : " · no PR yet"}
                    </span>
                  )}
                  {col.stage === "ENGINEERING" && (
                    <span className="flow-card__flag">
                      {wo.bomApproved ? "BOM ok" : "BOM pending"} ·{" "}
                      {wo.designApproved ? `design ${wo.designRevisionNo || "ok"}` : "design pending"}
                    </span>
                  )}
                  {col.stage === "IN_PRODUCTION" && (
                    <span className="flow-card__flag">{wo.producedQty} of {wo.quantity} built</span>
                  )}
                  {col.stage === "INVOICING" && (
                    <span className="flow-card__flag">
                      {wo.invoiceNumber || "no invoice yet"}
                      {wo.salesRelease && wo.salesRelease !== "YES" && ` · sales ${wo.salesRelease.toLowerCase()}`}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
