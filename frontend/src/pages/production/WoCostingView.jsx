import { useState } from "react";
import { Link, useParams, useLocation } from "react-router-dom";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { ArrowLeft, ChevronDown, CircleAlert, TrendingDown, TrendingUp, Minus, Trash2 } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton, EmptyState, Modal, Field, TextInput, TextArea, fmtMoney, fmtDate, fmtDateTime, fmtNum } from "../../components/primitives.jsx";
import CostClosePanel from "../../components/CostClosePanel.jsx";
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

/* Material lost on the floor: quantity, reason, valued server-side at what the job was charged (woMaterialCost.js). */
function WastageDialog({ woId, line, onClose, onDone }) {
  const toast = useToast();
  const comps = (line?.components || []).filter((c) => c.returnable > 0);
  const [component, setComponent] = useState(comps[0]?._id || "");
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const held = comps.find((c) => c._id === component)?.returnable ?? 0;
  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await post(`/wo-costing/work-orders/${woId}/wastage`, { component, quantity, reason }, { silent: true });
      toast.success("Wastage recorded");
      onDone();
    } catch (e) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={Boolean(line)} onClose={onClose} title={`Record wastage — ${line?.sku || ""}`} width={480}
      footer={<><button className="btn btn--ghost" onClick={onClose}>Cancel</button><button className="btn btn-signal" disabled={busy || !component || !(Number(quantity) > 0) || reason.trim().length < 5} onClick={save}>Record wastage</button></>}>
      <p className="muted cr-small">Material lost on the floor (offcuts, damage). It moves no stock — it already left the store — and is valued at what this work order was charged for it. {fmtNum(held, 3)} {line?.uom} is with the job.</p>
      {comps.length > 1 && (
        <Field label="BOM line">
          <select className="select" value={component} onChange={(e) => setComponent(e.target.value)}>
            {comps.map((c, i) => <option key={c._id} value={c._id}>Line {i + 1} — {fmtNum(c.returnable, 3)} with the job</option>)}
          </select>
        </Field>
      )}
      <Field label={`Quantity wasted (${line?.uom || ""})`}><TextInput numeric value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="decimal" /></Field>
      <Field label="What happened" hint="At least 5 characters — kept with the cost and shown on the cost close."><TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
      {problem && <p className="dsk-warn" role="alert"><CircleAlert size={13} aria-hidden="true" /> {problem}</p>}
    </Modal>
  );
}

export default function WoCostingView({backTo}={}) {
  const { id } = useParams();
  const { can } = useAuth();
  const reduce = useReducedMotion();
  const mayRead = can("costing.read", "purchase.read", "accounts.read", "profit.read");
  const { data: d, loading, error, reload } = useResource(mayRead ? `/wo-costing/work-orders/${id}/actuals` : null, null, { live: ["WoCostSheet", "MaterialIssue", "StoreRequisition", "ProductionEntry", "StockLedgerEntry", "PurchaseOrder", "Grn", "StockBalance", "WoCostDefaults"] });
  const inDesk = useLocation().state?.inDesk;
  const [sheetOpen, setSheetOpen] = useState(Boolean(inDesk));
  const [wasting, setWasting] = useState(null);
  const mayWaste = can("production.update", "inventory.update", "costing.update");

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
        actions={!inDesk && <><Link className="btn btn--ghost" to={backTo||`/production/work-orders/${id}`}>{backTo?"Back to costing":"Back to work order"}</Link>{backTo&&<Link className="btn btn--ghost" to={`/production/work-orders/${id}`}>Open work order</Link>}</>} />

      {d.notes.length > 0 && <div className="dsk-blockers" role="note">{d.notes.map((n) => <p key={n}><CircleAlert size={13} aria-hidden="true" /> {n}</p>)}</div>}

      <div className="wcv-sheet">
        <button className="wcv-sheet__toggle" aria-expanded={sheetOpen} aria-controls="wcv-sheet" onClick={() => setSheetOpen(!sheetOpen)}>
          <ChevronDown size={16} className={`dsk-chev${sheetOpen ? " is-open" : ""}`} aria-hidden="true" /> Edit estimate · material rates, labour and overheads
        </button>
        <AnimatePresence initial={false}>
          {sheetOpen && (
            <motion.div id="wcv-sheet" initial={reduce ? false : { height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={reduce ? undefined : { height: 0, opacity: 0 }} style={{ overflow: "hidden" }}>
              <WorkOrderCost key={id} woId={id} onSaved={reload} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <div className="wcv-cards">
        {BUCKETS.map(([k, label], i) => {
          const b = d.buckets[k];
          return (
            <motion.div key={k} className={`wcv-card${k === "total" ? " is-total" : ""}`} initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
              <div className="wcv-card__label">{label}</div>
              <div className="wcv-card__row"><span>Actual</span><b>{fmtMoney(b.actual)}</b></div>
              <div className="wcv-card__row"><span>Estimated</span><b>{fmtMoney(b.estimated)}</b></div>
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

      <Panel title="Actual Store issues — batch rates and net material value">
        {d.materialLines.length === 0 ? <p className="muted">No material on this work order yet.</p> : (
          <div className="table-wrap"><table className="grid-table dsk-table wcc-mat">
            <thead><tr><th>Material</th><th className="num">Estimate</th><th className="num">Issued</th><th className="num">Returned</th><th className="num">Wasted</th><th className="num">Consumed</th><th className="num" title="Still to issue against the BOM">To issue</th><th className="num">Actual value</th><th className="num">Variance</th>{mayWaste && <th><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>{d.materialLines.map((l) => (
              <tr key={l.item}>
                <td data-label="Material"><ItemCell name={l.name} sku={l.sku} />{l.notOnBom && <div className="dsk-warn cr-small">issued but not on the BOM</div>}</td>
                <td data-label="Estimate" className="num">{fmtNum(l.estQty, 3)} {l.uom}<div className="muted cr-small">{l.estRate == null ? "unpriced" : `@ ${fmtMoney(l.estRate)} = ${fmtMoney(l.estAmount)}`}</div></td>
                <td data-label="Issued" className="num">{fmtNum(l.issuedQty, 3)}</td>
                <td data-label="Returned" className="num">{l.returnedQty ? fmtNum(l.returnedQty, 3) : <span className="muted">—</span>}</td>
                <td data-label="Wasted" className="num">{l.wastedQty ? <>{fmtNum(l.wastedQty, 3)}<div className="muted cr-small">{fmtMoney(l.wastedValue)}</div></> : <span className="muted">—</span>}</td>
                <td data-label="Consumed" className="num">{fmtNum(l.consumedQty, 3)}</td>
                <td data-label="To issue" className="num">{l.remainingQty ? fmtNum(l.remainingQty, 3) : <span className="muted">—</span>}</td>
                <td data-label="Actual value" className="num">{fmtMoney(l.actualValue)}{l.actualRate != null && <div className="muted cr-small">Net issue rate @ {fmtNum(l.actualRate,4)}</div>}{l.issuedMovements?.length>0&&<details style={{textAlign:"left",marginTop:6}}><summary>Posted issue / return details ({l.issuedMovements.length})</summary>{l.issuedMovements.map((m,i)=><div key={i} className="cr-small"><b>{m.issue||m.referenceType}</b> · {m.batchNo||"Unbatched"}<br />{fmtNum(m.qty,4)} × {fmtNum(m.unitCost,4)} = {fmtMoney(m.value)}</div>)}</details>}</td>
                <td data-label="Variance" className="num"><Variance value={l.valueVariance} /></td>
                {mayWaste && <td data-label="">{(l.components || []).some((c) => c.returnable > 0) && <button className="btn btn--ghost btn--sm" onClick={() => setWasting(l)} title="Record wastage — material lost on the floor" aria-label={`Record wastage of ${l.sku}`}><Trash2 size={13} /><span className="wcc-only-phone"> Wastage</span></button>}</td>}
              </tr>
            ))}</tbody>
          </table></div>
        )}
        <p className="muted cr-small">Consumed = issued − returned − wasted. {d.reconciliation?.valuation}</p>
      </Panel>

      {d.reconciliation && (
        <Panel title="Reconciliation — estimate, actual cost, finished goods">
          <div className="wcc-recon">
            <div><span>Material on the work order</span><b>{fmtMoney(d.reconciliation.material.workOrder)}</b><em className={Math.abs(d.reconciliation.material.difference) >= 0.01 ? "dsk-warn" : "muted"}>ledger {fmtMoney(d.reconciliation.material.ledger)}{Math.abs(d.reconciliation.material.difference) >= 0.01 ? ` · differs by ${fmtMoney(d.reconciliation.material.difference)}` : " · agrees"}</em></div>
            <div><span>Run time on the work order</span><b>{fmtMoney(d.reconciliation.labour.workOrder)}</b><em className={Math.abs(d.reconciliation.labour.difference) >= 0.01 ? "dsk-warn" : "muted"}>entries {fmtMoney(d.reconciliation.labour.entries)}{Math.abs(d.reconciliation.labour.difference) >= 0.01 ? ` · differs by ${fmtMoney(d.reconciliation.labour.difference)}` : " · agrees"}</em></div>
            <div><span>Put into finished goods</span><b>{fmtMoney(d.reconciliation.finishedGoods.absorbed)}</b><em className={Math.abs(d.reconciliation.finishedGoods.unabsorbed) >= 0.01 ? "dsk-warn" : "muted"}>of {fmtMoney(d.reconciliation.finishedGoods.cost)}{Math.abs(d.reconciliation.finishedGoods.unabsorbed) >= 0.01 ? ` · ${fmtMoney(d.reconciliation.finishedGoods.unabsorbed)} not in stock` : " · all in stock"}</em></div>
            <div><span>Final cost per unit built</span><b>{d.reconciliation.finishedGoods.perUnit == null ? "—" : fmtMoney(d.reconciliation.finishedGoods.perUnit)}</b><em className="muted">estimate {fmtMoney(d.perUnit.estimated)}</em></div>
            <div><span>Wastage</span><b>{fmtMoney(d.reconciliation.wastage.value)}</b><em className="muted">{d.reconciliation.wastage.entries} entr{d.reconciliation.wastage.entries === 1 ? "y" : "ies"}</em></div>
          </div>
          {[d.reconciliation.finishedGoods.note, d.reconciliation.labour.note].filter(Boolean).map((n) => <p key={n} className="muted cr-small">{n}</p>)}
        </Panel>
      )}

      <CostClosePanel woId={id} onChanged={reload} />

      <div className="dsk-detail-grid">
        <div className="wcc-wide"><Panel title="Labour & machine — posted production entries">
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
        </Panel></div>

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

        {d.wastage?.length > 0 && (
          <Panel title="Wastage recorded">
            <ol className="dsk-timeline">{d.wastage.map((w) => (
              <li key={w._id}><span className="dsk-timeline__dot" />
                <div>{fmtNum(w.quantity, 3)} {w.sku} · {fmtMoney(w.value)} — {w.reason}<div className="muted cr-small">{fmtDateTime(w.at)}{w.by ? ` · ${w.by}` : ""}</div></div></li>
            ))}</ol>
          </Panel>
        )}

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

      <WastageDialog key={wasting?.item || "none"} woId={id} line={wasting} onClose={() => setWasting(null)} onDone={() => { setWasting(null); reload(); }} />


    </>
  );
}
