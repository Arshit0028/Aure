import { useState, useRef, lazy, Suspense } from "react";
import {designNextStep} from "../../lib/designNextStep.js";
import "../../styles/focused-workspace.css";
import "../../styles/design-workspace.css";
const InlineEngineering=lazy(()=>import("../workflow/WorkOrderEngineering.jsx"));
import OrderTasks from "./OrderTasks.jsx";
import { Link, useLocation, useParams } from "react-router-dom";
import { ArrowLeft, CircleAlert, RadioTower } from "lucide-react";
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
  const { state } = useLocation();
  const [section, setSection] = useState(["received", "documents"].includes(state?.designSection) ? state.designSection : null);
  const [visited, setVisited] = useState([]);
  const toolbar = useRef(null);
  const opener = useRef(null);
  const closeButton = useRef(null);
  const [openEngineering,setOpenEngineering]=useState(null);
  const { can } = useAuth();
  const { data: d, loading, error, reload } = useResource(`/design/orders/${id}`, null, { live: ["SalesOrder", "WorkOrder"] });
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(reload);

  if (loading && !d) return <Skeleton height={360} />;
  if (error && !d) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This design job could not be loaded."} <button className="btn" onClick={reload}>Retry</button></div>;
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
  const active = section || next.section;
  const mayCost = can("costing.read", "purchase.read", "accounts.read", "profit.read");
  const selected = design.workOrders.find(w => w.workOrder._id === openEngineering);
  const switchTo = key => {
    setVisited(prev => prev.includes(active) ? prev : [...prev, active]);
    setSection(key);
    requestAnimationFrame(() => toolbar.current?.scrollIntoView({ block: "nearest" }));
  };
  const visible = key => active === key || visited.includes(key);
  const closeEngineering = () => {
    setOpenEngineering(null);
    requestAnimationFrame(() => opener.current?.focus());
  };
  const at=FLOW.findIndex(([k])=>k===step);
  const approvedDocs = (work.approval?.documents || []).filter((x) => x.status === "APPROVED" && ["DRAWING", "GTP"].includes(x.docType));

  return (
    <>
      {!embedded&&<PageHeader eyebrow={!state?.inDesk && <Link to="/design/workspace?view=orders" className="dsk-back"><ArrowLeft size={13} /> Design desk</Link>}
        title={<>{order.number}<span className="o2c-head-pills"><StatusPill value={(FLOW.find(([k]) => k === step)?.[1]) || words(d.step)} tone={d.attention.length ? "alert" : d.step === "DONE" ? "ok" : "info"} />{!d.enforced && <StatusPill value="Confirmed before go-live" tone="neutral" />}</span></>}
        subtitle={`${order.customer?.name || ""}${order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""}${order.deliveryDate ? ` · delivery ${fmtDate(order.deliveryDate)}` : ""}`}
        actions={<Link className="btn" to={`/o2c/orders/${id}`}><RadioTower size={14} aria-hidden="true" /> SO control tower</Link>} />}
      <div className="design-toolbar">
        <strong>{at >= 0 ? `Step ${at + 1} of ${FLOW.length} · ` : ""}{next.label}</strong>
        {active !== next.section && <button type="button" className="btn btn--primary btn--sm" onClick={() => switchTo(next.section)}>Continue · {next.label}</button>}
        <details><summary>Progress</summary>
          <ol>{FLOW.map(([key, label]) => <li key={key}>
            <button type="button" className="btn btn--ghost btn--sm" onClick={e => { e.currentTarget.closest("details").open = false; switchTo(SECTION_OF[key]); }}>
              {label} · {STATE_WORD[flow[key]]}
            </button>
          </li>)}</ol>
        </details>
      </div>
      <nav ref={toolbar} className="design-tabs" aria-label="Order tasks">
        {[["received","Receipt & assignment"],["documents","Documents"],["review","Technical review"],
          ["engineering","BOM & drawings"],["costing","Cost & approval"],["handover","Freeze & handover"],["history","History"]].map(([key, label]) =>
          <button type="button" key={key} aria-pressed={active === key} onClick={() => switchTo(key)}>{label}</button>)}
      </nav>
      {work.directForward && <div className="o2c-note" role="note"><b>Forwarded straight to Production by {work.directForward.byName}</b> ({fmtDate(work.directForward.at)}): {work.directForward.reason}</div>}
      {d.attention.length > 0 && <div className="o2c-note" role="note"><b>Needs attention:</b> {d.attention.map((a) => `${a.name}${a.summary ? ` (${a.summary})` : ""}`).join(" · ")}</div>}

      <div className="design-job-grid">
        {/* 1. Received from Sales */}
        {visible("received") && <section className="design-task" hidden={active !== "received"} data-design-section="received"><Panel title="1 · Received from Sales">
          <Facts rows={[
            ["Handed over", lc.designHandover?.at ? `${fmtDate(lc.designHandover.at)} · ${lc.designHandover.byName || "—"}` : d.enforced ? "Not yet — Sales hands it over from the sales order" : "Confirmed before go-live"],
            ["Note from Sales", lc.designHandover?.note],
            ["Received in Design", lc.designHandover?.acknowledgedAt ? `${fmtDate(lc.designHandover.acknowledgedAt)} · ${lc.designHandover.acknowledgedByName}` : lc.designHandover?.at ? "Not yet" : null],
            ["Order value (with GST)", fmtMoney(order.grandTotal)],
          ]} />
          {mayDesign && lc.designHandover?.at && !lc.designHandover.acknowledgedAt && (
            <div className="twr-card__actions" style={{ marginTop: 10 }}><button className="btn btn--primary" disabled={busy} onClick={() => act(`${base}/acknowledge`, {}, "Order received in Design")}>Receive the order</button></div>
          )}
        </Panel>

        <DesignWorkPanel kind="order" id={id} work={work} approval={work.approval} can={wcan} busy={busy} run={run}
          urls={{ assign: `${base}/assign`, start: `${base}/start`, send: `${base}/send-for-approval`, decide: `/sales/order-flow/${id}/customer-decision`, waive: `${base}/waive` }}
          extra={wcan.directForward && !closed && !lc.productionHandover?.at && order.status !== "DRAFT" ? <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "note", url: `${base}/direct-forward`, title: "Forward straight to Production", label: "Why Design is skipped", min: 10, field: "reason", danger: true, notify: "Forwarded to Production", intro: "For when Design is not available. The order goes to Production now with the documents on file; the costing approval and the freeze are taken as management's decision. Planning and each work order's own BOM and drawing checks still apply. Kept on the order, in its history and the audit log." })}>Forward to Production…</button> : null} />

        </section>}
        {visible("documents") && <section className="design-task" hidden={active !== "documents"} data-design-section="documents">
        <OrderDocuments docs={d.documents} orderId={can("sales.read") ? order._id : null} handedOver={lc.designHandover} title="Customer PO, GTP, drawings and specifications" />
        {can("design.update") && <BusinessDocuments entityType="SalesOrder" entityId={id} title="Design documents for the customer (drawings, GTP, datasheets)" onChanged={reload} />}
        <DocumentExchange entityType="SalesOrder" entityId={id} side="DESIGN" />

        </section>}

        {/* 2. Technical review */}
        {visible("review") && <section className="design-task" hidden={active !== "review"} data-design-section="review"><Panel title="2 · Technical review of the PO and specification">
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
        </Panel></section>}

        {/* 3 + 4. BOM and drawings, per work order */}
        {visible("engineering") && <section className="design-task" hidden={active !== "engineering"} data-design-section="engineering"><Panel title="BOM and drawings">
          <div hidden={!!selected}>
            <OrderTasks rows={design.workOrders} mayCost={mayCost}>
              {w => <>
                {can("design.read", "production.read") && <button type="button" className="btn btn--sm"
                  aria-label={`BOM and drawings for ${w.workOrder.number}`}
                  onClick={event => {
                    opener.current = event.currentTarget;
                    setOpenEngineering(w.workOrder._id);
                    requestAnimationFrame(() => {
                      const button = closeButton.current;
                      button?.focus({ preventScroll: true });
                      button?.scrollIntoView({ block: "center" });
                    });
                  }}>BOM & drawings</button>}
                {mayDesign && wcan.work && !frozen && approvedDocs.length > 0 && <button className="btn btn--sm" disabled={busy} title={`Raises ${w.workOrder.number}'s drawing revision from ${approvedDocs.length} customer-approved document(s) — no second upload; it is approved as usual`} onClick={() => run(() => post(`${base}/work-orders/${w.workOrder._id}/drawings-from-documents`, {}, { notify: "Customer-approved drawings sent for the work order's drawing approval" }))}>Use customer-approved drawings</button>}
              </>}
            </OrderTasks>
          </div>
          {selected && <>
            <div className="design-toolbar">
              <button type="button" ref={closeButton} className="btn btn--sm" onClick={closeEngineering}>← All work orders</button>
              <b>{selected.workOrder.number} · {selected.item?.name}</b>
              {mayCost && <Link className="btn btn--sm" to={`/costing/work-orders/${openEngineering}`}>Cost sheet</Link>}
            </div>
            <Suspense fallback={<Skeleton height={240} />}><InlineEngineering key={openEngineering} workOrderId={openEngineering} onChanged={reload} /></Suspense>
          </>}
        </Panel></section>}

        {/* 5 + 6. Finalise the SO cost, management approval */}
        {visible("costing") && <section className="design-task" hidden={active !== "costing"} data-design-section="costing"><Panel title="Order cost and approval">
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
          <OrderTasks rows={design.workOrders} costing mayCost={mayCost} />
          <div className="twr-card__actions" style={{ marginTop: 10 }}>
            {can("costing.update", "design.update") && !closed && ["NOT_SUBMITTED", "REJECTED"].includes(costing) && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "costing" })}>Finalise the cost and submit for approval</button>}
            {can("approvals.approve") && !closed && costing === "SUBMITTED" && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "decide" })}>Approve or send back</button>}
          </div>
        </Panel></section>}

        {/* 7 + 8. Freeze, hand over to Production */}
        {visible("handover") && <section className="design-task" hidden={active !== "handover"} data-design-section="handover"><Panel title="Freeze and hand over to Production">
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
        </Panel></section>}

        {visible("history") && <section className="design-task" hidden={active !== "history"} data-design-section="history"><Panel title="Design history">
          {(() => {
            const rows = [...(lc.history || [])].filter((h) => /^O2C-(1(10)|2\d\d|3\d\d)$/.test(h.code || "") || ["DESIGN_HANDOVER", "TECHNICAL_REVIEW", "FREEZE", "PRODUCTION_HANDOVER"].includes(h.code)).reverse();
            return !rows.length ? <p className="twr-empty">Nothing recorded yet.</p> : (
              <ol className="twr-history">{rows.map((h, i) => <li key={i}>{h.event}{h.note ? ` — ${h.note}` : ""}<div className="twr-muted twr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>)}</ol>
            );
          })()}
        </Panel></section>}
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
