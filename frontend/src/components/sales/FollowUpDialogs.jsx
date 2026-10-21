import { useEffect, useState } from "react";
import { leadsApi, followUpsApi } from "../../api/salesApi.js";
import { ErrorNote, dayTime } from "./primitives.jsx";

/**
 * Follow-up dialogs shared by the lead page, the follow-up list and the calendar: schedule (or
 * log) one, mark it done with remarks and the next action, move it with a reason.
 *
 * Outcomes are the server's (models/salesCrm.js). The screens used to offer "Wants a
 * quotation" as NEEDS_QUOTE, which the server does not know — completing with it failed.
 */

export const FOLLOWUP_TYPES = [["CALL", "Call"], ["MEETING", "Meeting"], ["SITE_VISIT", "Site visit"], ["EMAIL", "Email"], ["WHATSAPP", "WhatsApp"], ["DEMO", "Demo"], ["TASK", "Task"]];
export const OUTCOMES = [
  ["INTERESTED", "Interested"], ["QUOTE_REQUESTED", "Wants a quotation"], ["CALL_BACK", "Call back later"],
  ["NO_RESPONSE", "No response"], ["NOT_INTERESTED", "Not interested"], ["CONVERTED", "Converted"], ["LOST", "Lost"],
];
export const PRIORITIES = [["LOW", "Low"], ["NORMAL", "Normal"], ["HIGH", "High"], ["URGENT", "Urgent"]];
export const REMINDERS = [["", "No reminder"], ["0", "At the time"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["120", "2 hours before"], ["1440", "1 day before"]];

const pad = (n) => String(n).padStart(2, "0");
/** A Date as the value of <input type="datetime-local"> (the person's own clock). */
export const toLocalInput = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}`;
};
/** Ten in the morning of a day — the default time for something put on a date. */
export const atTen = (d = new Date()) => { const x = new Date(d); x.setHours(10, 0, 0, 0); return x; };
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : undefined);

function Modal({ title, onClose, children, wide = false }) {
  useEffect(() => {
    const k = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="s-modal__backdrop" onClick={onClose}>
      <div className={`s-modal${wide ? " s-modal--wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h3 className="s-modal__title">{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Picks a lead by number or company, for scheduling from the calendar. */
function LeadSearch({ value, onChange }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState([]);
  useEffect(() => {
    if (value) return undefined;
    const t = setTimeout(() => {
      leadsApi.list({ search: q || undefined, limit: 8, sort: "-updatedAt" }).then((r) => setRows(r.data || [])).catch(() => setRows([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, value]);
  if (value) {
    return (
      <div className="fu-lead">
        <span><b className="mono">{value.number}</b> {value.companyName || value.title}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onChange(null)}>Change</button>
      </div>
    );
  }
  return (
    <div className="fu-leadsearch">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Lead number or company…" autoFocus aria-label="Find the lead" />
      <ul role="listbox" aria-label="Leads">
        {rows.map((l) => (
          <li key={l._id}><button type="button" onClick={() => onChange(l)}><b className="mono">{l.number}</b> {l.companyName || l.title}<span className="s-muted"> · {String(l.stage || "").toLowerCase()}</span></button></li>
        ))}
        {!rows.length && <li className="s-muted" style={{ padding: "6px 8px" }}>No lead matches.</li>}
      </ul>
    </div>
  );
}

/**
 * Schedule a follow-up (or, with `allowLog`, log one that already happened).
 * With `lead` it is for that lead; without, the person picks one.
 */
export function ScheduleFollowUpDialog({ lead: fixedLead, start, allowLog = false, onClose, onDone }) {
  const primary = (fixedLead?.contacts || []).find((c) => c.isPrimary) || (fixedLead?.contacts || [])[0];
  const [lead, setLead] = useState(fixedLead || null);
  const [mode, setMode] = useState(allowLog ? "LOG" : "PLAN");
  const [form, setForm] = useState({
    type: "CALL", subject: "", notes: "", nextAction: "", priority: "NORMAL", reminderMinutes: "30",
    when: toLocalInput(start || (allowLog ? new Date() : atTen(new Date(Date.now() + 864e5)))),
    outcome: "INTERESTED", contactName: primary?.name || "", contactPhone: primary?.phone || primary?.mobile || "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const plan = mode === "PLAN";

  const submit = async (e) => {
    e.preventDefault();
    if (!lead) { setError(new Error("Choose the lead the follow-up is for.")); return; }
    setBusy(true);
    try {
      await leadsApi.addFollowUp(lead._id, {
        type: form.type, subject: form.subject, notes: form.notes, contactName: form.contactName, contactPhone: form.contactPhone,
        scheduledAt: fromLocalInput(form.when),
        ...(plan
          ? { status: "PLANNED", priority: form.priority, reminderMinutes: form.reminderMinutes, nextAction: form.nextAction }
          : { status: "DONE", outcome: form.outcome, completedAt: fromLocalInput(form.when) }),
      });
      await onDone?.();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <Modal title={plan ? "Schedule a follow-up" : "Log a follow-up"} onClose={onClose} wide>
      <ErrorNote error={error} />
      {allowLog && (
        <div className="s-choices">
          <label className={`s-choice ${mode === "LOG" ? "s-choice--on" : ""}`}><input type="radio" checked={mode === "LOG"} onChange={() => setMode("LOG")} /> Something that happened</label>
          <label className={`s-choice ${plan ? "s-choice--on" : ""}`}><input type="radio" checked={plan} onChange={() => { setMode("PLAN"); setForm((f) => ({ ...f, when: toLocalInput(atTen(new Date(Date.now() + 864e5))) })); }} /> Something to do later</label>
        </div>
      )}
      <form onSubmit={submit}>
        {/* Not a <label>: a label passes its click on to the first control inside it, which after
            picking is the "Change" button — the pick undid itself. */}
        {!fixedLead && <div className="s-field" role="group" aria-label="Lead"><span>Lead</span><LeadSearch value={lead} onChange={setLead} /></div>}
        <div className="s-field__row">
          <label className="s-field"><span>Type</span>
            <select value={form.type} onChange={set("type")}>{FOLLOWUP_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </label>
          <label className="s-field"><span>{plan ? "Date and time" : "When"}</span>
            <input type="datetime-local" value={form.when} onChange={set("when")} required />
          </label>
        </div>
        <label className="s-field"><span>Subject</span>
          <input value={form.subject} onChange={set("subject")} required maxLength={200} autoFocus={Boolean(fixedLead)} placeholder={plan ? "Chase the revised drawing" : "Discussed pricing on the housings"} />
        </label>
        {plan ? (
          <div className="s-field__row">
            <label className="s-field"><span>Priority</span>
              <select value={form.priority} onChange={set("priority")}>{PRIORITIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            </label>
            <label className="s-field"><span>Reminder</span>
              <select value={form.reminderMinutes} onChange={set("reminderMinutes")}>{REMINDERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            </label>
          </div>
        ) : (
          <label className="s-field"><span>Outcome</span>
            <select value={form.outcome} onChange={set("outcome")}>{OUTCOMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </label>
        )}
        <div className="s-field__row">
          <label className="s-field"><span>Contact</span><input value={form.contactName} onChange={set("contactName")} maxLength={120} /></label>
          <label className="s-field"><span>Phone</span><input value={form.contactPhone} onChange={set("contactPhone")} maxLength={40} inputMode="tel" /></label>
        </div>
        {plan && <label className="s-field"><span>Next action</span><input value={form.nextAction} onChange={set("nextAction")} maxLength={300} placeholder="Optional — what has to happen on the day" /></label>}
        <label className="s-field"><span>Notes</span><textarea rows={3} value={form.notes} onChange={set("notes")} maxLength={2000} /></label>
        <div className="s-modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? "Saving…" : plan ? "Schedule it" : "Log it"}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Mark done: outcome, remarks, the next action, and optionally the next follow-up. */
export function CompleteFollowUpDialog({ followUp, onClose, onDone }) {
  const [form, setForm] = useState({ outcome: "INTERESTED", remarks: "", nextAction: followUp.nextAction || "", next: "", nextPriority: followUp.priority || "NORMAL" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await followUpsApi.complete(followUp._id, {
        outcome: form.outcome, remarks: form.remarks, nextAction: form.nextAction,
        nextFollowUpAt: fromLocalInput(form.next), nextPriority: form.nextPriority,
      });
      await onDone?.();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Done — ${followUp.subject}`} onClose={onClose}>
      <ErrorNote error={error} />
      <form onSubmit={submit}>
        <label className="s-field"><span>How did it go?</span>
          <select value={form.outcome} onChange={set("outcome")} required>{OUTCOMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </label>
        <label className="s-field"><span>Remarks</span><textarea rows={3} value={form.remarks} onChange={set("remarks")} maxLength={2000} autoFocus placeholder="What was said" /></label>
        <label className="s-field"><span>Next action</span><input value={form.nextAction} onChange={set("nextAction")} maxLength={300} placeholder="Send the revised quotation" /></label>
        <div className="s-field__row">
          <label className="s-field"><span>Next follow-up</span><input type="datetime-local" value={form.next} onChange={set("next")} min={toLocalInput(new Date())} /></label>
          <label className="s-field"><span>Its priority</span>
            <select value={form.nextPriority} onChange={set("nextPriority")} disabled={!form.next}>{PRIORITIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </label>
        </div>
        <p className="s-muted">Leave the next follow-up blank to close this one without booking another.</p>
        <div className="s-modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? "Saving…" : "Mark done"}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Move to another time; the old time and the reason are kept with the follow-up. */
export function RescheduleDialog({ followUp, onClose, onDone }) {
  const [when, setWhen] = useState(toLocalInput(followUp.scheduledAt && new Date(followUp.scheduledAt) > new Date() ? followUp.scheduledAt : atTen(new Date(Date.now() + 864e5))));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await followUpsApi.reschedule(followUp._id, { scheduledAt: fromLocalInput(when), reason }); await onDone?.(); }
    catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Reschedule — ${followUp.subject}`} onClose={onClose}>
      <ErrorNote error={error} />
      <p className="s-muted">Now {dayTime(followUp.scheduledAt)}{followUp.rescheduled?.length ? ` · moved ${followUp.rescheduled.length} time${followUp.rescheduled.length === 1 ? "" : "s"} before` : ""}.</p>
      <form onSubmit={submit}>
        <label className="s-field"><span>New date and time</span><input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} required /></label>
        <label className="s-field"><span>Why is it moving?</span><input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} maxLength={300} placeholder="Customer asked for next week" autoFocus /></label>
        <div className="s-modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={busy || reason.trim().length < 3}>{busy ? "Saving…" : "Move it"}</button>
        </div>
      </form>
    </Modal>
  );
}
