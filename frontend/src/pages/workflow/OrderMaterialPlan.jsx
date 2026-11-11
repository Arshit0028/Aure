import { Fragment, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { RefreshCw, AlertTriangle, Info, XCircle, ChevronRight, ChevronDown, PackageMinus, Wrench } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, Skeleton, EmptyState, fmtDate, fmtNum } from "../../components/primitives.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import { CalcBreakdown } from "../../components/MaterialCalc.jsx";
import "../../styles/material-plan.css";

/**
 * One sales order's material, end to end.
 *
 *   per product line   ordered / on work orders / left to plan (a line can be
 *                      split: 3 now, 4 later)
 *   per work order     its locked BOM revision, whether its requirement still
 *                      reconciles with that revision, and every component's
 *                      required / issued / remaining / free / on request /
 *                      short — with how each requirement was worked out
 *   per item           the same across the order's work orders, with stock
 *                      counted once, so two work orders that are each
 *                      "covered" by the same 10 kg show as short together
 *
 * Every figure comes from the server (services/woMaterialPlan.js). The screen
 * adds nothing up itself.
 */

const q = (v) => fmtNum(v, 4);
const STAGE = {
  ORDER_RECEIVED: "Order received", ENGINEERING: "Engineering", READY_FOR_PRODUCTION: "Ready for production",
  MATERIAL_CHECK: "Material check", MATERIAL_SHORTAGE: "Material short", MATERIAL_READY: "Material ready",
  IN_PRODUCTION: "In production", COMPLETED: "Completed", INSPECTION: "Inspection", QC_PASSED: "QC passed",
  INVOICING: "Invoicing", CLOSED: "Closed",
};
const STAGE_TONE = { MATERIAL_SHORTAGE: "s-chip--bad", MATERIAL_READY: "s-chip--good", IN_PRODUCTION: "s-chip--good", ENGINEERING: "s-chip--warn", ORDER_RECEIVED: "s-chip--warn" };
const ROW_TONE = { AVAILABLE: "s-chip--good", ISSUED: "s-chip--good", ON_ORDER: "s-chip--info", SHORTAGE: "s-chip--bad", OVER_ISSUED: "s-chip--warn" };
const label = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

function Kpi({ title, value, sub, tone }) {
  return (
    <div className={`mp-kpi${tone ? ` mp-kpi--${tone}` : ""}`}>
      <div className="mp-kpi__label">{title}</div>
      <div className="mp-kpi__value">{value}</div>
      {sub ? <div className="mp-kpi__sub">{sub}</div> : null}
    </div>
  );
}

function Alerts({ warnings }) {
  if (!warnings?.length) return null;
  const order = { error: 0, warn: 1, info: 2 };
  const list = [...warnings].sort((a, b) => order[a.level] - order[b.level]);
  return (
    <ul className="mp-alerts" aria-label="Warnings">
      {list.map((w, i) => (
        <li key={i} className={`mp-alert mp-alert--${w.level}`}>
          {w.level === "error" ? <XCircle size={15} aria-hidden="true" /> : w.level === "warn" ? <AlertTriangle size={15} aria-hidden="true" /> : <Info size={15} aria-hidden="true" />}
          <span>{w.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** Components of one work order, each expandable to how its requirement was worked out. */
function WoComponents({ wo }) {
  const [open, setOpen] = useState({});
  if (!wo.bom) return <p className="s-muted">No approved BOM on this work order yet — its material is planned once one is attached.</p>;
  if (wo.checkError) return <p className="s-muted" role="alert">{wo.checkError}</p>;
  if (!wo.rows.length) return <p className="s-muted">No BOM on this work order yet — nothing to plan against.</p>;
  return (
    <div className="table-wrap">
      <table className="grid-table mp-table">
        <thead>
          <tr>
            <th>Component</th>
            <th className="right">Required</th>
            <th className="right">Issued</th>
            <th className="right">Remaining</th>
            <th className="right">Free</th>
            <th className="right">On request</th>
            <th className="right">Short</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {wo.rows.map((r) => {
            const k = String(r.componentId || r.item?._id);
            return (
              <Fragment key={k}>
                <tr>
                  <td>
                    <button type="button" className="mp-toggle" aria-expanded={Boolean(open[k])} onClick={() => setOpen({ ...open, [k]: !open[k] })}>
                      {open[k] ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                      <ItemCell item={r.item} />
                    </button>
                  </td>
                  <td className="right cell-num">{q(r.requiredQty)} {r.uom || ""}</td>
                  <td className="right cell-num">{q(r.netIssuedQty)}</td>
                  <td className="right cell-num">{r.outstandingQty > 0 ? <span className="mp-remaining">{q(r.outstandingQty)}</span> : <span className="mp-done">done</span>}</td>
                  <td className="right cell-num">{q(r.freeQty)}</td>
                  <td className="right cell-num muted">{r.onRequestQty ? q(r.onRequestQty) : "—"}</td>
                  <td className="right cell-num">{r.shortageQty > 0 ? <strong className="tone-risk">{q(r.shortageQty)}</strong> : <span className="muted">—</span>}</td>
                  <td><span className={`s-chip s-chip--sm ${r.outstandingQty <= 0 && r.excessQty <= 0 ? "s-chip--good" : ROW_TONE[r.status] || "s-chip--neutral"}`}>{r.outstandingQty <= 0 && r.excessQty <= 0 ? "issued" : label(r.status)}</span></td>
                </tr>
                {open[k] && (
                  <tr className="mp-sub">
                    <td colSpan={8}><CalcBreakdown calc={r.calc} uom={r.uom} requiredQty={r.requiredQty} /></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function WoCard({ wo, open, onToggle }) {
  const s = wo.summary || {};
  const total = s.components || wo.rows.length || 0;
  const issued = s.issuedLines || 0;
  const short = s.shortages || 0;
  const blocked = wo.reconciliation && !wo.reconciliation.ok;
  return (
    <div className={`mp-wo${open ? " is-open" : ""}${blocked ? " is-blocked" : ""}`}>
      <div className="mp-wo__top">
        <Link className="mono" to={`/workflow/work-orders/${wo._id}`}><strong>{wo.number}</strong></Link>
        <span className="cell-num">× {q(wo.quantity)}</span>
      </div>
      <div className="mp-wo__chips">
        <span className={`s-chip s-chip--sm ${STAGE_TONE[wo.stage] || "s-chip--neutral"}`}>{STAGE[wo.stage] || label(wo.stage)}</span>
        {wo.bom ? (
          <span className="s-chip s-chip--sm s-chip--neutral" title={wo.bom.superseded ? "A newer revision is the standard now; this work order stays on its own." : "This work order is built to this revision."}>
            BOM v{wo.bom.version}{wo.bom.superseded ? " · locked, superseded" : " · locked"}
          </span>
        ) : wo.pendingBom ? (
          <span className="s-chip s-chip--sm s-chip--warn">BOM v{wo.pendingBom.version} {label(wo.pendingBom.status)}</span>
        ) : (
          <span className="s-chip s-chip--sm s-chip--warn">no BOM</span>
        )}
        {wo.reconciliation && (wo.reconciliation.ok
          ? <span className="s-chip s-chip--sm s-chip--good">reconciled</span>
          : <span className="s-chip s-chip--sm s-chip--bad">{wo.reconciliation.blockers.length} reconciliation problem{wo.reconciliation.blockers.length === 1 ? "" : "s"}</span>)}
      </div>
      {total > 0 && (
        <>
          <div className="mp-progress" role="img" aria-label={`${issued} of ${total} lines issued, ${short} short`}>
            <span className="is-issued" style={{ width: `${(issued / total) * 100}%` }} />
            <span className="is-short" style={{ width: `${(short / total) * 100}%` }} />
          </div>
          <div className="mp-wo__meta">
            <span>{issued}/{total} lines fully issued</span>
            {short > 0 && <span className="tone-risk">{short} short</span>}
            {wo.warehouse && <span>{wo.warehouse.code}</span>}
            {wo.requiredBy && <span>due {fmtDate(wo.requiredBy)}</span>}
          </div>
        </>
      )}
      {blocked && (
        <ul className="mp-moves" style={{ color: "var(--s-bad)" }}>
          {wo.reconciliation.blockers.slice(0, 3).map((b, i) => <li key={i}>{b}</li>)}
        </ul>
      )}
      <div className="mp-wo__actions">
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open} onClick={onToggle}>
          {open ? "Hide material" : "Material"}
        </button>
        <Link className="btn btn-sm btn-ghost" to={`/workflow/work-orders/${wo._id}/material`}><PackageMinus size={13} /> Store issue</Link>
        <Link className="btn btn-sm btn-ghost" to={`/workflow/work-orders/${wo._id}`}><Wrench size={13} /> Engineering</Link>
      </div>
    </div>
  );
}

export default function OrderMaterialPlan() {
  const { id } = useParams();
  const { data: p, loading, error, reload } = useResource(`/workflow/orders/${id}/material-plan`, null, { live: ["WorkOrder", "MaterialIssue", "MaterialRequest", "StockLedgerEntry"] });
  const [openWo, setOpenWo] = useState(null);
  const [openItem, setOpenItem] = useState({});

  if (loading && !p) return <Skeleton height={360} />;
  if (error && !p) return <EmptyState title="Could not load the material plan" body={error.message} />;
  if (!p) return null;
  const s = p.summary;

  return (
    <>
      <PageHeader
        eyebrow="Material plan"
        title={`${p.order.number} · ${p.order.customer?.name || "—"}`}
        subtitle="Every product line, the work orders it is split into, and the material each needs — checked against the approved BOM revision each work order is locked to."
        actions={
          <>
            <Link className="btn btn-ghost" to="/workflow">Work order queue</Link>
            <Link className="btn btn-ghost" to={`/sales/orders/${p.order._id}`}>Sales order</Link>
            <button className="btn btn-ghost" onClick={() => reload()}><RefreshCw size={14} /> Refresh</button>
          </>
        }
      />

      <div className="mp-kpis">
        <Kpi title="Lines planned" value={`${s.linesFullyPlanned}/${s.lines}`} sub="fully on work orders" tone={s.linesFullyPlanned === s.lines && s.lines ? "good" : undefined} />
        <Kpi title="Work orders" value={s.workOrders} sub={`${s.reconciled} reconciled`} />
        <Kpi title="Not reconciled" value={s.blocked} sub="blocked from production" tone={s.blocked ? "bad" : "good"} />
        <Kpi title="Items short" value={`${s.itemsShort}/${s.items}`} sub="across the order" tone={s.itemsShort ? "bad" : "good"} />
        <Kpi title="Items fully issued" value={`${s.itemsIssued}/${s.items}`} />
      </div>

      <Alerts warnings={p.warnings} />

      {p.lines.length === 0 && <EmptyState title="No lines" body="This order has no product lines." />}

      <div className="stack">
        {p.lines.map((l) => {
          const pct = l.ordered ? Math.min(100, (l.planned / l.ordered) * 100) : 0;
          return (
            <Panel
              key={l.lineId}
              title={<span><ItemCell name={l.item?.name || l.description} sku={l.item?.sku} /></span>}
              actions={
                <span className="mp-line__qty">
                  ordered <b>{q(l.ordered)}</b> {l.uom || ""} · on work orders <b>{q(l.planned)}</b>
                  {l.remaining > 0 ? <> · <b className="tone-risk">{q(l.remaining)}</b> to plan</> : " · fully planned"}
                </span>
              }
            >
              <div className="mp-bar" aria-hidden="true"><span className={l.planned > l.ordered ? "is-over" : ""} style={{ width: `${pct}%` }} /></div>
              {l.workOrders.length === 0 ? (
                <p className="s-muted">No work order yet. Open one from <Link to="/workflow">Work order queue › Lines to open</Link> — for all of the line or part of it.</p>
              ) : (
                <>
                  <div className="mp-wos">
                    {l.workOrders.map((wo) => (
                      <WoCard key={wo._id} wo={wo} open={openWo === wo._id} onToggle={() => setOpenWo(openWo === wo._id ? null : wo._id)} />
                    ))}
                  </div>
                  {l.workOrders.filter((wo) => wo._id === openWo).map((wo) => (
                    <div key={wo._id} style={{ marginTop: 12 }}>
                      <h3 style={{ fontSize: 14, margin: "0 0 6px" }}>{wo.number} — material, line by line</h3>
                      <WoComponents wo={wo} />
                    </div>
                  ))}
                </>
              )}
            </Panel>
          );
        })}
      </div>

      {p.items.length > 0 && (
        <Panel title="Consolidated by item — this order's work orders together" padded={false}>
          <div className="table-wrap">
            <table className="grid-table mp-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="right">Required</th>
                  <th className="right">Issued</th>
                  <th className="right">Remaining</th>
                  <th className="right">Free</th>
                  <th className="right">On request</th>
                  <th className="right">Short</th>
                  <th>Status</th>
                  <th>Other open work orders</th>
                </tr>
              </thead>
              <tbody>
                {p.items.map((it) => {
                  const k = String(it.item?._id);
                  return (
                    <Fragment key={k}>
                      <tr>
                        <td>
                          <button type="button" className="mp-toggle" aria-expanded={Boolean(openItem[k])} onClick={() => setOpenItem({ ...openItem, [k]: !openItem[k] })}>
                            {openItem[k] ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                            <ItemCell item={it.item} />
                          </button>
                          {it.competing && <div><span className="s-chip s-chip--sm s-chip--warn" title="Each work order alone looks covered by the same free stock">shared stock — short together</span></div>}
                        </td>
                        <td className="right cell-num">{q(it.requiredQty)} {it.uom || ""}</td>
                        <td className="right cell-num">{q(it.issuedQty)}</td>
                        <td className="right cell-num">{it.remainingQty > 0 ? <span className="mp-remaining">{q(it.remainingQty)}</span> : <span className="mp-done">done</span>}</td>
                        <td className="right cell-num">{q(it.freeQty)}</td>
                        <td className="right cell-num muted">{it.onRequestQty ? q(it.onRequestQty) : "—"}</td>
                        <td className="right cell-num">{it.shortageQty > 0 ? <strong className="tone-risk">{q(it.shortageQty)}</strong> : <span className="muted">—</span>}</td>
                        <td><span className={`s-chip s-chip--sm ${ROW_TONE[it.status] || "s-chip--neutral"}`}>{label(it.status)}</span></td>
                        <td className="muted">{it.otherOpenDemand ? `${q(it.otherOpenDemand.qty)} on ${it.otherOpenDemand.count} other` : "—"}</td>
                      </tr>
                      {openItem[k] && (
                        <tr className="mp-sub">
                          <td colSpan={9}>
                            <table className="grid-table" style={{ margin: 0 }}>
                              <thead><tr><th>Work order</th><th className="right">Qty</th><th className="right">Required</th><th className="right">Issued</th><th className="right">Remaining</th><th className="right">Short (alone)</th></tr></thead>
                              <tbody>
                                {it.byWorkOrder.map((b) => (
                                  <tr key={b.number}>
                                    <td className="mono"><Link to={`/workflow/work-orders/${b._id}/material`}>{b.number}</Link></td>
                                    <td className="right cell-num">{q(b.quantity)}</td>
                                    <td className="right cell-num">{q(b.requiredQty)}</td>
                                    <td className="right cell-num">{q(b.issuedQty)}</td>
                                    <td className="right cell-num">{q(b.remainingQty)}</td>
                                    <td className="right cell-num">{b.shortageQty > 0 ? q(b.shortageQty) : "—"}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {it.otherOpenDemand && (
                              <p className="s-muted" style={{ margin: "6px 0 0" }}>
                                Also needed on other open work orders: {it.otherOpenDemand.workOrders.join(", ")}{it.otherOpenDemand.count > it.otherOpenDemand.workOrders.length ? "…" : ""} ({q(it.otherOpenDemand.qty)} {it.uom || ""} still to issue).
                              </p>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
