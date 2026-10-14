import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { ArrowLeft, ChevronDown, CircleAlert, TrendingDown, TrendingUp, Minus } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, fmtMoney, fmtDate, fmtDateTime, fmtNum } from "../../components/primitives.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import WorkOrderCost from "../../components/WorkOrderCost.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import "../../styles/costing.css";
import "../../styles/dispatch.css";

/**
 * Work order costing — its own page, opened from "View WO Costing".
 *
 *   Estimated  the cost sheet (BOM material at its rates + costing heads)
 *   Actual     material issued (ledger cost) · labour/machine from posted
 *              production entries · overhead absorbed on the same basis
 *   Variance   per bucket, per unit and per material
 * plus the documents filed against it and every costing step in its history.
 * The editable estimate sheet (rates, heads, finalise) sits below, unchanged.
 */
const BUCKETS = [["material", "Material"], ["labour", "Labour & machine"], ["overhead", "Overhead & other heads"], ["total", "Total"]];
const pct = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${fmtNum(v, 1)}%`);

function Variance({ value, pctValue }) {
  if (value == null) return <span className="muted">—</span>;
  const Icon = value > 0 ? TrendingUp : value < 0 ? TrendingDown : Minus;
  const tone = value > 0 ? "wcv-over" : value < 0 ? "wcv-under" : "muted";
  return <span className={tone}><Icon size={13} aria-hidden="true" /> {fmtMoney(value)}{pctValue != null ? ` (${pct(pctValue)})` : ""}<span className="sr-only">{value > 0 ? " over estimate" : value < 0 ? " under estimate" : ""}</span></span>;
}

export default function WoCostingView() {
  const { id } = useParams();
  const { can } = useAuth();
  const reduce = useReducedMotion();
  const mayRead = can("costing.read", "purchase.read", "accounts.read", "profit.read");
  const { data: d, loading, error, reload } = useResource(mayRead ? `/wo-costing/work-orders/${id}/actuals` : null, null, { live: ["WoCostSheet", "MaterialIssue", "StoreRequisition", "ProductionEntry", "StockLedgerEntry"] });
  const [sheetOpen, setSheetOpen] = useState(false);

  if (!mayRead) return <EmptyState title="No access to costing" body="Work order costing is visible to the costing, purchase and finance desks." />;
  if (loading && !d) return <Skeleton height={320} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The costing could not be loaded."} <button className="btn btn--sm" onClick={reload}>Retry</button></div>;
  if (!d) return null;

  const wo = d.workOrder;
  return (
    <>
      <PageHeader
        eyebrow={<Link to={`/production/work-orders/${id}`} className="dsk-back"><ArrowLeft size={13} /> {wo.number}</Link>}
        title="Work order costing"
        subtitle={`${wo.item?.name || ""} ${wo.item?.sku ? `(${wo.item.sku})` : ""} · ${fmtNum(wo.quantity, 0)} planned · ${fmtNum(wo.producedQty, 0)} built · estimate ${d.estimatedSource === "FINALISED" ? "finalised" : "live (not finalised)"}`}
        actions={<Link className="btn btn--ghost" to={`/production/work-orders/${id}`}>Back to work order</Link>} />

      {d.notes.length > 0 && <div className="dsk-blockers" role="note">{d.notes.map((n) => <p key={n}><CircleAlert size={13} aria-hidden="true" /> {n}</p>)}</div>}

      <div className="wcv-cards">
        {BUCKETS.map(([k, label], i) => {
          const b = d.buckets[k];
          return (
            <motion.div key={k} className={`wcv-card${k === "total" ? " is-total" : ""}`} initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
              <div className="wcv-card__label">{label}</div>
              <div className="wcv-card__row"><span>Estimated</span><b>{fmtMoney(b.estimated)}</b></div>
              <div className="wcv-card__row"><span>Actual</span><b>{fmtMoney(b.actual)}</b></div>
              <div className="wcv-card__row"><span>Variance</span><Variance value={b.variance} pctValue={b.variancePct} /></div>
            </motion.div>
          );
        })}
        <motion.div className="wcv-card" initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.2 }}>
          <div className="wcv-card__label">Per unit</div>
          <div className="wcv-card__row"><span>Estimated</span><b>{fmtMoney(d.perUnit.estimated)}</b></div>
          <div className="wcv-card__row"><span>Actual</span><b>{d.perUnit.actual == null ? "—" : fmtMoney(d.perUnit.actual)}</b></div>
          <div className="muted cr-small">actual is over {fmtNum(d.perUnit.basisQty.produced, 0)} built</div>
        </motion.div>
      </div>

      <Panel title="Material — estimated vs issued">
        {d.materialLines.length === 0 ? <p className="muted">No material on this work order yet.</p> : (
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Material</th><th className="num">Est. qty</th><th className="num">Est. rate</th><th className="num">Est. amount</th><th className="num">Issued qty</th><th className="num">Issued value</th><th className="num">Variance</th></tr></thead>
            <tbody>{d.materialLines.map((l) => (
              <tr key={l.item}>
                <td data-label="Material"><ItemCell name={l.name} sku={l.sku} />{l.notOnBom && <div className="dsk-warn cr-small">issued but not on the BOM</div>}</td>
                <td data-label="Est. qty" className="num">{fmtNum(l.estQty, 3)} {l.uom}</td>
                <td data-label="Est. rate" className="num">{l.estRate == null ? "unpriced" : fmtMoney(l.estRate)}</td>
                <td data-label="Est. amount" className="num">{l.estAmount == null ? "—" : fmtMoney(l.estAmount)}</td>
                <td data-label="Issued qty" className="num">{fmtNum(l.actualQty, 3)}</td>
                <td data-label="Issued value" className="num">{fmtMoney(l.actualValue)}</td>
                <td data-label="Variance" className="num"><Variance value={l.valueVariance} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>

      <div className="dsk-detail-grid">
        <Panel title="Labour & machine — posted production entries">
          {d.unratedLabourEntries > 0 && <p className="dsk-warn cr-small" role="note">{d.unratedLabourEntries} entr{d.unratedLabourEntries === 1 ? "y has" : "ies have"} no hourly rate on the machine or work centre — set one under Masters to cost them.</p>}
          {d.labourLines.length === 0 ? <p className="muted">No posted production entries yet.</p> : (
            <div className="table-wrap"><table className="grid-table dsk-table">
              <thead><tr><th>Entry</th><th>Machine / operator</th><th className="num">Hours</th><th className="num">Rate</th><th className="num">Amount</th></tr></thead>
              <tbody>{d.labourLines.map((l) => (
                <tr key={l.entry}>
                  <td data-label="Entry" className="mono-xs">{l.entry}<div className="muted cr-small">{fmtDate(l.date)}{l.operationSeq ? ` · op ${l.operationSeq}` : ""}</div></td>
                  <td data-label="Machine / operator">{l.machine || "—"}{l.operator ? <div className="muted cr-small">{l.operator}</div> : null}</td>
                  <td data-label="Hours" className="num">{fmtNum(l.hours, 2)}</td>
                  <td data-label="Rate" className="num">{l.rate ? <>{fmtMoney(l.rate)}<div className="muted cr-small">{l.rateSource}</div></> : <span className="dsk-warn">no rate</span>}</td>
                  <td data-label="Amount" className="num">{fmtMoney(l.amount)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Panel>

        <Panel title="Overhead & other heads (absorbed on actuals)">
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Head</th><th>Basis</th><th className="num">Amount</th></tr></thead>
            <tbody>{d.overheadLines.map((h) => (
              <tr key={h.key}>
                <td data-label="Head">{h.label}</td>
                <td data-label="Basis" className="muted">{h.basis === "AMOUNT" ? "fixed amount" : `${fmtNum(h.value, 2)}% of ${h.basis === "PCT_OF_MATERIAL" ? "material" : "works cost"}`}</td>
                <td data-label="Amount" className="num">{fmtMoney(h.amount)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Panel>

        <Panel title="Attachments">
          {d.attachments.length > 0 && (
            <ul className="dsk-docs">{d.attachments.map((f) => (
              <li key={f._id}><span className="pill">{f.entityType === "WoCost" ? "costing" : "work order"}</span>
                {f.secureUrl ? <a href={f.secureUrl} target="_blank" rel="noreferrer">{f.originalName}</a> : f.originalName}
                <span className="muted cr-small">{fmtDate(f.createdAt)}{f.uploadedBy?.name ? ` · ${f.uploadedBy.name}` : ""}</span></li>
            ))}</ul>
          )}
          {can("costing.update", "purchase.update", "accounts.create") && (
            <FileUpload category="work-orders" entityType="WoCost" entityId={id} existing={[]} canDelete={false} onUploaded={() => reload()} />
          )}
          {!d.attachments.length && !can("costing.update", "purchase.update", "accounts.create") && <p className="muted">No documents.</p>}
        </Panel>

        <Panel title="Audit history">
          {d.history.length === 0 ? <p className="muted">No costing actions recorded yet.</p> : (
            <ol className="dsk-timeline">{d.history.map((h, i) => (
              <li key={i} className={h.source === "audit" ? "is-audit" : ""}><span className="dsk-timeline__dot" />
                <div>{h.note || String(h.action || "").toLowerCase()}<div className="muted cr-small">{fmtDateTime(h.at)}{h.by ? ` · ${h.by}` : ""}</div></div></li>
            ))}</ol>
          )}
        </Panel>
      </div>

      <div className="wcv-sheet">
        <button className="wcv-sheet__toggle" aria-expanded={sheetOpen} aria-controls="wcv-sheet" onClick={() => setSheetOpen(!sheetOpen)}>
          <ChevronDown size={16} className={`dsk-chev${sheetOpen ? " is-open" : ""}`} aria-hidden="true" /> Estimate sheet — material rates, cost heads, finalise
        </button>
        <AnimatePresence initial={false}>
          {sheetOpen && (
            <motion.div id="wcv-sheet" initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }} style={{ overflow: "hidden" }}>
              <WorkOrderCost woId={id} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
}
