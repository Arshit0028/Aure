import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { CalendarClock, List, Phone, Plus, X } from "lucide-react";
import { followUpsApi } from "../../api/salesApi.js";
import { useLive } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import Calendar, { viewRange } from "../../components/Calendar.jsx";
import { useCan, dayTime, ErrorNote } from "../../components/sales/primitives.jsx";
import {
  ScheduleFollowUpDialog, CompleteFollowUpDialog, RescheduleDialog, atTen, FOLLOWUP_TYPES, OUTCOMES, PRIORITIES,
} from "../../components/sales/FollowUpDialogs.jsx";
import "../../styles/followups.css";

/**
 * The follow-up calendar: every call, meeting and visit a salesperson (or their team) has
 * booked, by month, week or day. Overdue ones are red, today's and high-priority ones stand
 * out, done ones are struck through. Click a day to book one there; click one to see it, mark
 * it done with remarks and the next action, or move it with a reason.
 */

const LABEL = Object.fromEntries([...FOLLOWUP_TYPES, ...OUTCOMES, ...PRIORITIES]);
const word = (v) => LABEL[v] || String(v || "").toLowerCase().replace(/_/g, " ");
const toneOf = (f) => {
  if (f.status === "DONE") return "done";
  if (f.status === "CANCELLED") return "neutral";
  if (f.overdue) return "bad";
  if (f.priority === "URGENT" || f.priority === "HIGH") return "warn";
  return "info";
};

export default function FollowUpCalendar() {
  const can = useCan();
  const { user } = useAuth();
  const [date, setDate] = useState(new Date());
  const [view, setView] = useState("month");
  const [filters, setFilters] = useState({ status: "OPEN", priority: "", type: "", mine: false, q: "", overdue: false });
  const [data, setData] = useState({ events: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [summary, setSummary] = useState(null);
  const [open, setOpen] = useState(null);
  const [dialog, setDialog] = useState(null);

  const range = viewRange(date, view);
  const params = useMemo(() => ({
    from: range.from.toISOString(), to: range.to.toISOString(),
    status: filters.status, priority: filters.priority || undefined, type: filters.type || undefined,
    owner: filters.mine ? user?.id || user?._id : undefined, q: filters.q.trim() || undefined,
    overdue: filters.overdue ? "true" : undefined,
  }), [range.from.getTime(), range.to.getTime(), filters, user]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    try {
      const [cal, sum] = await Promise.all([followUpsApi.calendar(params), followUpsApi.summary()]);
      setData(cal.data || { events: [] });
      setSummary(sum.data);
      setError(null);
    } catch (err) { setError(err); } finally { setLoading(false); }
  }, [params]);
  useEffect(() => { const t = setTimeout(() => load(), filters.q ? 250 : 0); return () => clearTimeout(t); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  useLive(["FollowUp", "sales"], () => load({ quiet: true }));

  const events = useMemo(() => (data.events || []).map((f) => ({
    id: f._id, start: f.scheduledAt, title: `${f.lead?.companyName || f.lead?.number || ""}${f.lead ? " — " : ""}${f.subject}`,
    meta: [word(f.type), f.owner?.name, f.priority !== "NORMAL" ? word(f.priority) : null, f.overdue ? "overdue" : f.status !== "PLANNED" ? word(f.status) : null].filter(Boolean).join(" · "),
    tone: toneOf(f), f,
  })), [data]);
  const current = open ? (data.events || []).find((f) => f._id === open._id) || open : null;
  const setF = (k, v) => setFilters((x) => ({ ...x, [k]: v }));
  const after = async () => { setDialog(null); await load({ quiet: true }); };
  const cancel = async (f) => {
    const reason = window.prompt(`Cancel ${f.number}? Say why (kept with the follow-up).`);
    if (!reason || reason.trim().length < 3) return;
    try { await followUpsApi.cancel(f._id, reason.trim()); setOpen(null); await load({ quiet: true }); } catch (err) { setError(err); }
  };
  const mayEdit = can("sales.followup.edit");

  return (
    <div className="page fu-page">
      <header className="s-dash__head">
        <div>
          <h1>Follow-up calendar</h1>
          <p className="s-muted">Calls, meetings and visits booked against leads. Click a day to book one; click one to work it.</p>
        </div>
        <div className="s-dash__range">
          <Link className="btn btn--ghost btn--sm" to="/sales/followups"><List size={14} /> List</Link>
          {can("sales.followup.create") && <button type="button" className="btn btn--primary btn--sm" onClick={() => setDialog({ type: "schedule", start: atTen(new Date(Date.now() + 864e5)) })}><Plus size={14} /> Schedule</button>}
        </div>
      </header>

      {summary && (
        <div className="fu-summary" role="group" aria-label="Follow-ups at a glance">
          <button type="button" className={`fu-stat fu-stat--bad${filters.overdue ? " is-on" : ""}`} onClick={() => setFilters((x) => ({ ...x, overdue: !x.overdue, status: "OPEN" }))} disabled={!summary.overdue && !filters.overdue}>
            <b>{summary.overdue}</b> overdue
          </button>
          <button type="button" className="fu-stat fu-stat--warn" onClick={() => { setDate(new Date()); setView("day"); setF("overdue", false); }}><b>{summary.today}</b> still due today</button>
          <button type="button" className="fu-stat" onClick={() => { setDate(new Date()); setView("week"); setF("overdue", false); }}><b>{summary.upcoming}</b> in the next 7 days</button>
        </div>
      )}

      <div className="s-filters fu-filters">
        <input className="s-input" placeholder="Company, lead, subject or contact…" value={filters.q} onChange={(e) => setF("q", e.target.value)} aria-label="Search follow-ups" />
        <select value={filters.status} onChange={(e) => setF("status", e.target.value)} aria-label="Status" disabled={filters.overdue}>
          <option value="OPEN">Open</option><option value="DONE">Done</option><option value="CANCELLED">Cancelled</option><option value="ALL">Everything</option>
        </select>
        <select value={filters.priority} onChange={(e) => setF("priority", e.target.value)} aria-label="Priority">
          <option value="">Any priority</option>{PRIORITIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select value={filters.type} onChange={(e) => setF("type", e.target.value)} aria-label="Type">
          <option value="">Any type</option>{FOLLOWUP_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <label className="s-check"><input type="checkbox" checked={filters.mine} onChange={(e) => setF("mine", e.target.checked)} /> Mine only</label>
      </div>

      <ErrorNote error={error} onRetry={() => load()} />

      <div className="card"><div className="card__body">
        <Calendar
          date={date}
          view={view}
          onNavigate={(d, v) => { setDate(d); setView(v); }}
          events={events}
          loading={loading}
          onEvent={(e) => setOpen(e.f)}
          onSlot={can("sales.followup.create") ? (d) => setDialog({ type: "schedule", start: atTen(d) }) : undefined}
        />
        <div className="fu-legend" aria-hidden="true">
          <span><i className="cal-dot cal-dot--bad" /> overdue</span>
          <span><i className="cal-dot cal-dot--warn" /> high / urgent</span>
          <span><i className="cal-dot" /> planned</span>
          <span><i className="cal-dot cal-dot--done" /> done</span>
        </div>
      </div></div>

      <AnimatePresence>
        {current && (
          <motion.aside key={current._id} className="fu-panel" role="dialog" aria-modal="false" aria-label={current.subject}
            initial={{ x: 40, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 40, opacity: 0 }} transition={{ duration: 0.18 }}>
            <div className="fu-panel__head">
              <div>
                <div className="s-muted mono">{current.number}</div>
                <h2>{current.subject}</h2>
              </div>
              <button type="button" className="btn btn--ghost btn--sm" aria-label="Close" onClick={() => setOpen(null)}><X size={16} /></button>
            </div>
            <div className="fu-tags">
              <span className={`fu-tag fu-tag--${toneOf(current)}`}>{current.overdue ? "Overdue" : word(current.status)}</span>
              <span className="fu-tag">{word(current.type)}</span>
              <span className={`fu-tag${["HIGH", "URGENT"].includes(current.priority) ? " fu-tag--warn" : ""}`}>{word(current.priority)} priority</span>
              {current.outcome && current.outcome !== "PENDING" && <span className="fu-tag fu-tag--good">{word(current.outcome)}</span>}
            </div>
            <dl className="fu-facts">
              <dt>When</dt><dd><CalendarClock size={13} /> {dayTime(current.scheduledAt)}</dd>
              <dt>Lead</dt><dd>{current.lead ? <Link to={`/sales/leads/${current.lead._id}`}><b className="mono">{current.lead.number}</b> {current.lead.companyName || current.lead.title}</Link> : "—"}</dd>
              {current.customer && <><dt>Customer</dt><dd>{current.customer.name}</dd></>}
              <dt>Salesperson</dt><dd>{current.owner?.name || "—"}</dd>
              {(current.contactName || current.contactPhone) && <><dt>Contact</dt><dd>{current.contactName}{current.contactPhone && <> · <a href={`tel:${current.contactPhone}`}><Phone size={12} /> {current.contactPhone}</a></>}</dd></>}
              {current.reminderAt && <><dt>Reminder</dt><dd>{dayTime(current.reminderAt)}</dd></>}
              {current.nextAction && <><dt>Next action</dt><dd>{current.nextAction}</dd></>}
              {current.notes && <><dt>Notes</dt><dd className="fu-pre">{current.notes}</dd></>}
              {current.completionNotes && <><dt>Remarks</dt><dd className="fu-pre">{current.completionNotes}</dd></>}
              {current.cancelReason && <><dt>Cancelled</dt><dd>{current.cancelReason}</dd></>}
            </dl>
            {current.rescheduled?.length > 0 && (
              <div className="fu-history">
                <h3>Moved {current.rescheduled.length} time{current.rescheduled.length === 1 ? "" : "s"}</h3>
                <ul>{current.rescheduled.slice().reverse().map((r, i) => <li key={i}>{dayTime(r.from)} → {dayTime(r.to)} · {r.reason}{r.byName ? ` · ${r.byName}` : ""}</li>)}</ul>
              </div>
            )}
            {["PLANNED", "OVERDUE"].includes(current.status) && mayEdit && (
              <div className="fu-actions">
                <button type="button" className="btn btn--primary btn--sm" onClick={() => setDialog({ type: "complete", f: current })}>Mark done</button>
                <button type="button" className="btn btn--sm" onClick={() => setDialog({ type: "reschedule", f: current })}>Reschedule</button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => cancel(current)}>Cancel it</button>
              </div>
            )}
          </motion.aside>
        )}
      </AnimatePresence>

      {dialog?.type === "schedule" && <ScheduleFollowUpDialog start={dialog.start} onClose={() => setDialog(null)} onDone={after} />}
      {dialog?.type === "complete" && <CompleteFollowUpDialog followUp={dialog.f} onClose={() => setDialog(null)} onDone={async () => { setOpen(null); await after(); }} />}
      {dialog?.type === "reschedule" && <RescheduleDialog followUp={dialog.f} onClose={() => setDialog(null)} onDone={after} />}
    </div>
  );
}

