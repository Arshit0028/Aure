import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CircleAlert, Download, Eye } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, Skeleton, StatusPill, fmtDate, fmtDateTime, fmtMoney, fmtNum } from "../../components/primitives.jsx";
import { StageStatus, Answer, ChecklistDialog, TextDialog, useRunner, words } from "./common.jsx";
import { ApprovalBadge } from "../../components/BusinessDocuments.jsx";
import { downloadDocument, openDocument } from "../../api/businessDocumentsApi.js";
import { RaiseClarificationDialog, SendClarificationDialog, ResponseDialog, CloseClarificationDialog, AmendDialog, CostingDialog, DecisionDialog, PlanDialog, ClosureDialog, roundLabel } from "./dialogs.jsx";

/**
 * One order through the plant's order-to-cash flow: every stage with its code, status, the
 * documents behind it, and — on the right — the actions this person can take now, the
 * clarifications, the costing rounds and the history. The server enforces every gate; the
 * buttons here only offer what the stage allows.
 */
export default function O2cTracker() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: t, loading, error, reload } = useResource(`/o2c/orders/${id}`, null, { live: ["SalesOrder", "WorkOrder", "Shipment", "SalesInvoice", "Inspection"] });
  const { data: proc } = useResource("/o2c/process");
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(reload);
  const [open, setOpen] = useState({});

  if (loading && !t) return <Skeleton height={320} />;
  if (error && !t) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This order could not be loaded."}</div>;
  if (!t) return null;

  const { order, current } = t;
  /* Orders confirmed before go-live have no lifecycle record: the server sends null, which a default does not replace. */
  const lc = t.lifecycle || {};
  const base = `/o2c/orders/${id}`;
  const act = (url, body, notify, method = post) => run(() => method(url, body, { notify }), { close: () => setDlg(null) });
  const confirmed = Boolean(order.confirmedAt);
  const closed = order.status === "CLOSED" || ["CLOSED", "SHORT_CLOSED"].includes(lc.closure?.status);
  const cancelled = order.status === "CANCELLED";
  const costing = lc.costing?.status || "NOT_SUBMITTED";
  const frozen = Boolean(lc.freeze?.at);
  const lastRound = (lc.costing?.rounds || []).at(-1);
  const clar = lc.clarifications || [];

  /* What this person can do now. */
  const actions = [];
  const add = (group, label, onClick, tone) => actions.push({ group, label, onClick, tone });
  if (!closed && !cancelled) {
    if (can("sales.update")) {
      if (!confirmed) add("Sales", lc.commercialReview?.status === "CLEARED" ? "Review the PO again (O2C-106)" : "Commercial review of the customer PO (O2C-106)", () => setDlg({ k: "commercial" }));
      if (!confirmed) add("Sales", "Raise a commercial clarification (O2C-108)", () => setDlg({ k: "raise", type: "COMMERCIAL" }));
      if (confirmed && !lc.designHandover?.at) add("Sales", "Hand the order over to Design (O2C-110)", () => setDlg({ k: "note", url: `${base}/design-handover`, title: "Hand over to Design", label: "Handover note", notify: "Handed over to Design", intro: handoverIntro(t.documents) }));
      if (confirmed && costing !== "APPROVED" && !frozen) add("Sales", "Amend the order (O2C-307)", () => setDlg({ k: "amend" }));
      if (confirmed) add("Sales", "Close the sales order (O2C-707)", () => setDlg({ k: "close" }));
    }
    if (can("design.update") && confirmed) {
      if (lc.designHandover?.at && !lc.designHandover?.acknowledgedAt) add("Design", "Acknowledge the handover (O2C-110)", () => act(`${base}/design-handover/acknowledge`, {}, "Handover acknowledged"));
      if (costing !== "APPROVED" && !frozen) add("Design", lc.technicalReview?.status === "CLEARED" ? "Technical review again (O2C-201)" : "Technical review of PO and specification (O2C-201)", () => setDlg({ k: "technical" }));
      if (!frozen) add("Design", "Raise a technical clarification (O2C-203)", () => setDlg({ k: "raise", type: "TECHNICAL" }));
      if (costing === "APPROVED" && !frozen) add("Design", "Freeze drawings and final BOM (O2C-308)", () => setDlg({ k: "note", url: `${base}/freeze`, title: "Freeze drawings and BOM", label: "Note", notify: "Engineering frozen" }));
      if (frozen && !lc.productionHandover?.at) add("Design", "Hand over to Production (O2C-309)", () => setDlg({ k: "note", url: `${base}/production-handover`, title: "Hand over to Production", label: "Handover note", notify: "Handed over to Production" }));
    }
    if (frozen && can("design.approve", "approvals.approve")) add("Design", "Reopen engineering…", () => setDlg({ k: "note", url: `${base}/engineering/reopen`, title: "Reopen frozen engineering", label: "Reason", min: 10, field: "reason", danger: true, notify: "Engineering reopened", intro: "Unfreezes the drawings and BOM, withdraws the approved costing and resets the production handover and plan. Refused once any work order has moved to production." }), "danger");
    /* Design finalises the actual cost (BOM, cost sheet and the other cost heads) and submits it. */
    if (can("costing.update", "design.update") && confirmed && ["NOT_SUBMITTED", "REJECTED"].includes(costing)) add("Design", "Finalise the actual cost and submit to management (O2C-301)", () => setDlg({ k: "costing" }));
    if (can("approvals.approve") && costing === "SUBMITTED") add("Management", "Decide on the costing and margin (O2C-304)", () => setDlg({ k: "decide" }));
    if (can("production.update")) {
      if (lc.productionHandover?.at && !lc.productionHandover?.acknowledgedAt) add("Production", "Acknowledge the handover (O2C-309)", () => act(`${base}/production-handover/acknowledge`, {}, "Handover acknowledged"));
      if (frozen && lc.productionHandover?.at) add("Production", lc.planning?.status === "PLANNED" ? "Re-plan production (O2C-401)" : "Plan and schedule production (O2C-401)", () => setDlg({ k: "plan" }));
    }
  }
  const groups = [...new Set(actions.map((a) => a.group))];

  return (
    <>
      <PageHeader eyebrow={<Link to="/o2c" className="dsk-back"><ArrowLeft size={13} /> Order workflow</Link>}
        title={<>{order.number}<span className="o2c-head-pills"><StatusPill value={words(order.status)} />{t.enforced ? <StatusPill value="In the workflow" tone="info" /> : <StatusPill value="Tracked — confirmed before go-live" tone="neutral" />}</span></>}
        subtitle={`${order.customer?.name || ""}${order.customerPoNumber ? ` · PO ${order.customerPoNumber}` : ""} · ${fmtMoney(order.grandTotal)} · ${fmtDate(order.date)}`}
        actions={<Link className="btn" to={`/sales/orders/${order._id}`}>Open the sales order</Link>} />

      <div className="o2c-now" role="status">
        <span>Now at <span className="o2c-code">{current.code}</span> <span className="o2c-now__code">{current.name}</span></span>
        <StageStatus status={current.status} />
        <span className="o2c-muted">Waiting on {current.department}{current.summary ? ` — ${current.summary}` : ""}</span>
        {!closed && !cancelled && (() => {
          /* The way to do the current step: its screen (the step completes when the document is made there), or the matching action here. */
          if (current.go && can(...current.go.perm)) return <Link className="btn btn--primary o2c-now__go" to={current.go.href}>{current.go.label} <ArrowRight size={14} aria-hidden="true" /></Link>;
          const here = actions.find((a) => a.label.includes(`(${current.code})`));
          return here ? <button type="button" className="btn btn--primary o2c-now__go" disabled={busy} onClick={here.onClick}>{here.label.replace(/\s*\(O2C-\d+\)$/, "")}</button> : null;
        })()}
      </div>
      {t.attention.length > 0 && (
        <div className="o2c-note" role="note"><b>Needs attention:</b> {t.attention.map((a) => `${a.code} ${a.name}${a.summary ? ` (${a.summary})` : ""}`).join(" · ")}</div>
      )}

      <div className="o2c-grid">
        <div>
          {t.phases.map((p) => {
            const stages = t.stages.filter((s) => s.phase === p.key);
            const isOpen = open[p.key] ?? (p.status !== "DONE" || stages.some((s) => s.code === current.code));
            return (
              <details key={p.key} className="o2c-phase" open={isOpen} onToggle={(e) => {
                /* Read the element now: React clears currentTarget once the handler returns, and the
                   toggle event also fires on mount for an open <details>. */
                const now = e.currentTarget.open;
                setOpen((o) => (o[p.key] === now ? o : { ...o, [p.key]: now }));
              }}>
                <summary>
                  <span className="o2c-code">{p.code}xx</span>
                  <span className="o2c-phase__name">{p.name}</span>
                  {p.attention && <StatusPill value="Attention" tone="alert" />}
                  <span className="o2c-phase__count">{p.done} / {p.total}</span>
                </summary>
                <ol className="o2c-stages">
                  {stages.map((s) => (
                    <li key={s.code} className={`o2c-stage${s.code === current.code ? " is-current" : ""}`} aria-current={s.code === current.code ? "step" : undefined}>
                      <span className="o2c-code">{s.code}</span>
                      <span className="o2c-stage__name">{s.name}<Answer answer={s.answer} /><span className="o2c-stage__dept">{s.department}</span></span>
                      <StageStatus status={s.status} />
                      {(s.summary || s.by || s.at) && <span className="o2c-stage__summary">{s.summary}{s.by ? ` · ${s.by}` : ""}{s.at ? ` · ${fmtDateTime(s.at)}` : ""}</span>}
                      {(s.evidence || []).length > 0 && (
                        <span className="o2c-stage__ev">{s.evidence.map((e) => <Link key={`${e.href}${e.label}`} to={e.href} title={e.kind}>{e.label}</Link>)}</span>
                      )}
                      {s.go && !closed && !cancelled && can(...s.go.perm) && (
                        <span className="o2c-stage__go"><Link to={s.go.href}>{s.go.label} <ArrowRight size={12} aria-hidden="true" /></Link></span>
                      )}
                    </li>
                  ))}
                </ol>
              </details>
            );
          })}
        </div>

        <div>
          <Panel title="What you can do now">
            {closed ? <p className="o2c-ok">This order is {lc.closure?.status === "SHORT_CLOSED" ? "short-closed" : "closed"}{lc.closure?.byName ? ` by ${lc.closure.byName}` : ""}{lc.closure?.at ? ` on ${fmtDate(lc.closure.at)}` : ""}{lc.closure?.reason ? ` — ${lc.closure.reason}` : ""}.</p>
              : !actions.length ? (current.go && can(...current.go.perm)
                ? <p className="o2c-muted">The current step is yours: <Link to={current.go.href}>{current.go.label}</Link>. It completes on its own when that is done.</p>
                : <p className="o2c-muted">Nothing for your desk at this stage. The order is waiting on {current.department}.</p>)
                : <div className="o2c-actions">{groups.map((g) => (
                  <div key={g} className="o2c-actions">
                    <div className="o2c-actions__group">{g}</div>
                    {actions.filter((a) => a.group === g).map((a) => <button key={a.label} type="button" className={`btn${a.tone === "danger" ? " btn--ghost" : ""}`} disabled={busy} onClick={a.onClick}>{a.label}</button>)}
                  </div>
                ))}</div>}
            {!t.enforced && !closed && <p className="o2c-muted o2c-small">This order was confirmed before the workflow went live: its steps are shown from its documents and nothing blocks it mid-way.</p>}
          </Panel>

          <OrderDocuments docs={t.documents || []} orderId={order._id} handedOver={lc.designHandover} />

          <Reviews lc={lc} />

          {clar.length > 0 && (
            <Panel title="Clarifications">
              <ul className="o2c-list">{clar.map((c) => {
                const mine = c.type === "TECHNICAL" ? can("design.update") : can("sales.update");
                return (
                  <li key={c._id}>
                    <div className="o2c-list__head"><b>{c.number} · {c.subject}</b><StatusPill value={words(c.type)} tone="neutral" /><StatusPill value={words(c.status)} tone={c.status === "CLOSED" ? "ok" : c.status === "WITHDRAWN" ? "neutral" : "signal"} /></div>
                    <div className="o2c-small" style={{ whiteSpace: "pre-wrap" }}>{c.question}</div>
                    {c.response && <div className="o2c-small o2c-ok">Answer: {c.response}</div>}
                    <div className="o2c-muted o2c-small">Raised by {c.raisedByName || "—"} {fmtDate(c.raisedAt)}{c.sentAt ? ` · sent ${fmtDate(c.sentAt)} by ${c.sentVia || "email"}` : ""}{c.closedAt ? ` · closed ${fmtDate(c.closedAt)}` : ""}</div>
                    {!closed && <div className="dsk-actions" style={{ marginTop: 6 }}>
                      {c.status === "OPEN" && can("sales.update") && <button className="btn btn--sm" disabled={busy} onClick={() => setDlg({ k: "send", c })}>Mark sent</button>}
                      {["OPEN", "SENT"].includes(c.status) && can("sales.update") && <button className="btn btn--sm" disabled={busy} onClick={() => setDlg({ k: "response", c })}>Record answer</button>}
                      {["OPEN", "SENT", "ANSWERED"].includes(c.status) && mine && <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setDlg({ k: "closeClar", c })}>{c.status === "ANSWERED" ? "Close" : "Withdraw"}</button>}
                    </div>}
                  </li>
                );
              })}</ul>
            </Panel>
          )}

          {(lc.costing?.rounds || []).length > 0 && (
            <Panel title="Costing and margin">
              <ul className="o2c-list">{[...lc.costing.rounds].reverse().map((r) => (
                <li key={r.round}>
                  <div className="o2c-list__head"><b>{roundLabel(r)}</b><StatusPill value={words(r.status)} tone={r.status === "APPROVED" ? "ok" : r.status === "REJECTED" ? "alert" : r.status === "SUBMITTED" ? "signal" : "neutral"} /></div>
                  <div className="o2c-small">Value {fmtMoney(r.orderValue)} · cost {fmtMoney(r.totalCost)} · margin {fmtNum(r.marginPct, 2)}%{r.belowMinimum ? " (below minimum)" : ""}</div>
                  <div className="o2c-muted o2c-small">Submitted {fmtDate(r.submittedAt)} by {r.submittedByName || "—"}{r.decisionNote ? ` · “${r.decisionNote}”` : ""}{r.nextStep ? ` · next: ${words(r.nextStep)}` : ""}{r.supersededReason ? ` · ${r.supersededReason}` : ""}</div>
                </li>
              ))}</ul>
            </Panel>
          )}

          {(lc.amendments || []).length > 0 && (
            <Panel title="Amendments">
              <ul className="o2c-list">{lc.amendments.map((a) => (
                <li key={a.number}><div className="o2c-list__head"><b>{a.number}</b><span className="o2c-muted o2c-small">{fmtDate(a.at)} · {a.byName}</span></div>
                  <div className="o2c-small">{a.reason}{a.customerReference ? ` (${a.customerReference})` : ""}</div>
                  <div className="o2c-muted o2c-small">{(a.changes || []).map((c) => `${c.line ? `${c.line} ` : ""}${words(c.field)}: ${c.before ?? "—"} → ${c.after ?? "—"}`).join("; ")} · value {fmtMoney(a.orderValueBefore)} → {fmtMoney(a.orderValueAfter)}</div></li>
              ))}</ul>
            </Panel>
          )}

          {(lc.planning?.workOrders || []).length > 0 && (
            <Panel title="Production plan">
              <ul className="o2c-list">{lc.planning.workOrders.map((w) => (
                <li key={w.workOrder}><div className="o2c-list__head"><b>{w.number}</b><span className="o2c-small">{fmtDate(w.plannedStart)} → {fmtDate(w.plannedEnd)}</span></div>{w.note && <div className="o2c-muted o2c-small">{w.note}</div>}</li>
              ))}</ul>
            </Panel>
          )}

          <Panel title="History">
            <ol className="o2c-history">{[...(lc.history || [])].reverse().map((h, i) => (
              <li key={i}><span className="o2c-code">{h.code}</span> {h.event}{h.note ? ` — ${h.note}` : ""}<div className="o2c-muted o2c-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></li>
            ))}</ol>
          </Panel>
        </div>
      </div>

      {dlg?.k === "commercial" && proc && <ChecklistDialog title="Commercial review of the customer PO (O2C-106 / 107)" intro="Is the PO clear and complete? A point not OK marks the PO not clear — raise a clarification to the customer, then review again."
        items={proc.commercialChecklist} initial={lc.commercialReview?.checklist} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(`${base}/commercial-review`, b, "Commercial review recorded")} />}
      {dlg?.k === "technical" && proc && <ChecklistDialog title="Technical review of the PO and specification (O2C-201 / 202)" intro="Are the technical inputs complete? A point not OK — raise a technical clarification through Sales."
        items={proc.technicalChecklist} initial={lc.technicalReview?.checklist} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(`${base}/technical-review`, b, "Technical review recorded")} />}
      {dlg?.k === "raise" && <RaiseClarificationDialog type={dlg.type} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications`, b, "Clarification raised")} />}
      {dlg?.k === "send" && <SendClarificationDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/send`, b, "Marked as sent")} />}
      {dlg?.k === "response" && <ResponseDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/response`, b, "Answer recorded")} />}
      {dlg?.k === "closeClar" && <CloseClarificationDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/close`, b, b.withdraw ? "Withdrawn" : "Closed")} />}
      {dlg?.k === "note" && <TextDialog title={dlg.title} intro={dlg.intro} label={dlg.label} min={dlg.min || 0} danger={dlg.danger} busy={busy} onClose={() => setDlg(null)} confirmLabel={dlg.title}
        onSubmit={(v) => act(dlg.url, { [dlg.field || "note"]: v || undefined }, dlg.notify)} />}
      {dlg?.k === "amend" && <AmendDialog soId={id} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/amend`, b, "Order amended — back to Design for technical review")} />}
      {dlg?.k === "costing" && <CostingDialog soId={id} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/costing/submit`, b, "Costing submitted to management")} />}
      {dlg?.k === "decide" && <DecisionDialog round={lastRound} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/costing/decision`, b, b.decision === "APPROVE" ? "Costing approved" : "Costing sent back")} />}
      {dlg?.k === "plan" && <PlanDialog soId={id} planned={lc.planning?.workOrders} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/plan`, b, "Production plan saved", put)} />}
      {dlg?.k === "close" && <ClosureDialog soId={id} canClose={can("sales.update")} canShortClose={can("sales.approve")} busy={busy} onClose={() => setDlg(null)}
        onCloseOrder={(b) => act(`${base}/close`, b, "Sales order closed")} onShortClose={(b) => act(`${base}/short-close`, b, "Sales order short-closed")} />}
    </>
  );
}

/** "Goes with: GTP approved · Drawing reviewing" — what the handover sends Design. */
const SHORT = { CUSTOMER_PO: "PO", PO_AMENDMENT: "PO amendment", LOI: "Letter of intent", GTP: "GTP", DRAWING: "Drawing", SPECIFICATION: "Specification", DATASHEET: "Datasheet" };
const WORD = { REVIEWING: "reviewing", APPROVED: "approved", NOT_APPROVED: "not approved" };
function handoverIntro(docs = []) {
  const missing = ["GTP", "DRAWING"].filter((k) => !docs.some((d) => d.docType === k)).map((k) => SHORT[k]);
  const list = docs.map((d) => `${SHORT[d.docType] || d.docType}${d.approval?.status ? ` (${WORD[d.approval.status]})` : ""}`).join(" · ");
  return `Goes to Design with: ${list || "no documents on the order yet"}.${missing.length ? ` Not attached: ${missing.join(", ")} — attach them on the sales order (Customer documents) if the customer has sent them.` : ""}`;
}

/** The order's PO and technical documents, with the customer's approval: what Design works from. */
function OrderDocuments({ docs, orderId, handedOver }) {
  const [busy, setBusy] = useState(null);
  const fileAction = async (d, how) => {
    setBusy(`${how}:${d._id}`);
    try { await (how === "view" ? openDocument(d) : downloadDocument(d)); } finally { setBusy(null); }
  };
  return (
    <Panel title="Order documents">
      {!docs.length ? <p className="o2c-muted o2c-small">No PO, GTP or drawing on the order yet. Sales attaches them on the sales order (Customer documents).</p> : (
        <ul className="o2c-list">
          {docs.map((d) => (
            <li key={d._id}>
              <div className="o2c-list__head">
                <b>{SHORT[d.docType] || d.docType}{d.version > 1 ? ` v${d.version}` : ""}</b>
                {d.approval?.status && <ApprovalBadge status={d.approval.status} />}
                <span className="o2c-doc-tools">
                  {d.file?.previewable && <button type="button" className="btn btn--ghost btn--sm" title="View" aria-label={`View ${d.title}`} disabled={busy === `view:${d._id}`} onClick={() => fileAction(d, "view")}><Eye size={14} /></button>}
                  <button type="button" className="btn btn--ghost btn--sm" title="Download" aria-label={`Download ${d.title}`} disabled={busy === `download:${d._id}`} onClick={() => fileAction(d, "download")}><Download size={14} /></button>
                </span>
              </div>
              <div className="o2c-muted o2c-small">{d.title}{d.reference ? ` · No. ${d.reference}` : ""}{d.approval?.remark && d.approval.remark !== "Attached" ? ` — ${d.approval.remark}` : ""}</div>
            </li>
          ))}
        </ul>
      )}
      {handedOver?.at && <p className="o2c-muted o2c-small">Handed to Design on {fmtDate(handedOver.at)} with {(handedOver.documents || []).length ? handedOver.documents.map((d) => `${SHORT[d.docType] || d.docType}${d.approvalStatus ? ` (${WORD[d.approvalStatus]})` : ""}`).join(", ") : "no documents recorded"}.</p>}
      <Link className="o2c-small" to={`/sales/orders/${orderId}`}>All documents on the sales order</Link>
    </Panel>
  );
}

function Reviews({ lc }) {
  const rows = [["Commercial review (PO)", lc.commercialReview], ["Technical review", lc.technicalReview]].filter(([, r]) => r && r.status && r.status !== "NOT_STARTED");
  if (!rows.length && !lc.designHandover?.at && !lc.freeze?.at && !lc.productionHandover?.at) return null;
  return (
    <Panel title="Reviews and handovers">
      <ul className="o2c-list">
        {rows.map(([label, r]) => (
          <li key={label}>
            <div className="o2c-list__head"><b>{label}</b><StatusPill value={r.status === "CLEARED" ? "Clear" : "Clarification needed"} tone={r.status === "CLEARED" ? "ok" : "warn"} /></div>
            <div className="o2c-muted o2c-small">Round {r.round} · {r.byName || "—"} · {fmtDate(r.at)}{r.remarks ? ` — ${r.remarks}` : ""}</div>
            {(r.checklist || []).filter((c) => c.result === "NOT_OK").map((c) => <div key={c.key} className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}>Not OK: {c.label || c.key}{c.remark ? ` — ${c.remark}` : ""}</div>)}
          </li>
        ))}
        {lc.designHandover?.at && <li><b>Handed to Design</b> <span className="o2c-muted o2c-small">{fmtDate(lc.designHandover.at)} by {lc.designHandover.byName || "—"}{lc.designHandover.acknowledgedAt ? ` · acknowledged by ${lc.designHandover.acknowledgedByName} ${fmtDate(lc.designHandover.acknowledgedAt)}` : " · not acknowledged yet"}</span></li>}
        {lc.freeze?.at && <li><b>Engineering frozen</b> <span className="o2c-muted o2c-small">{fmtDate(lc.freeze.at)} by {lc.freeze.byName || "—"} · {(lc.freeze.workOrders || []).map((w) => `${w.number} BOM v${w.bomVersion ?? "—"} / ${w.designRevisionNo || "—"}`).join(", ")}</span></li>}
        {lc.productionHandover?.at && <li><b>Handed to Production</b> <span className="o2c-muted o2c-small">{fmtDate(lc.productionHandover.at)} by {lc.productionHandover.byName || "—"}{lc.productionHandover.acknowledgedAt ? ` · acknowledged by ${lc.productionHandover.acknowledgedByName}` : " · not acknowledged yet"}</span></li>}
      </ul>
    </Panel>
  );
}
