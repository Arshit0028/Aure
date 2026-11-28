import { useState } from "react";
import { BellRing, Clock, Check, CircleAlert, Printer, Settings2, History } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { Panel, Modal, Field, TextInput, TextArea, Skeleton, fmtDateTime } from "../../components/primitives.jsx";

/**
 * Round 109 — the shipment's process, without changing the flow:
 *   NextStepCell     the step a shipment waits on, whose it is and for how long (Dispatch desk list)
 *   ProcessPanel     the record of every step: milestones with who / when / time taken, every
 *                    entry of the audit trail, the copies printed (with their verify IDs) and the
 *                    reminders sent — plus "Remind now"
 *   ReminderSettings when each desk is reminded, and when management is told
 */

export const STEP_SHORT = {
  RELEASE: "Release", INVOICE: "Invoice", PACK: "Packing", TRANSPORT: "Vehicle / LR", CLEAR: "Clearance",
  CHALLAN: "Challan", GATE: "Gate-out", POD: "Delivery (POD)", DONE: "Delivered", CANCELLED: "Cancelled",
};

/** 0.4 → "under 1 h", 5.2 → "5 h", 50 → "2 d 2 h". */
export function fmtWait(h) {
  const n = Number(h) || 0;
  if (n < 1) return "under 1 h";
  if (n < 48) return `${Math.round(n)} h`;
  const d = Math.floor(n / 24);
  const rest = Math.round(n - d * 24);
  return rest ? `${d} d ${rest} h` : `${d} d`;
}

export function NextStepCell({ next }) {
  if (!next) return "—";
  if (next.key === "DONE") return <span className="dsk-ok"><Check size={13} aria-hidden="true" /> Delivered</span>;
  if (next.key === "CANCELLED") return <span className="muted">—</span>;
  return (
    <div className={`prc-next${next.late ? " is-late" : ""}`}>
      <b>{STEP_SHORT[next.key] || next.key}</b>{next.owner ? <span className="prc-owner">{next.owner}</span> : null}
      <div className="cr-small">
        <Clock size={12} aria-hidden="true" /> waiting {fmtWait(next.waitedHours)}
        {next.late && <span className="prc-late"> · late{next.reminders ? ` · reminded ${next.reminders}×` : ""}</span>}
      </div>
    </div>
  );
}

const STAGE_LABEL = {
  CREATED: "Created", RELEASED: "Released", INVOICE: "Invoice", PACKING: "Packing", CLEARANCE: "Clearance",
  CHALLAN: "Challan", GATE: "Gate", DELIVERY: "Delivery", TRACKING: "Tracking", DOCUMENT: "Document",
  REMINDER: "Reminder", PRINT: "Print", CANCELLED: "Cancelled", SHIPMENT: "Shipment",
};

export function ProcessPanel({ shipmentId, canRemind }) {
  const { data: p, loading, error, reload } = useResource(`/dispatch/desk/shipments/${shipmentId}/process`, null, { live: ["Shipment", "SalesInvoice"] });
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("all");
  if (loading && !p) return <Panel title="Process record"><Skeleton height={160} /></Panel>;
  if (error && !p) return <Panel title="Process record"><div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The process record could not be loaded."}</div></Panel>;
  if (!p) return null;
  const open = !["DONE", "CANCELLED"].includes(p.next.key);
  const remind = async () => {
    setBusy(true);
    try { await post(`/dispatch/desk/shipments/${shipmentId}/remind`, {}, { notify: `${p.next.owner || "The desk"} reminded` }); } catch { /* the client shows it */ } finally { setBusy(false); reload(); }
  };
  const events = [...(p.events || [])].reverse().filter((e) => filter === "all" || (filter === "prints" ? e.stage === "PRINT" : filter === "reminders" ? e.stage === "REMINDER" : !["PRINT", "REMINDER"].includes(e.stage)));
  const count = (k) => (p.events || []).filter((e) => e.stage === k).length;
  return (
    <Panel title="Process record" actions={<span className="muted cr-small">{p.totalHours ? `${fmtWait(p.totalHours)} ${open ? "so far" : "in all"}` : ""}</span>}>
      {open && (
        <div className={`prc-now${p.next.waitedHours >= 24 ? " is-late" : ""}`} role="status">
          <div>
            <b>Now: {p.next.label}</b>
            <div className="cr-small">{p.next.owner ? `${p.next.owner} · ` : ""}waiting {fmtWait(p.next.waitedHours)}{p.next.since ? ` since ${fmtDateTime(p.next.since)}` : ""}{p.next.missing?.length ? ` · missing: ${p.next.missing.join(", ")}` : ""}</div>
          </div>
          {canRemind && p.next.owner && <button className="btn btn--sm" disabled={busy} onClick={remind}><BellRing size={13} aria-hidden="true" /> {busy ? "Reminding…" : `Remind ${p.next.owner}`}</button>}
        </div>
      )}

      <ol className="prc-miles" aria-label="Milestones">
        {p.milestones.map((m) => (
          <li key={m.key} className={m.done ? "is-done" : m.skipped ? "is-skipped" : ""}>
            <span className="prc-miles__dot" aria-hidden="true">{m.done ? <Check size={11} /> : null}</span>
            <div>
              <div>{m.label}{m.skipped && <span className="muted"> — not used</span>}</div>
              {m.done && <div className="muted cr-small">{fmtDateTime(m.at)}{m.by ? ` · ${m.by}` : ""}{m.hoursAfterPrevious != null ? ` · took ${fmtWait(m.hoursAfterPrevious)}` : ""}</div>}
            </div>
          </li>
        ))}
      </ol>

      <div className="prc-filter" role="group" aria-label="Show">
        {[["all", `Everything (${(p.events || []).length})`], ["steps", "Steps"], ["prints", `Prints (${count("PRINT")})`], ["reminders", `Reminders (${count("REMINDER")})`]].map(([k, l]) => (
          <button key={k} className={`chip${filter === k ? " is-on" : ""}`} onClick={() => setFilter(k)} aria-pressed={filter === k}>{l}</button>
        ))}
      </div>
      {events.length ? (
        <ol className="dsk-timeline prc-events">
          {events.map((e, i) => (
            <li key={`${e.at}-${i}`} className={e.stage === "REMINDER" || e.stage === "PRINT" ? "is-audit" : ""}>
              <span className="dsk-timeline__dot" />
              <div>
                <span className={`prc-tag prc-tag--${e.stage.toLowerCase()}`}>{e.stage === "PRINT" ? <Printer size={11} aria-hidden="true" /> : e.stage === "REMINDER" ? <BellRing size={11} aria-hidden="true" /> : null}{STAGE_LABEL[e.stage] || e.stage}</span>{" "}
                {e.text}
                <div className="muted cr-small">{fmtDateTime(e.at)}{e.who ? ` · ${e.who}` : ""}{e.source === "Invoice" ? " · on the invoice" : ""}</div>
              </div>
            </li>
          ))}
        </ol>
      ) : <p className="muted">Nothing recorded {filter === "all" ? "yet" : "of this kind"}.</p>}
    </Panel>
  );
}

export function ReminderSettings({ canEdit, onClose }) {
  const { data, loading, error, reload } = useResource("/dispatch/desk/reminder-settings", null, {});
  const [f, setF] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const s = f || data?.settings;
  const set = (patch) => setF({ ...(f || data.settings), ...patch });
  const save = async () => {
    setBusy(true);
    try {
      await put("/dispatch/desk/reminder-settings", { settings: s, reason }, { notify: "Reminder settings saved" });
      setF(null); setReason(""); reload();
    } catch { /* the client shows it */ } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} width={720} title="Step reminders"
      footer={<>
        <button className="btn" onClick={onClose}>Close</button>
        {canEdit && <button className="btn btn--primary" disabled={busy || !f || reason.trim().length < 5} onClick={save}>{busy ? "Saving…" : "Save"}</button>}
      </>}>
      {loading && !data && <Skeleton height={200} />}
      {error && !data && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message}</div>}
      {s && (
        <>
          <p className="muted" style={{ marginTop: 0 }}>When a shipment has waited longer than the time below for its next step, the desk that owns the step is reminded — then again every {s.repeatEveryHours} h. From reminder {s.escalateAfterReminders + 1} management is told as well; after {s.stopAfterReminders} reminders it stays red on the desk without more messages, and a step waiting more than {s.ignoreOlderThanDays} days is left as backlog (shown late, not reminded). Every reminder is recorded on the shipment.</p>
          <label className="dp-check" style={{ margin: "6px 0 10px" }}><input type="checkbox" disabled={!canEdit} checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Send reminders</label>
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Step</th><th>Desk reminded</th><th className="num">Remind after (h)</th></tr></thead>
            <tbody>{data.steps.map((st) => (
              <tr key={st.key}>
                <td data-label="Step">{st.label}</td>
                <td data-label="Desk">{st.owner}</td>
                <td data-label="After (h)" className="num"><input className="input dsk-qty" inputMode="decimal" disabled={!canEdit} aria-label={`Remind after, hours — ${st.label}`} value={s.afterHours[st.key]} onChange={(e) => set({ afterHours: { ...s.afterHours, [st.key]: e.target.value } })} /></td>
              </tr>
            ))}</tbody>
          </table></div>
          <div className="dsk-form-grid">
            <Field label="Repeat every (h)"><TextInput inputMode="decimal" disabled={!canEdit} value={s.repeatEveryHours} onChange={(e) => set({ repeatEveryHours: e.target.value })} /></Field>
            <Field label="Tell management after (reminders)"><TextInput inputMode="numeric" disabled={!canEdit} value={s.escalateAfterReminders} onChange={(e) => set({ escalateAfterReminders: e.target.value })} /></Field>
            <Field label="Stop after (reminders)"><TextInput inputMode="numeric" disabled={!canEdit} value={s.stopAfterReminders} onChange={(e) => set({ stopAfterReminders: e.target.value })} /></Field>
            <Field label="Leave alone after (days)"><TextInput inputMode="numeric" disabled={!canEdit} value={s.ignoreOlderThanDays} onChange={(e) => set({ ignoreOlderThanDays: e.target.value })} /></Field>
          </div>
          {canEdit && <Field label="Why the change *"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} aria-required="true" /></Field>}
          {data.history?.length > 0 && (
            <details className="prc-history"><summary><History size={13} aria-hidden="true" /> Changes ({data.history.length})</summary>
              <ul>{data.history.map((h, i) => <li key={i}><span className="muted cr-small">{fmtDateTime(h.at)}{h.by ? ` · ${h.by}` : ""}</span> — {h.reason}</li>)}</ul>
            </details>
          )}
        </>
      )}
    </Modal>
  );
}

export function ReminderSettingsButton({ canEdit }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn btn--sm btn--ghost" onClick={() => setOpen(true)}><Settings2 size={13} aria-hidden="true" /> Reminders</button>
      {open && <ReminderSettings canEdit={canEdit} onClose={() => setOpen(false)} />}
    </>
  );
}
