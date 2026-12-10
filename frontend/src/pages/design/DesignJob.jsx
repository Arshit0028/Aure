import { useState, useRef, lazy, Suspense } from "react";
import {designNextStep} from "../../lib/designNextStep.js";
import "../../styles/focused-workspace.css";
import "../../styles/design-workspace.css";
const InlineEngineering=lazy(()=>import("../workflow/WorkOrderEngineering.jsx"));
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, CircleAlert, RadioTower, ExternalLink } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { ChecklistDialog, TextDialog, useRunner, words } from "../o2c/common.jsx";
import { Facts } from "../o2c/journey.jsx";
import OrderDocuments from "../o2c/OrderDocuments.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import DocumentExchange from "../../components/DocumentExchange.jsx";
import { RaiseClarificationDialog, CloseClarificationDialog, CostingDialog, DecisionDialog, roundLabel } from "../o2c/dialogs.jsx";
import { DesignWorkPanel } from "./designWork.jsx";
import "../../styles/inquiry.css";
import "../../styles/o2c.css";
import "../../styles/tower.css";

/**
 * One sales order in Design (/design/orders/:id) — the design department's own record of the job:
 *
 *   SO received from Sales → technical review → BOM → drawings → finalise the SO cost →
 *   management approval → freeze → handover to Production
 *
 * Every action posts to /api/design/orders/:id/… and the server enforces the gate of each step.
 * The cost Design finalises and management approves is the baseline Finance measures the order's
 * actual cost and profit against.
 */
const FLOW = [
  ["RECEIVED", "Received"], ["REVIEW", "Technical review"], ["BOM", "BOM"], ["DRAWINGS", "Drawings"],
  ["COSTING", "Finalise cost"], ["APPROVAL", "Approval"], ["FREEZE", "Freeze"], ["HANDOVER", "Hand over"],
];

/* Which section of the page each step's work is in (the panels below), and a word for each state. */
const SECTION_OF = { RECEIVED: "received", REVIEW: "review", BOM: "engineering", DRAWINGS: "engineering", COSTING: "costing", APPROVAL: "costing", FREEZE: "handover", HANDOVER: "handover" };
const STATE_WORD = { DONE: "Done", IN_PROGRESS: "In progress", ATTENTION: "Needs attention", WAITING: "To do" };

function flowStatus(d) {
  const lc = d.lifecycle || {};
  const st = Object.fromEntries((d.stages || []).map((s) => [s.code, s.status]));
  const done = (c) => ["DONE", "NOT_TAKEN", "NOT_APPLICABLE"].includes(st[c]);
  return {
    RECEIVED: lc.designHandover?.acknowledgedAt || !d.enforced ? "DONE" : lc.designHandover?.at ? "IN_PROGRESS" : "WAITING",
    REVIEW: done("O2C-202") ? "DONE" : st["O2C-202"] === "ATTENTION" || st["O2C-203"] === "ATTENTION" ? "ATTENTION" : "WAITING",
    BOM: done("O2C-206") ? "DONE" : st["O2C-206"] === "IN_PROGRESS" ? "IN_PROGRESS" : "WAITING",
    DRAWINGS: done("O2C-205") ? "DONE" : st["O2C-205"] === "IN_PROGRESS" ? "IN_PROGRESS" : "WAITING",
    COSTING: done("O2C-303") ? "DONE" : st["O2C-301"] === "IN_PROGRESS" || st["O2C-305"] === "IN_PROGRESS" ? "IN_PROGRESS" : "WAITING",
    APPROVAL: lc.costing?.status === "APPROVED" ? "DONE" : lc.costing?.status === "REJECTED" ? "ATTENTION" : lc.costing?.status === "SUBMITTED" ? "IN_PROGRESS" : "WAITING",
    FREEZE: lc.freeze?.at ? "DONE" : "WAITING",
    HANDOVER: lc.productionHandover?.at ? "DONE" : "WAITING",
  };
}

export default function DesignJob({orderId,embedded=false}={}) {
  const params=useParams();const id=orderId||params.id;
  const root=useRef(null);
  const [openEngineering,setOpenEngineering]=useState(null);
  const { can } = useAuth();
  const { data: d, loading, error, reload } = useResource(`/design/orders/${id}`, null, { live: ["SalesOrder", "WorkOrder"] });
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(reload);

  if (loading && !d) return <Skeleton height={360} />;
  if (error) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This design job could not be loaded."}</div>;
  if (!d) return null;

  const lc = d.lifecycle || {};
  const { order, design } = d;
  const base = `/design/orders/${id}`;
  const act = (url, body, notify) => run(() => post(url, body, { notify }), { close: () => setDlg(null) });
  const closed = ["CLOSED", "CANCELLED"].includes(order.status) || ["CLOSED", "SHORT_CLOSED"].includes(lc.closure?.status);
  const costing = lc.costing?.status || "NOT_SUBMITTED";
  const frozen = Boolean(lc.freeze?.at);
  const handedOver = Boolean(lc.productionHandover?.at);
  const rounds = lc.costing?.rounds || [];
  const lastRound = rounds.at(-1);
  const tech = (lc.clarifications || []).filter((c) => c.type === "TECHNICAL");
  const flow = flowStatus(d);
  const step = d.step === "NEW" ? "RECEIVED" : d.step;
  const mayDesign = can("design.update") && !closed;
  const tr = lc.technicalReview || {};
  const work = d.work || {};
  const wcan = work.can || {};
  const next=designNextStep(d.step);
  const jumpTo=(section)=>{const el=root.current?.querySelector(`[data-design-section="${section}"]`);if(el){el.scrollIntoView({block:"start",behavior:"smooth"});el.focus({preventScroll:true});}};
  const jump=()=>jumpTo(next.section);
  const at=FLOW.findIndex(([k])=>k===step);
  const approvedDocs = (work.approval?.documents || []).filter((x) => x.status === "APPROVED" && ["DRAWING", "GTP"].includes(x.docType));

  return (
    <>
      {!embedded&&<PageHeader eyebrow={<Link to="/design/workspace?view=orders" className="dsk-back"><ArrowLeft size={13} /> Design desk</Link>}
        title={<>{order.number}<span className="o2c-head-pills"><StatusPill value={(FLOW.find(([k]) => k === step)?.[1]) || words(d.step)} tone={d.attention.length ? "alert" : d.step === "DONE" ? "ok" : "info"} />{!d.enforced && <StatusPill value="Confirmed before go-live" tone="neutral" />}</span></>}
        subtitle={`${order.customer?.name || ""}${order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""}${order.deliveryDate ? ` · delivery ${fmtDate(order.deliveryDate)}` : ""}`}
        actions={<Link className="btn" to={`/o2c/orders/${id}`}><RadioTower size={14} aria-hidden="true" /> SO control tower</Link>} />}
      {/* Round 124: where the order is, always in view — the eight steps with what is done, the current
          one, and what is still to come (it was a collapsed list). A step scrolls to its section below. */}
      <section className="dz-now" aria-label="Where this order is in Design">
        <div className="dz-now__row">
          <div>
            <div className="dz-now__eyebrow">{at >= 0 ? `Current step · ${at + 1} of ${FLOW.length}` : "Current step"}</div>
            <h3>{next.label}</h3>
            <p>{embedded ? order.number + " · " : ""}{d.step === "DONE" ? "Review the completed order." : "Complete the permitted action below; existing approvals and release gates still apply."}</p>
          </div>
          <button type="button" className="btn btn--primary" onClick={jump}>Go to this step ↓</button>
        </div>
        <ol className="dz-steps" aria-label="Design steps">
          {FLOW.map(([k, label], i) => (
            <li key={k} className={`dz-step is-${flow[k]}${k === step ? " is-current" : ""}`} aria-current={k === step ? "step" : undefined}>
              <button type="button" className="dz-step__btn" onClick={() => jumpTo(SECTION_OF[k])} title={`Go to: ${label}`}>
                <span className="dz-step__dot" aria-hidden="true">{flow[k] === "DONE" ? "✓" : i + 1}</span>
                <span className="dz-step__label">{label}</span>
                <span className="dz-step__state">{k === step && flow[k] !== "ATTENTION" ? "Now" : STATE_WORD[flow[k]] || ""}</span>
              </button>
            </li>
          ))}
        </ol>
      </section>
      {work.directForward && <div className="o2c-note" role="note"><b>Forwarded straight to Production by {work.directForward.byName}</b> ({fmtDate(work.directForward.at)}): {work.directForward.reason}</div>}
      {d.attention.length > 0 && <div className="o2c-note" role="note"><b>Needs attention:</b> {d.attention.map((a) => `${a.name}${a.summary ? ` (${a.summary})` : ""}`).join(" · ")}</div>}

      <div className="twr-grid design-job-grid" ref={root} data-current={next.section}>
        {/* 1. Received from Sales */}
        <section tabIndex={-1} data-design-section="received"><Panel title="1 · Received from Sales">
          <Facts rows={[
            ["Handed over", lc.designHandover?.at ? `${fmtDate(lc.designHandover.at)} · ${lc.designHandover.byName || "—"}` : d.enforced ? "Not yet — Sales hands it over from the sales order" : "Confirmed before go-live"],
            ["Note from Sales", lc.designHandover?.note],
            ["Received in Design", lc.designHandover?.acknowledgedAt ? `${fmtDate(lc.designHandover.acknowledgedAt)} · ${lc.designHandover.acknowledgedByName}` : lc.designHandover?.at ? "Not yet" : null],
            ["Order value (with GST)", fmtMoney(order.grandTotal)],
          ]} />
          {mayDesign && lc.designHandover?.at && !lc.designHandover.acknowledgedAt && (
            <div className="twr-card__actions" style={{ marginTop: 10 }}><button className="btn btn--primary" disabled={busy} onClick={() => act(`${base}/acknowledge`, {}, "Order received in Design")}>Receive the order</button></div>
          )}
        </Panel></section>

        <DesignWorkPanel kind="order" id={id} work={work} approval={work.approval} can={wcan} busy={busy} run={run}
          urls={{ assign: `${base}/assign`, start: `${base}/start`, send: `${base}/send-for-approval`, decide: `/sales/order-flow/${id}/customer-decision`, waive: `${base}/waive` }}
          extra={wcan.directForward && !closed && !lc.productionHandover?.at && order.status !== "DRAFT" ? <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "note", url: `${base}/direct-forward`, title: "Forward straight to Production", label: "Why Design is skipped", min: 10, field: "reason", danger: true, notify: "Forwarded to Production", intro: "For when Design is not available. The order goes to Production now with the documents on file; the costing approval and the freeze are taken as management's decision. Planning and each work order's own BOM and drawing checks still apply. Kept on the order, in its history and the audit log." })}>Forward to Production…</button> : null} />

        <OrderDocuments docs={d.documents} orderId={can("sales.read") ? order._id : null} handedOver={lc.designHandover} title="Customer PO, GTP, drawings and specifications" />
        {can("design.update") && <BusinessDocuments entityType="SalesOrder" entityId={id} title="Design documents for the customer (drawings, GTP, datasheets)" onChanged={reload} />}
        <DocumentExchange entityType="SalesOrder" entityId={id} side="DESIGN" />

        {/* 2. Technical review */}
        <section tabIndex={-1} data-design-section="review"><Panel title="2 · Technical review of the PO and specification">
          {tr.round ? (
            <>
              <p style={{ marginTop: 0 }}><StatusPill value={tr.status === "CLEARED" ? "Technical inputs complete" : "Clarification needed"} tone={tr.status === "CLEARED" ? "ok" : "warn"} /> <span className="twr-muted twr-small">Round {tr.round} · {tr.byName || "—"} · {fmtDate(tr.at)}</span></p>
              {(tr.checklist || []).filter((c) => c.result === "NOT_OK").map((c) => <div key={c.key} className="twr-small" style={{ color: "var(--color-amber-700, #b45309)" }}>Not OK: {c.label || c.key}{c.remark ? ` — ${c.remark}` : ""}</div>)}
            </>
          ) : <p className="twr-empty">{d.enforced ? "Not reviewed yet." : "Not recorded (confirmed before go-live)."}</p>}
          {tech.length > 0 && (
            <>
              <div className="twr-sub">Technical clarifications</div>
              <ul className="o2c-list">{tech.map((c) => (
                <li key={c._id}>
                  <div className="o2c-list__head"><b>{c.number} · {c.subject}</b><StatusPill value={words(c.status)} tone={c.status === "CLOSED" ? "ok" : c.status === "WITHDRAWN" ? "neutral" : "signal"} /></div>
                  <div className="twr-small" style={{ whiteSpace: "pre-wrap" }}>{c.question}</div>
                  {c.response && <div className="twr-small o2c-ok">Customer's answer: {c.response}</div>}
                  <div className="twr-muted twr-small">Raised {fmtDate(c.raisedAt)} by {c.raisedByName || "—"}{c.sentAt ? ` · Sales sent it ${fmtDate(c.sentAt)}` : " · Sales sends it to the customer"}</div>
                  {mayDesign && ["OPEN", "SENT", "ANSWERED"].includes(c.status) && <div className="twr-card__actions" style={{ marginTop: 6 }}><button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setDlg({ k: "closeClar", c })}>{c.status === "ANSWERED" ? "Close" : "Withdraw"}</button></div>}
                </li>
              ))}</ul>
            </>
          )}
          {mayDesign && !frozen && costing !== "APPROVED" && (
            <div className="twr-card__actions" style={{ marginTop: 10 }}>
              <button className={`btn${tr.status !== "CLEARED" ? " btn--primary" : ""}`} disabled={busy} onClick={() => setDlg({ k: "technical" })}>{tr.round ? "Review again" : "Record the technical review"}</button>
              <button className="btn" disabled={busy} onClick={() => setDlg({ k: "raise" })}>Raise a technical clarification</button>
            </div>
          )}
        </Panel></section>

        {/* 3 + 4. BOM and drawings, per work order */}
        <section tabIndex={-1} data-design-section="engineering"><Panel title="3 · BOM and 4 · drawings">
          {!design.workOrders.length ? <p className="twr-empty">No work order on the order yet — they are opened when the order is confirmed.</p> : (
            <table className="twr-table">
              <thead><tr><th>Work order</th><th>BOM no. / version</th><th>Design no. / revision</th><th>Drawings</th><th /></tr></thead>
              <tbody>{design.workOrders.map((w) => (
                <tr key={w.workOrder._id}>
                  <td data-label="Work order"><b>{w.workOrder.number}</b><div className="twr-muted twr-small">{w.item?.name}</div>{w.package && <Link className="twr-small mono" to={`/engineering/packages/${w.package._id}`} title="Order package: BOM & Design package + WO package">{w.package.ref}</Link>}</td>
                  <td data-label="BOM no. / version">{w.bom ? <>{w.bom.number}<div className="twr-small">v{w.bom.version} · <span className="twr-muted">{words(w.bom.status)}</span></div></> : <span className="twr-muted">Not attached</span>}</td>
                  <td data-label="Design no. / revision">{w.designNo || "—"}{w.designNo && <span className="twr-muted twr-small">{w.designForOrder ? " · this order's" : " · library"}</span>}{w.revision ? <div className="twr-small">{w.revision.revisionNo} · <span className="twr-muted">{words(w.revision.status)}</span></div> : null}</td>
                  <td data-label="Drawings">{w.drawings.length ? <div className="twr-links">{w.drawings.map((f, i) => (f.url ? <a key={i} href={f.url} target="_blank" rel="noreferrer">{f.name}</a> : <span key={i}>{f.name}</span>))}</div> : <span className="twr-muted">None</span>}</td>
                  <td data-label="">
                    <div className="dw-release">
                      {(can("design.read") || can("production.read")) && <button type="button" className="btn btn--sm" aria-expanded={openEngineering===w.workOrder._id} onClick={()=>setOpenEngineering(v=>v===w.workOrder._id?null:w.workOrder._id)}>{openEngineering===w.workOrder._id?"Close engineering":"BOM & drawing"}</button>}
                      {mayDesign && wcan.work && !frozen && approvedDocs.length > 0 && <button className="btn btn--sm" disabled={busy} title={`Raises ${w.workOrder.number}'s drawing revision from ${approvedDocs.length} customer-approved document(s) — no second upload; it is approved as usual`} onClick={() => run(() => post(`${base}/work-orders/${w.workOrder._id}/drawings-from-documents`, {}, { notify: "Customer-approved drawings sent for the work order's drawing approval" }))}>Use customer-approved drawings</button>}
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {openEngineering&&design.workOrders.some(w=>w.workOrder._id===openEngineering)&&<div className="focus-inline"><Suspense fallback={<Skeleton height={240}/>}><InlineEngineering key={openEngineering} workOrderId={openEngineering} onChanged={reload}/></Suspense></div>}
          <p className="twr-muted twr-small">The existing BOM and drawing approvals are unchanged. Dedicated revision editors remain available when needed.</p>
        </Panel></section>

        {/* 5 + 6. Finalise the SO cost, management approval */}
        <section tabIndex={-1} data-design-section="costing"><Panel title="5 · Finalise the SO cost and 6 · approval">
          {d.sees.designCost && design.finalizedCost && (
            <Facts rows={[
              ["Design finalised cost", fmtMoney(design.finalizedCost.totalCost)],
              ["Order value (before GST)", fmtMoney(design.finalizedCost.orderValue)],
              ["Margin", `${fmtMoney(design.finalizedCost.margin)} · ${fmtNum(design.finalizedCost.marginPct, 1)}%`],
              ["Status", design.finalizedCost.basis === "APPROVED" ? `Approved by ${design.finalizedCost.decidedByName || "—"} ${fmtDate(design.finalizedCost.decidedAt)} — the baseline Finance measures against` : `Round ${design.finalizedCost.round} with management`],
            ]} />
          )}
          {!rounds.length && <p className="twr-empty">Not submitted yet. Finalise each work order's cost sheet, then submit the order's cost and margin to management.</p>}
          {rounds.length > 0 && (
            <>
              <div className="twr-sub">Rounds</div>
              <ul className="o2c-list">{[...rounds].reverse().map((r) => (
                <li key={r.round}>
                  <div className="o2c-list__head"><b>{roundLabel(r)}</b><StatusPill value={words(r.status)} tone={r.status === "APPROVED" ? "ok" : r.status === "REJECTED" ? "alert" : r.status === "SUBMITTED" ? "signal" : "neutral"} /></div>
                  {d.sees.designCost && <div className="twr-small">Value {fmtMoney(r.orderValue)} · cost {fmtMoney(r.totalCost)} · margin {fmtNum(r.marginPct, 2)}%{r.belowMinimum ? " (below minimum)" : ""}</div>}
                  <div className="twr-muted twr-small">Submitted {fmtDate(r.submittedAt)} by {r.submittedByName || "—"}{r.decisionNote ? ` · “${r.decisionNote}”` : ""}{r.nextStep ? ` · next: ${words(r.nextStep)}` : ""}</div>
                </li>
              ))}</ul>
            </>
          )}
          <div className="twr-links" style={{ marginTop: 8 }}>{design.workOrders.map((w) => can("costing.read", "costing.update", "design.update") && <Link key={w.workOrder._id} to={`/costing/work-orders/${w.workOrder._id}`}>{w.workOrder.number} cost sheet</Link>)}</div>
          <div className="twr-card__actions" style={{ marginTop: 10 }}>
            {can("costing.update", "design.update") && !closed && ["NOT_SUBMITTED", "REJECTED"].includes(costing) && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "costing" })}>Finalise the cost and submit for approval</button>}
            {can("approvals.approve") && !closed && costing === "SUBMITTED" && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "decide" })}>Approve or send back</button>}
          </div>
        </Panel></section>

        {/* 7 + 8. Freeze, hand over to Production */}
        <section tabIndex={-1} data-design-section="handover"><Panel title="7 · Freeze and 8 · hand over to Production">
          <Facts rows={[
            ["Engineering frozen", frozen ? `${fmtDate(lc.freeze.at)} · ${lc.freeze.byName || "—"}` : costing === "APPROVED" ? "Not yet" : "After the cost is approved"],
            ["Frozen revisions", frozen ? (lc.freeze.workOrders || []).map((w) => `${w.number} BOM v${w.bomVersion ?? "—"} / ${w.designRevisionNo || "—"}`).join(", ") : null],
            ["Handed to Production", handedOver ? `${fmtDate(lc.productionHandover.at)} · ${lc.productionHandover.byName || "—"}` : frozen ? "Not yet" : "After the freeze"],
            ["Received by Production", lc.productionHandover?.acknowledgedAt ? `${fmtDate(lc.productionHandover.acknowledgedAt)} · ${lc.productionHandover.acknowledgedByName}` : handedOver ? "Not yet" : null],
          ]} />
          <div className="twr-card__actions" style={{ marginTop: 10 }}>
            {mayDesign && costing === "APPROVED" && !frozen && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "note", url: `${base}/freeze`, title: "Freeze drawings and BOM", label: "Note", notify: "Engineering frozen" })}>Freeze drawings and BOM</button>}
            {mayDesign && frozen && !handedOver && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "note", url: `${base}/production-handover`, title: "Hand over to Production", label: "Handover note", notify: "Handed over to Production" })}>Hand over to Production</button>}
            {frozen && can("design.approve", "approvals.approve") && !closed && <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "note", url: `${base}/reopen`, title: "Reopen frozen engineering", label: "Reason", min: 10, field: "reason", danger: true, notify: "Engineering reopened", intro: "Unfreezes the drawings and BOM, withdraws the approved cost and resets the production handover and plan. Refused once any work order has moved to production." })}>Reopen engineering…</button>}
          </div>
        </Panel></section>

        <section tabIndex={-1} data-design-section="history"><Panel title="Design history">
          {(() => {
            const rows = [...(lc.history || [])].filter((h) => /^O2C-(1(10)|2\d\d|3\d\d)$/.test(h.code || "") || ["DESIGN_HANDOVER", "TECHNICAL_REVIEW", "FREEZE", "PRODUCTION_HANDOVER"].includes(h.code)).reverse();
            return !rows.length ? <p className="twr-empty">Nothing recorded yet.</p> : (
              <ol className="twr-history">{rows.map((h, i) => <li key={i}>{h.event}{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>)}</ol>
            );
          })()}
        </Panel></section>
      </div>

      {dlg?.k === "technical" && <ChecklistDialog title="Technical review of the PO and specification" intro="Are the technical inputs complete? A point not OK — raise a technical clarification; Sales takes it to the customer."
        items={d.technicalChecklist} initial={tr.checklist} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(`${base}/technical-review`, b, "Technical review recorded")} />}
      {dlg?.k === "raise" && <RaiseClarificationDialog type="TECHNICAL" busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications`, b, "Clarification raised — Sales takes it to the customer")} />}
      {dlg?.k === "closeClar" && <CloseClarificationDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/close`, b, b.withdraw ? "Withdrawn" : "Closed")} />}
      {dlg?.k === "note" && <TextDialog title={dlg.title} intro={dlg.intro} label={dlg.label} min={dlg.min || 0} danger={dlg.danger} busy={busy} onClose={() => setDlg(null)} confirmLabel={dlg.title}
        onSubmit={(v) => act(dlg.url, { [dlg.field || "note"]: v || undefined }, dlg.notify)} />}
      {dlg?.k === "costing" && <CostingDialog soId={id} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/costing/submit`, b, "Cost submitted to management")} />}
      {dlg?.k === "decide" && <DecisionDialog round={lastRound} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/costing/decision`, b, b.decision === "APPROVE" ? "Cost approved" : "Cost sent back")} />}
    </>
  );
}
