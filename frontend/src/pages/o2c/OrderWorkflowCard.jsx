import { useState } from "react";
import { Link } from "react-router-dom";
import { RadioTower } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { StatusPill, fmtDate } from "../../components/primitives.jsx";
import { ChecklistDialog, TextDialog, useRunner, words } from "./common.jsx";
import { JourneyDots, JOURNEY_STATUS } from "./journey.jsx";
import { handoverIntro } from "./OrderDocuments.jsx";
import { RaiseClarificationDialog, SendClarificationDialog, ResponseDialog, CloseClarificationDialog, AmendDialog, ClosureDialog } from "./dialogs.jsx";

/**
 * The order's journey and Sales' own steps on it, on the sales order screen:
 * review the customer PO (O2C-106/107), clarifications with the customer (O2C-108, and Design's
 * technical ones that go through Sales, O2C-203/204), hand the order over to Design (O2C-110),
 * amend it (O2C-307) and close it (O2C-707). The server enforces every gate
 * (POST /api/sales/order-flow/:id/…); the SO control tower only shows the result.
 */
export default function OrderWorkflowCard({ soId }) {
  const { can } = useAuth();
  const { data: t, reload } = useResource(`/sales/order-flow/${soId}`, null, { live: ["SalesOrder", "WorkOrder", "Shipment", "SalesInvoice"] });
  const { data: lists } = useResource("/sales/order-flow/checklists", null, { skip: !can("sales.update") });
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(reload);
  if (!t) return null;

  const lc = t.lifecycle || {};
  const base = `/sales/order-flow/${soId}`;
  const act = (url, body, notify) => run(() => post(url, body, { notify }), { close: () => setDlg(null) });
  const confirmed = Boolean(t.order.confirmedAt);
  const closed = t.order.status === "CLOSED" || ["CLOSED", "SHORT_CLOSED"].includes(lc.closure?.status);
  const cancelled = t.order.status === "CANCELLED";
  const costing = lc.costing?.status || "NOT_SUBMITTED";
  const frozen = Boolean(lc.freeze?.at);
  const stage = t.journey?.stages?.find((s) => s.key === t.journey.current);
  const open = (lc.clarifications || []).filter((c) => ["OPEN", "SENT", "ANSWERED"].includes(c.status));

  const actions = [];
  const add = (label, onClick, primary) => actions.push({ label, onClick, primary });
  if (can("sales.update") && !closed && !cancelled) {
    if (!confirmed) add(lc.commercialReview?.status === "CLEARED" ? "Review the customer PO again" : "Review the customer PO", () => setDlg({ k: "commercial" }), !lc.commercialReview?.round);
    if (!confirmed) add("Raise a clarification with the customer", () => setDlg({ k: "raise" }));
    if (confirmed && !lc.designHandover?.at) add("Hand the order over to Design", () => setDlg({ k: "note", url: `${base}/design-handover`, title: "Hand over to Design", label: "Handover note", notify: "Handed over to Design", intro: handoverIntro(t.documents) }), true);
    if (confirmed && costing !== "APPROVED" && !frozen) add("Amend the order", () => setDlg({ k: "amend" }));
    if (confirmed) add("Close the sales order", () => setDlg({ k: "close" }));
  }

  return (
    <section className="card">
      <div className="card__head"><h2>Order journey</h2></div>
      <div className="card__body">
        <p style={{ margin: "0 0 6px" }}><b>{stage?.label || "—"}</b> <StatusPill value={JOURNEY_STATUS[stage?.status] || "—"} tone={stage?.status === "ATTENTION" ? "alert" : stage?.status === "DONE" ? "ok" : "info"} /></p>
        <p className="o2c-muted o2c-small" style={{ margin: "0 0 8px" }}>With {stage?.department || t.current.department} — {t.current.name}{t.current.summary ? ` (${t.current.summary})` : ""}</p>
        <JourneyDots journey={t.journey} />
        {t.attention.length > 0 && <p className="o2c-note">{t.attention.length} step(s) need attention.</p>}
        {lc.designHandover?.at && <p className="o2c-muted o2c-small">Handed to Design {fmtDate(lc.designHandover.at)}{lc.designHandover.acknowledgedAt ? ` · received by ${lc.designHandover.acknowledgedByName}` : " · not yet received"}</p>}

        {open.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="o2c-actions__group">Clarifications with the customer</div>
            <ul className="o2c-list">{open.map((c) => (
              <li key={c._id}>
                <div className="o2c-list__head"><b>{c.number}</b><StatusPill value={words(c.type)} tone="neutral" /><StatusPill value={words(c.status)} tone="signal" /></div>
                <div className="o2c-small">{c.subject}</div>
                {c.response && <div className="o2c-small o2c-ok">Answer: {c.response}</div>}
                {can("sales.update") && !closed && (
                  <div className="dsk-actions" style={{ marginTop: 6 }}>
                    {c.status === "OPEN" && <button className="btn btn--sm" disabled={busy} onClick={() => setDlg({ k: "send", c })}>Mark sent</button>}
                    {["OPEN", "SENT"].includes(c.status) && <button className="btn btn--sm" disabled={busy} onClick={() => setDlg({ k: "response", c })}>Record answer</button>}
                    {c.type === "COMMERCIAL" && <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setDlg({ k: "closeClar", c })}>{c.status === "ANSWERED" ? "Close" : "Withdraw"}</button>}
                  </div>
                )}
              </li>
            ))}</ul>
          </div>
        )}

        {actions.length > 0 && (
          <div className="o2c-actions" style={{ marginTop: 10 }}>
            <div className="o2c-actions__group">Sales steps</div>
            {actions.map((a) => <button key={a.label} type="button" className={`btn${a.primary ? " btn--primary" : ""}`} disabled={busy} onClick={a.onClick}>{a.label}</button>)}
          </div>
        )}
        <Link className="btn btn--sm" style={{ marginTop: 10 }} to={`/o2c/orders/${soId}`}><RadioTower size={13} aria-hidden="true" /> Track in the SO control tower</Link>
      </div>

      {dlg?.k === "commercial" && lists && <ChecklistDialog title="Review the customer PO — commercial terms, scope and delivery" intro="Is the PO clear and complete? A point not OK marks the PO not clear — raise a clarification to the customer, then review again."
        items={lists.commercialChecklist} initial={lc.commercialReview?.checklist} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(`${base}/commercial-review`, b, "PO review recorded")} />}
      {dlg?.k === "raise" && <RaiseClarificationDialog type="COMMERCIAL" busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications`, b, "Clarification raised")} />}
      {dlg?.k === "send" && <SendClarificationDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/send`, b, "Marked as sent")} />}
      {dlg?.k === "response" && <ResponseDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/response`, b, "Answer recorded")} />}
      {dlg?.k === "closeClar" && <CloseClarificationDialog c={dlg.c} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/clarifications/${dlg.c._id}/close`, b, b.withdraw ? "Withdrawn" : "Closed")} />}
      {dlg?.k === "note" && <TextDialog title={dlg.title} intro={dlg.intro} label={dlg.label} busy={busy} onClose={() => setDlg(null)} confirmLabel={dlg.title}
        onSubmit={(v) => act(dlg.url, { note: v || undefined }, dlg.notify)} />}
      {dlg?.k === "amend" && <AmendDialog soId={soId} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(`${base}/amend`, b, "Order amended — back to Design for technical review")} />}
      {dlg?.k === "close" && <ClosureDialog soId={soId} canClose={can("sales.update")} canShortClose={can("sales.approve")} busy={busy} onClose={() => setDlg(null)}
        onCloseOrder={(b) => act(`${base}/close`, b, "Sales order closed")} onShortClose={(b) => act(`${base}/short-close`, b, "Sales order short-closed")} />}
    </section>
  );
}
