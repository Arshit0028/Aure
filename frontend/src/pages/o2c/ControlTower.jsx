import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CircleAlert, ExternalLink, Lock } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { StageStatus, Answer, words } from "./common.jsx";
import { JourneyStepper, Facts } from "./journey.jsx";
import { DOC_SHORT } from "./OrderDocuments.jsx";
import { openDocument } from "../../api/businessDocumentsApi.js";
import { OrderNextStep } from "./OrderAutomation.jsx";
import PanelOrderCard from "../../components/PanelOrderCard.jsx";
import "../../styles/dispatch.css";

/**
 * SO control tower — one sales order from receipt to closure, read-only.
 *
 * Everything here comes from the departments' own records (GET /api/o2c/orders/:id/tower), joined
 * on the sales order: Sales' order and documents, Design's design no., BOM and drawings and the
 * cost it finalised, Production's work orders, Quality's inspections and PDI, Dispatch's shipments
 * and papers, Accounts' invoices and receipts. Nothing is entered here — each department works in
 * its own module, and this view updates from it.
 */

/** Where each stage's work is done (navigation only). */
const DESK = {
  SO_RECEIVED: { label: "Sales order", perm: ["sales.read"], href: (id) => `/sales/orders/${id}` },
  DESIGN: { label: "Design job", perm: ["design.read"], href: (id) => `/design/orders/${id}` },
  PRODUCTION: { label: "Production handovers", perm: ["production.read"], href: () => "/production/handovers" },
  QUALITY: { label: "Quality inspections", perm: ["quality.read"], href: () => "/quality/inspections" },
  DISPATCH: { label: "Dispatch desk", perm: ["dispatch.read"], href: () => "/dispatch/desk" },
  INVOICE: { label: "Sales invoices", perm: ["accounts.read"], href: () => "/accounts/sales-invoices" },
  PAYMENT: { label: "Receivables", perm: ["accounts.read"], href: () => "/accounts/receivables" },
  CLOSED: { label: "Sales order", perm: ["sales.read"], href: (id) => `/sales/orders/${id}` },
};
const VERDICT_TONE = { PASS: "ok", FAIL: "alert", PARTIAL: "warn", PENDING: "neutral" };
const PAY = { NOT_DUE: ["Not invoiced yet", "neutral"], DUE: ["Payment due", "info"], PART_PAID: ["Part paid", "info"], OVERDUE: ["Overdue", "alert"], PAID: ["Paid", "ok"] };
const INV = { NOT_INVOICED: ["Not invoiced", "neutral"], PARTLY_INVOICED: ["Partly invoiced", "info"], INVOICED: ["Invoiced", "ok"] };
const pctText = (v) => (v == null ? "—" : `${fmtNum(v, 1)}%`);
const FileLink = ({ f }) => (f?.url ? <a href={f.url} target="_blank" rel="noreferrer">{f.name}</a> : <span>{f?.name || "—"}</span>);

export default function ControlTower() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: t, loading, error } = useResource(`/o2c/orders/${id}/tower`, null, { live: ["SalesOrder", "WorkOrder", "Shipment", "SalesInvoice", "Inspection", "CustomerReceipt"] });

  if (loading && !t) return <Skeleton height={360} />;
  if (error && !t) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This order could not be loaded."}</div>;
  if (!t) return null;
  const { order, current, design, production, quality, dispatch, finance, profitability } = t;
  const desk = DESK[current.journey];

  return (
    <>
      <PageHeader eyebrow={<Link to="/o2c" className="dsk-back"><ArrowLeft size={13} /> SO control tower</Link>}
        title={<>{order.number}<span className="o2c-head-pills"><StatusPill value={words(order.status)} />{!t.enforced && <StatusPill value="Confirmed before go-live — tracked" tone="neutral" />}</span></>}
        subtitle={`${order.customer?.name || ""}${order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""} · ${fmtMoney(order.grandTotal)} · ${fmtDate(order.date)}`}
        actions={can("sales.read") ? <Link className="btn" to={`/sales/orders/${order._id}`}>Open the sales order</Link> : null} />

      <div className="twr-now" role="status">
        <span className="twr-now__stage">{current.label}</span>
        <StatusPill value={words(current.status)} tone={current.status === "ATTENTION" ? "alert" : current.status === "DONE" ? "ok" : "info"} />
        <span className="twr-muted">With {current.department}{current.person ? ` — ${current.person}` : ""}</span>
        <span className="twr-muted twr-small"><span className="o2c-code">{current.code}</span> {current.step}{current.summary ? ` — ${current.summary}` : ""}</span>
        {desk && can(...desk.perm) && current.journey !== "CLOSED" && (
          <Link className="btn btn--sm twr-now__go" to={desk.href(order._id)}>Open the {desk.label.toLowerCase()} <ArrowRight size={13} aria-hidden="true" /></Link>
        )}
      </div>

      {current.journey !== "CLOSED" && <OrderNextStep orderId={order._id} />}
      <PanelOrderCard orderId={order._id} />

      <JourneyStepper journey={t.journey} current={current.journey} />

      {t.attention.length > 0 && (
        <div className="o2c-note" role="note"><b>Needs attention:</b> {t.attention.map((a) => `${a.code} ${a.name}${a.summary ? ` (${a.summary})` : ""}`).join(" · ")}</div>
      )}

      <div className="twr-grid">
        <Panel title="Sales order">
          <Facts rows={[
            ["Customer", order.customer?.name], ["Customer PO", order.customerPoNumber ? `${order.customerPoNumber}${order.customerPoDate ? ` · ${fmtDate(order.customerPoDate)}` : ""}` : null],
            ["Order date", fmtDate(order.date)], ["Delivery date", order.deliveryDate ? fmtDate(order.deliveryDate) : null],
            ["Order value (with GST)", fmtMoney(order.grandTotal)], ["Taxable value", fmtMoney(order.taxableValue)],
            ["Sales owner", order.owner], ["Confirmed", order.confirmedAt ? fmtDate(order.confirmedAt) : "Not yet"],
          ]} />
          {order.lines?.length > 0 && <>
            <div className="twr-sub">Lines</div>
            <ul className="twr-history">{order.lines.slice(0, 12).map((l, i) => <li key={i}>{l.item} <span className="twr-muted">× {fmtNum(l.quantity, 0)}</span></li>)}
              {order.lines.length > 12 && <li className="twr-muted">… and {order.lines.length - 12} more line(s) — every line on the panels board or the order folder</li>}</ul>
          </>}
        </Panel>

        <Panel title="Design">
          <Facts rows={[
            ["Received from Sales", design.handover ? `${fmtDate(design.handover.at)} · ${design.handover.byName || "—"}` : null],
            ["Acknowledged", design.handover?.acknowledgedAt ? `${fmtDate(design.handover.acknowledgedAt)} · ${design.handover.acknowledgedByName || "—"}` : design.handover ? "Not yet" : null],
            ["Technical review", design.technicalReview ? `${design.technicalReview.status === "CLEARED" ? "Complete" : "Clarification needed"} · ${design.technicalReview.byName || "—"}` : null],
            ["Cost status", words(design.costingStatus)],
            ["Engineering frozen", design.freeze ? `${fmtDate(design.freeze.at)} · ${design.freeze.byName || "—"}` : null],
            ["Handed to Production", design.productionHandover ? `${fmtDate(design.productionHandover.at)} · ${design.productionHandover.byName || "—"}` : null],
          ]} />
          <div className="twr-sub">Design no., BOM and drawings</div>
          {!design.workOrders.length ? <p className="twr-empty">No work order on the order yet.</p> : (
            <table className="twr-table">
              <thead><tr><th>Work order</th><th>Design no. / rev</th><th>BOM no. / rev</th><th>Drawings</th></tr></thead>
              <tbody>{design.workOrders.map((w) => (
                <tr key={w.workOrder._id}>
                  <td data-label="Work order"><b>{w.workOrder.number}</b><div className="twr-muted twr-small">{w.item?.name}</div></td>
                  <td data-label="Design no. / rev">{w.designNo || "—"}{w.revision ? <div className="twr-small">{w.revision.revisionNo} <span className="twr-muted">{words(w.revision.status)}</span></div> : null}</td>
                  <td data-label="BOM no. / rev">{w.bom ? <>{w.bom.number}<div className="twr-small">v{w.bom.version} <span className="twr-muted">{words(w.bom.status)}</span></div></> : "—"}</td>
                  <td data-label="Drawings">{w.drawings.length ? <div className="twr-links">{w.drawings.map((f, i) => <FileLink key={i} f={f} />)}</div> : "—"}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {t.sees.designCost && (
            <>
              <div className="twr-sub">Design finalised cost</div>
              {design.finalizedCost ? (
                <Facts rows={[
                  ["Cost", fmtMoney(design.finalizedCost.totalCost)],
                  ["Order value (before GST)", fmtMoney(design.finalizedCost.orderValue)],
                  ["Margin", `${fmtMoney(design.finalizedCost.margin)} · ${pctText(design.finalizedCost.marginPct)}`],
                  ["Status", design.finalizedCost.basis === "APPROVED" ? `Approved by ${design.finalizedCost.decidedByName || "—"} ${fmtDate(design.finalizedCost.decidedAt)}` : `Round ${design.finalizedCost.round} awaiting management`],
                ]} />
              ) : <p className="twr-empty">Design has not finalised the cost yet.</p>}
            </>
          )}
        </Panel>

        <Panel title="Production">
          {production.planning && <p className="twr-muted twr-small" style={{ marginTop: 0 }}>Planned {fmtDate(production.planning.at)} by {production.planning.byName || "—"}</p>}
          {!production.workOrders.length ? <p className="twr-empty">No work order yet.</p> : (
            <table className="twr-table">
              <thead><tr><th>WO</th><th>Shop floor</th><th className="num">Built</th><th>Status</th><th>Plan</th></tr></thead>
              <tbody>{production.workOrders.map((w) => (
                <tr key={w._id}>
                  <td data-label="WO"><b>{w.number}</b><div className="twr-muted twr-small">{w.item?.name}</div></td>
                  <td data-label="Shop floor">{w.shopfloor}</td>
                  <td data-label="Built" className="num">{fmtNum(w.producedQty, 0)} / {fmtNum(w.quantity, 0)}</td>
                  <td data-label="Status">{words(w.productionStage)}<div className="twr-muted twr-small">{words(w.status)}{w.sentToQualityAt ? ` · to Quality ${fmtDate(w.sentToQualityAt)}` : ""}</div></td>
                  <td data-label="Plan" className="twr-small">{w.plannedStart ? `${fmtDate(w.plannedStart)} → ${fmtDate(w.plannedEnd)}` : "—"}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Panel>

        <Panel title="Quality">
          <div className="twr-sub">PDI and test reports</div>
          {!quality.pdiReports.length ? <p className="twr-empty">No PDI report uploaded yet.</p> : (
            <ul className="o2c-list">{quality.pdiReports.map((r, i) => (
              <li key={i}><div className="o2c-list__head"><b>{words(r.type).toUpperCase() === "PDI" ? "PDI" : words(r.type)}</b>{r.number && <span className="twr-small">No. {r.number}</span>}<span className="twr-muted twr-small">{r.inspection}{r.workOrder ? ` · ${r.workOrder}` : ""} · {fmtDate(r.issuedAt)}</span></div>
                {r.file && <div className="twr-links"><FileLink f={r.file} /></div>}</li>
            ))}</ul>
          )}
          <div className="twr-sub">Inspections</div>
          {!quality.inspections.length ? <p className="twr-empty">No inspection on the order's work orders yet.</p> : (
            <table className="twr-table">
              <thead><tr><th>Inspection</th><th>Stage</th><th>Result</th><th>Date</th></tr></thead>
              <tbody>{quality.inspections.map((i) => (
                <tr key={i._id}>
                  <td data-label="Inspection"><b>{i.number}</b><div className="twr-muted twr-small">{i.workOrder}</div></td>
                  <td data-label="Stage">{words(i.stage)}</td>
                  <td data-label="Result"><StatusPill value={words(i.verdict)} tone={VERDICT_TONE[i.verdict] || "neutral"} /></td>
                  <td data-label="Date" className="twr-small">{fmtDate(i.at)}{i.inspector ? ` · ${i.inspector}` : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {quality.openRework.length > 0 && <p className="o2c-note">Rework open: {quality.openRework.map((r) => `${r.number} (${words(r.status)})`).join(", ")}</p>}
        </Panel>

        <Panel title="Dispatch">
          {!dispatch.shipments.length ? <p className="twr-empty">Nothing dispatched yet.</p> : dispatch.shipments.map((s) => (
            <div key={s._id} style={{ marginBottom: 12 }}>
              <div className="o2c-list__head"><b>{s.number}</b><StatusPill value={words(s.status)} tone={["POSTED", "COMPLETED"].includes(s.status) ? "ok" : "info"} /><span className="twr-muted twr-small">{fmtNum(s.quantity, 0)} unit(s){s.deliveredAt ? ` · delivered ${fmtDate(s.deliveredAt)}` : s.gateOutAt ? ` · left ${fmtDate(s.gateOutAt)}` : ""}</span></div>
              <Facts rows={[
                ["Packing list", s.packingListNo ? `${s.packingListNo}${s.packages ? ` · ${s.packages} package(s)` : ""}` : null],
                ["Delivery challan", s.challanNumber], ["Gate pass", s.gatePass],
                ["Transporter", s.transporter], ["Vehicle", s.vehicleNumber],
                ["LR / GR", s.lrNumber ? `${s.lrNumber}${s.lrDate ? ` · ${fmtDate(s.lrDate)}` : ""}` : null],
                ["E-way bill", s.ewayBillNumber || (s.ewayExemptReason ? `Exempt — ${s.ewayExemptReason}` : null)],
                ["Invoice", s.invoiceNumber],
              ]} />
              {s.documents.length > 0 && <div className="twr-links" style={{ marginTop: 6 }}>{s.documents.map((d, i) => <span key={i}><span className="twr-muted">{words(d.kind)}:</span> <FileLink f={d} /></span>)}</div>}
            </div>
          ))}
        </Panel>

        <Panel title="Invoice and payment">
          <div className="o2c-list__head" style={{ marginBottom: 8 }}>
            <StatusPill value={INV[finance.invoiceStatus]?.[0] || words(finance.invoiceStatus)} tone={INV[finance.invoiceStatus]?.[1]} />
            <StatusPill value={PAY[finance.paymentStatus]?.[0] || words(finance.paymentStatus)} tone={PAY[finance.paymentStatus]?.[1]} />
          </div>
          <Facts rows={[["Invoiced", fmtMoney(finance.totals.invoiced)], ["Received", fmtMoney(finance.totals.received)], ["Outstanding", fmtMoney(finance.totals.outstanding)], ["Overdue", finance.totals.overdue ? fmtMoney(finance.totals.overdue) : null]]} />
          {finance.invoices.length > 0 && (
            <table className="twr-table" style={{ marginTop: 8 }}>
              <thead><tr><th>Invoice</th><th className="num">Total</th><th className="num">Balance</th><th>Due</th></tr></thead>
              <tbody>{finance.invoices.map((i) => (
                <tr key={i._id}>
                  <td data-label="Invoice"><b>{i.number}</b><div className="twr-muted twr-small">{fmtDate(i.date)} · {words(i.status)}</div></td>
                  <td data-label="Total" className="num">{fmtMoney(i.total)}</td>
                  <td data-label="Balance" className="num">{fmtMoney(i.outstanding)}</td>
                  <td data-label="Due" className="twr-small">{fmtDate(i.dueDate)}{i.overdue ? " · overdue" : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {finance.receipts.length > 0 && <p className="twr-muted twr-small">Receipts: {finance.receipts.map((r) => `${r.number} ${fmtMoney(r.amount)}`).join(" · ")}</p>}
        </Panel>

        <Panel title="Cost and margin">
          {!t.sees.profit ? <p className="twr-empty"><Lock size={13} style={{ verticalAlign: -2 }} /> Cost and margin are shown to Finance and management.</p> : !profitability ? <p className="twr-empty">Not available for this order.</p> : (
            <>
              <ul className="twr-money">
                <li><div className="twr-money__label">Revenue</div><div className="twr-money__value">{fmtMoney(profitability.revenue)}</div><div className="twr-money__note">{profitability.revenueBasis === "INVOICED" ? "as invoiced, before GST" : "order value, before GST"}</div></li>
                <li><div className="twr-money__label">Design finalised cost</div><div className="twr-money__value">{profitability.designCost != null ? fmtMoney(profitability.designCost) : "—"}</div><div className="twr-money__note">{profitability.designBasis === "APPROVED" ? "approved baseline" : profitability.designBasis === "AWAITING_APPROVAL" ? "awaiting approval — not a baseline yet" : "not finalised yet"}</div></li>
                <li><div className="twr-money__label">Actual cost{profitability.costComplete ? "" : " to date"}</div><div className="twr-money__value">{profitability.costStarted ? fmtMoney(profitability.actualCost) : "—"}</div><div className="twr-money__note">material issued + labour booked</div></li>
                <li className={profitability.costVariance > 0 ? "is-bad" : profitability.costVariance < 0 ? "is-good" : ""}><div className="twr-money__label">Cost variance</div><div className="twr-money__value">{profitability.costVariance != null ? `${profitability.costVariance > 0 ? "+" : ""}${fmtMoney(profitability.costVariance)}` : "—"}</div><div className="twr-money__note">{profitability.costVariancePct != null ? `${profitability.costVariance > 0 ? "over" : "under"} the design cost by ${pctText(Math.abs(profitability.costVariancePct))}` : "after cost is booked against an approved baseline"}</div></li>
                <li className={profitability.actualProfit != null && profitability.actualProfit < 0 ? "is-bad" : ""}><div className="twr-money__label">Actual profit{profitability.costComplete ? "" : " to date"}</div><div className="twr-money__value">{profitability.actualProfit != null ? fmtMoney(profitability.actualProfit) : "—"}</div><div className="twr-money__note">expected {profitability.expectedProfit != null ? fmtMoney(profitability.expectedProfit) : "—"}</div></li>
                <li><div className="twr-money__label">Margin</div><div className="twr-money__value">{pctText(profitability.marginPct)}</div><div className="twr-money__note">expected {pctText(profitability.expectedMarginPct)}</div></li>
              </ul>
              {!profitability.costComplete && profitability.costStarted && <p className="twr-muted twr-small">Production is not finished: the actual cost and profit are to date.</p>}
            </>
          )}
        </Panel>

        <Panel title="Documents">
          {!t.documents.length ? <p className="twr-empty">No documents yet.</p> : (
            <ul className="twr-history">{t.documents.map((d, i) => (
              <li key={i}>
                <span className="twr-muted">{d.group} · {DOC_SHORT[d.kind] || words(d.kind)}:</span>{" "}
                {d.businessDocument ? <button type="button" className="btn btn--ghost btn--sm" onClick={() => openDocument(d.businessDocument).catch(() => {})}>{d.name} <ExternalLink size={12} aria-hidden="true" /></button> : <FileLink f={d} />}
                {d.reference ? <span className="twr-muted twr-small"> · {d.reference}</span> : null}
                {d.approval ? <span className="twr-muted twr-small"> · {words(d.approval)}</span> : null}
              </li>
            ))}</ul>
          )}
        </Panel>

        <Panel title="Every step (O2C-101 … 707)">
          <details>
            <summary className="twr-small" style={{ cursor: "pointer" }}>Show the {t.steps.length} detailed steps and the documents behind them</summary>
            <ol className="twr-steps">{t.steps.map((s) => (
              <li key={s.code} className={s.code === current.code ? "is-current" : undefined}>
                <span className="o2c-code">{s.code}</span>
                <span>{s.name}<Answer answer={s.answer} /> <span className="twr-muted twr-small">{s.department}</span></span>
                <StageStatus status={s.status} />
                {(s.summary || s.by || s.at) && <span className="twr-steps__summary">{s.summary}{s.by ? ` · ${s.by}` : ""}{s.at ? ` · ${fmtDateTime(s.at)}` : ""}</span>}
                {(s.evidence || []).length > 0 && <span className="twr-steps__summary twr-links">{s.evidence.map((e) => <Link key={`${e.href}${e.label}`} to={e.href} title={e.kind}>{e.label}</Link>)}</span>}
              </li>
            ))}</ol>
          </details>
        </Panel>

        <Panel title="Status history">
          {!t.history.length ? <p className="twr-empty">No events recorded on the order's workflow yet.</p> : (
            <ol className="twr-history">{t.history.map((h, i) => (
              <li key={i}><span className="o2c-code">{h.code}</span> {h.event}{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>
            ))}</ol>
          )}
        </Panel>
      </div>
    </>
  );
}
