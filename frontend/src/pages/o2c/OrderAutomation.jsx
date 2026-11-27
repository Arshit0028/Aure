import { useState } from "react";
import { Link } from "react-router-dom";
import { BellRing, Bot, Clock, History, ArrowRight } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { Panel, Field, TextInput, TextArea, Skeleton, fmtDateTime } from "../../components/primitives.jsx";
import { fmtWait } from "../dispatch/ShipmentProcess.jsx";

/**
 * Round 110 — automation from sales to dispatch.
 *
 *   OrderNextStep        on the control tower: the step the order waits on, whose desk it is, how
 *                        long; "Remind …" (recorded with your name); and everything done
 *                        automatically for the order (reminders, hand-overs, ready-for-dispatch notices)
 *   AutomationSettings   on Setup › Order workflow policy: what runs by itself, the reminder times
 *                        per phase — changed by an administrator, with a reason, kept in a history
 */

const KIND_LABEL = { REMINDER: "Reminder", HANDOVER: "Hand-over", NOTICE: "Hand-off notice" };
const UPDATE_PERMS = ["sales.update", "design.update", "production.update", "inventory.update", "purchase.update", "quality.update", "dispatch.update", "accounts.update", "approvals.approve", "admin.update"];

export function OrderNextStep({ orderId }) {
  const { can } = useAuth();
  const { data: a, reload } = useResource(`/o2c/orders/${orderId}/automation`, null, { live: ["SalesOrder", "WorkOrder", "Shipment", "Inspection"] });
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  if (!a) return null;
  const remind = async () => {
    setBusy(true);
    try { await post(`/o2c/orders/${orderId}/remind`, {}, { notify: `${a.owner?.desk || "The desk"} reminded` }); } catch { /* the client shows it */ } finally { setBusy(false); reload(); }
  };
  const go = a.current.go;
  return (
    <div className="oa-box">
      {a.owner ? (
        <div className={`oa-next${a.late ? " is-late" : ""}`} role="status">
          <div>
            <b>Next: {a.owner.action}</b>
            <div className="oa-meta">
              <span className="oa-desk">{a.owner.desk}</span>
              {a.since ? <span><Clock size={12} aria-hidden="true" /> waiting {fmtWait(a.waitedHours)} since {fmtDateTime(a.since)}</span> : null}
              {a.late && <span className="oa-late">late{a.reminders ? ` · reminded ${a.reminders}×` : ""}</span>}
            </div>
          </div>
          <div className="oa-actions">
            {go?.href && can(...(go.perm || [])) && <Link className="btn btn--sm" to={go.href}>Do it <ArrowRight size={13} aria-hidden="true" /></Link>}
            {can(...UPDATE_PERMS) && <button className="btn btn--sm" disabled={busy} onClick={remind}><BellRing size={13} aria-hidden="true" /> {busy ? "Reminding…" : `Remind ${a.owner.desk}`}</button>}
          </div>
        </div>
      ) : (
        <p className="oa-covered" role="note">
          {a.coveredBy === "TRACKED_ONLY" ? "Confirmed before the workflow went live — tracked here, not chased by reminders." : a.coveredBy === "SHIPMENT" ? "The shipment's own steps (invoice, packing, clearance, gate, POD) are reminded from the shipment." : a.coveredBy === "PAYMENT_FOLLOW_UP" ? "Payment is followed up from Receivables." : "Nothing waiting on a desk."}
        </p>
      )}
      <button className="oa-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Bot size={14} aria-hidden="true" /> Done automatically for this order ({a.log.length})
      </button>
      {open && (
        a.log.length ? (
          <ol className="dsk-timeline oa-log">
            {a.log.map((e, i) => (
              <li key={`${e.at}-${i}`} className={e.kind === "REMINDER" ? "is-audit" : ""}>
                <span className="dsk-timeline__dot" />
                <div>
                  <span className={`prc-tag prc-tag--${e.kind === "REMINDER" ? "reminder" : e.kind === "NOTICE" ? "print" : "invoice"}`}>{KIND_LABEL[e.kind] || e.kind}</span>{" "}
                  {e.text}
                  <div className="muted cr-small">{fmtDateTime(e.at)}{e.manual && e.byName ? ` · sent by ${e.byName}` : " · automatic"}{e.recipients != null ? ` · ${e.recipients} told` : ""}{e.escalated ? " · management told" : ""}</div>
                </div>
              </li>
            ))}
          </ol>
        ) : <p className="muted cr-small">Nothing yet.</p>
      )}
    </div>
  );
}

export function AutomationSettings() {
  const { can } = useAuth();
  const { data, loading, reload } = useResource("/o2c/automation");
  const [f, setF] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Panel title="Automation — sales to dispatch"><Skeleton height={200} /></Panel>;
  if (!data) return null;
  const editable = can("admin.update");
  const s = f || data.settings;
  const r = s.reminders;
  const set = (patch) => setF({ ...s, ...patch });
  const setR = (patch) => set({ reminders: { ...r, ...patch } });
  const save = async () => {
    setBusy(true);
    try { await put("/o2c/automation", { settings: s, reason }, { notify: "Automation saved" }); setF(null); setReason(""); reload(); }
    catch { /* the client shows it */ } finally { setBusy(false); }
  };
  const Toggle = ({ k, label }) => (
    <li><label className="oa-switch"><input type="checkbox" disabled={!editable} checked={Boolean(s[k])} onChange={(e) => set({ [k]: e.target.checked })} /> <span><b>{label}</b>{!s[k] && <span className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}> — off</span>}</span></label></li>
  );
  return (
    <Panel title="Automation — sales to dispatch">
      <p className="o2c-muted" style={{ marginTop: 0 }}>What the system does by itself so nobody has to chase the next desk. Who decides what does not change: approvals, reviews and releases stay with their department.</p>
      <ul className="o2c-list">
        <Toggle k="productionHandoverOnFreeze" label="Freezing an order's drawings and BOM hands it to Production at once" />
        <Toggle k="readyForDispatchNotices" label="Goods entering finished goods tell the order's salesperson to release them; once released, Dispatch is told how many can ship" />
        <li><label className="oa-switch"><input type="checkbox" disabled={!editable} checked={Boolean(r.enabled)} onChange={(e) => setR({ enabled: e.target.checked })} /> <span><b>Remind the desk an order is waiting on</b> — the salesperson for a Sales step; management from reminder {Number(r.escalateAfterReminders) + 1}{!r.enabled && <span className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}> — off</span>}</span></label></li>
      </ul>
      <div className="table-wrap"><table className="grid-table dsk-table">
        <thead><tr><th>Phase</th><th className="num">Remind after (h)</th></tr></thead>
        <tbody>{data.phases.map((p) => (
          <tr key={p.key}>
            <td data-label="Phase">{p.label}</td>
            <td data-label="After (h)" className="num"><input className="input dsk-qty" inputMode="decimal" disabled={!editable} aria-label={`Remind after, hours — ${p.label}`} value={r.afterHours[p.key]} onChange={(e) => setR({ afterHours: { ...r.afterHours, [p.key]: e.target.value } })} /></td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="o2c-form-grid" style={{ marginTop: 10 }}>
        <Field label="Repeat every (h)"><TextInput inputMode="decimal" disabled={!editable} value={r.repeatEveryHours} onChange={(e) => setR({ repeatEveryHours: e.target.value })} /></Field>
        <Field label="Tell management after (reminders)"><TextInput inputMode="numeric" disabled={!editable} value={r.escalateAfterReminders} onChange={(e) => setR({ escalateAfterReminders: e.target.value })} /></Field>
        <Field label="Stop after (reminders)"><TextInput inputMode="numeric" disabled={!editable} value={r.stopAfterReminders} onChange={(e) => setR({ stopAfterReminders: e.target.value })} /></Field>
        <Field label="Leave alone after (days)" hint="Older is backlog: shown, not reminded"><TextInput inputMode="numeric" disabled={!editable} value={r.ignoreOlderThanDays} onChange={(e) => setR({ ignoreOlderThanDays: e.target.value })} /></Field>
      </div>
      {editable && <Field label="Reason for the change *"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} aria-required="true" /></Field>}
      {editable && <button className="btn btn--primary" disabled={busy || !f || reason.trim().length < 5} onClick={save}>{busy ? "Saving…" : "Save the automation"}</button>}
      {!editable && <p className="o2c-muted o2c-small">Only an administrator changes the automation.</p>}
      <h3 className="oa-h3">Already automatic</h3>
      <ul className="oa-elsewhere">{data.elsewhere.map((e) => <li key={e.key}><span className={`oa-dot${e.on ? " is-on" : ""}`} aria-hidden="true" />{e.label}{!e.on && <span className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}> — off</span>}</li>)}</ul>
      {data.history.length > 0 && (
        <details className="prc-history"><summary><History size={13} aria-hidden="true" /> Changes ({data.history.length})</summary>
          <ul>{data.history.map((h, i) => <li key={i}><span className="muted cr-small">{fmtDateTime(h.at)}{h.by ? ` · ${h.by}` : ""}</span> — {h.reason}</li>)}</ul>
        </details>
      )}
    </Panel>
  );
}
