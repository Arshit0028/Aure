import { useEffect, useMemo, useState } from "react";
import { Factory, Fingerprint, Download, Save, Check, X, Trash2, Plus } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import Calendar, { dayKey, viewRange } from "../../components/Calendar.jsx";
import UpcomingHolidays from "../../components/UpcomingHolidays.jsx";
import { parseHolidayList } from "./holidayList.js";

/** Attendance, leave, holidays, leave types and self-service. */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const Pill = ({ s }) => <span className={`hr-pill hr-pill--${String(s).toLowerCase()}`}>{String(s).replace("_", " ").toLowerCase()}</span>;
const STATUSES = [["PRESENT", "Present"], ["ABSENT", "Absent"], ["HALF_DAY", "Half day"], ["ON_DUTY", "On duty"], ["WEEKLY_OFF", "Weekly off"], ["HOLIDAY", "Holiday"]];
const csvCell = (v) => {
  const s = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const downloadCsv = (filename, headers, rows) => {
  const csv = [headers.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
};

export function HrAttendance() {
  const { can } = useAuth();
  const toast = useToast();
  const [view, setView] = useState("day");
  const [day, setDay] = useState(today());
  const [month, setMonth] = useState(today().slice(0, 7));
  const [plant, setPlant] = useState("");
  const { data: ref } = useResource("/hr/reference");
  const { data: reg, reload } = useResource(view === "day" ? "/hr/attendance/day" : null, { day, plant: plant || undefined });
  const { data: sum } = useResource(view === "month" ? "/hr/attendance/month" : null, { month, plant: plant || undefined });
  const [edits, setEdits] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => setEdits({}), [day, plant]);
  const [exceptions, setExceptions] = useState(false);
  const rows = reg?.day === day && (reg.plant || "") === plant ? reg.rows : [];
  const visible = exceptions ? rows.filter(r => !r.expected && (!r.record || r.record.status === "ABSENT" || Boolean(r.record.inTime) !== Boolean(r.record.outTime))) : rows;
  const maySwitch = () => !busy && (!Object.keys(edits).length || window.confirm("Discard unsaved attendance edits?"));
  const valueOf = (r) => edits[r.employee._id]?.status ?? r.record?.status ?? r.expected ?? "";
  const setRow = (id, patch) => setEdits((x) => ({ ...x, [id]: { ...(x[id] || {}), ...patch } }));
  const dayStats = useMemo(() => {
    const s = { total: rows.length, present: 0, half: 0, leave: 0, absent: 0, off: 0, unmarked: 0 };
    for (const r of rows) {
      const st = edits[r.employee._id]?.status ?? r.record?.status ?? r.expected ?? "";
      if (st === "PRESENT" || st === "ON_DUTY") s.present += 1;
      else if (st === "HALF_DAY") s.half += 1;
      else if (st === "LEAVE") s.leave += 1;
      else if (st === "ABSENT") s.absent += 1;
      else if (st === "WEEKLY_OFF" || st === "HOLIDAY") s.off += 1;
      else s.unmarked += 1;
    }
    return s;
  }, [rows, edits]);
  const save = async () => {
    const entries = Object.entries(edits).filter(([, v]) => v.status).map(([employee, v]) => ({ employee, ...v }));
    if (!entries.length) return;
    setBusy(true);
    try { const r = unwrap(await api.put("/hr/attendance/day", { day, entries })); toast.success(`${r.saved} saved${r.skipped ? ` · ${r.skipped} on approved leave unchanged` : ""}`); setEdits({}); reload(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const markAllPresent = () => { const x = {}; visible.forEach((r) => { if (!r.record && !r.expected && !edits[r.employee._id]) x[r.employee._id] = { status: "PRESENT" }; }); setEdits((e) => ({ ...e, ...x })); };
  const fromProduction = async () => {
    setBusy(true);
    try { const r = unwrap(await api.post("/hr/attendance/from-production", { day, plant: plant || undefined })); toast.success(`${r.marked} marked present from production bookings${r.unlinked ? ` · ${r.unlinked} operator login(s) not linked to an employee` : ""}`); reload(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const fromBiometric = async () => {
    setBusy(true);
    try {
      const r = unwrap(await api.post("/hr/attendance/from-biometric", { day, plant: plant || undefined }));
      if (r.configured === false) toast.info("Biometric sync is not configured for this environment yet.");
      else toast.success(`${r.marked} synced from biometric${r.skippedExisting ? ` · ${r.skippedExisting} already marked` : ""}${r.unmatched ? ` · ${r.unmatched} OnTime code(s) not matched to HR` : ""}`);
      reload();
    } catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const exportMuster = () => {
    if (!sum?.rows?.length) return;
    downloadCsv(
      `attendance-muster-${sum.month}.csv`,
      ["Code", "Employee", "Department", "Present", "Half Day", "On Duty", "Paid Leave", "LOP (Unpaid)", "Absent", "Marked Off/Holiday", "Unmarked", "Worked Hours", "Paid Days"],
      sum.rows.map((r) => [
        r.employee.code, r.employee.name, r.employee.department || "",
        r.PRESENT, r.HALF_DAY, r.ON_DUTY,
        r.paidLeave ?? r.LEAVE, r.unpaidLeave ?? 0,
        r.ABSENT, r.WEEKLY_OFF + r.HOLIDAY, r.unmarked, r.workedHours ?? 0, r.paidDays,
      ]),
    );
    toast.success(`Exported ${sum.rows.length} row(s) for ${sum.month}`);
  };
  return (
    <div className="hr-page">
      <header className="hr-head">
        <div>
          <h1>Attendance</h1>
          <p className="hr-muted">One record per person per day (India time). Sync punches from OnTime biometric, pull production bookings, or mark directly.</p>
        </div>
        {view === "month" && sum?.rows?.length > 0 && (
          <div className="hr-actions">
            <button className="btn" onClick={exportMuster}><Download size={14} /> Export muster CSV</button>
          </div>
        )}
      </header>
      <div className="hr-tabs"><button className={`hr-tab${view === "day" ? " is-on" : ""}`} onClick={() => setView("day")}>Daily register</button><button className={`hr-tab${view === "month" ? " is-on" : ""}`} onClick={() => setView("month")}>Month summary (Muster)</button></div>
      <div className="hr-card">
        <div className="hr-toolbar">
          {view === "day" ? <input className="input" type="date" value={day} max={today()} onChange={(e) => maySwitch() && setDay(e.target.value)} /> : <input className="input" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />}
          <select className="input" value={plant} onChange={(e) => maySwitch() && setPlant(e.target.value)}><option value="">All plants</option>{ref?.plants?.map((p) => <option key={p._id} value={p._id}>{p.code}</option>)}</select>
          {view === "day" && <label className="hr-small"><input type="checkbox" checked={exceptions} onChange={e => setExceptions(e.target.checked)} /> Unmarked, absent or incomplete times</label>}
          {view === "day" && can("hr.update") && <>
            <button className="btn" disabled={busy} onClick={fromBiometric}><Fingerprint size={14} /> Sync from biometric</button>
            <button className="btn" disabled={busy} onClick={fromProduction}><Factory size={14} /> From production</button>
            <button className="btn" disabled={busy} onClick={markAllPresent}>Mark unmarked present</button>
            <button className="btn btn--primary" disabled={busy || !Object.keys(edits).length} onClick={save}><Save size={14} /> Save {Object.keys(edits).length || ""}</button>
          </>}
        </div>
        {view === "day" && rows.length > 0 && (
          <div className="hr-summary-strip" aria-label="Day register summary">
            <span className="hr-summary-pill">On roll <b>{dayStats.total}</b></span>
            <span className="hr-summary-pill hr-summary-pill--ok">Present <b>{dayStats.present}</b></span>
            {dayStats.half > 0 && <span className="hr-summary-pill hr-summary-pill--warn">Half day <b>{dayStats.half}</b></span>}
            {dayStats.leave > 0 && <span className="hr-summary-pill hr-summary-pill--info">On leave <b>{dayStats.leave}</b></span>}
            {dayStats.absent > 0 && <span className="hr-summary-pill hr-summary-pill--bad">Absent <b>{dayStats.absent}</b></span>}
            {dayStats.off > 0 && <span className="hr-summary-pill">Off / holiday <b>{dayStats.off}</b></span>}
            {dayStats.unmarked > 0 && (
              <button type="button" className="hr-summary-pill hr-summary-pill--warn" onClick={() => setExceptions((x) => !x)}>
                Unmarked <b>{dayStats.unmarked}</b>
              </button>
            )}
          </div>
        )}
        {view === "day" && (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>Code</th><th>Name</th><th>Department</th><th>Shift</th><th>Status</th><th>In</th><th>Out</th><th>Remarks</th><th>Source</th></tr></thead>
            <tbody>{visible.map((r) => {
              const lockedLeave = r.record?.source === "LEAVE";
              const e = edits[r.employee._id] || {};
              return (
                <tr key={r.employee._id} className={e.status ? "hr-edited" : ""}>
                  <td className="hr-mono">{r.employee.code}</td><td><strong>{r.employee.name}</strong></td><td className="hr-small">{r.employee.department || "—"}</td><td className="hr-small">{r.employee.shift || "—"}</td>
                  <td>{lockedLeave ? <Pill s="LEAVE" /> : (
                    <select className="input" disabled={busy || !can("hr.update")} value={valueOf(r)} onChange={(x) => setRow(r.employee._id, { status: x.target.value })}>
                      <option value="">— not marked —</option>{STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>)}{r.holiday && <div className="hr-small hr-muted">{r.holiday}</div>}</td>
                  <td><input className="input hr-time" type="time" disabled={busy || lockedLeave || !can("hr.update")} value={e.inTime ?? r.record?.inTime ?? ""} onChange={(x) => setRow(r.employee._id, { inTime: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td><input className="input hr-time" type="time" disabled={busy || lockedLeave || !can("hr.update")} value={e.outTime ?? r.record?.outTime ?? ""} onChange={(x) => setRow(r.employee._id, { outTime: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td><input className="input" disabled={busy || lockedLeave || !can("hr.update")} value={e.remarks ?? r.record?.remarks ?? ""} onChange={(x) => setRow(r.employee._id, { remarks: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td className="hr-small">{r.record?.source ? <Pill s={r.record.source} /> : <span className="hr-muted">{r.expected ? "calendar" : "—"}</span>}</td>
                </tr>);
            })}</tbody>
          </table></div>
        )}
        {view === "month" && sum && (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>Code</th><th>Name</th><th className="r">Present</th><th className="r">Half</th><th className="r">On duty</th><th className="r">Paid leave</th><th className="r">LOP</th><th className="r">Absent</th><th className="r">Off / hol</th><th className="r">Unmarked</th><th className="r">Hours</th><th className="r">Paid days</th></tr></thead>
            <tbody>{sum.rows.map((r) => (
              <tr key={r.employee._id}>
                <td className="hr-mono">{r.employee.code}</td>
                <td><strong>{r.employee.name}</strong>{r.employee.department && <div className="hr-small hr-muted">{r.employee.department}</div>}</td>
                <td className="r">{r.PRESENT}</td>
                <td className="r">{r.HALF_DAY}</td>
                <td className="r">{r.ON_DUTY}</td>
                <td className="r">{r.paidLeave ?? r.LEAVE}</td>
                <td className={`r${r.unpaidLeave ? " hr-warn-text" : ""}`}>{r.unpaidLeave ?? 0}</td>
                <td className="r">{r.ABSENT}</td>
                <td className="r">{r.WEEKLY_OFF + r.HOLIDAY}</td>
                <td className={`r${r.unmarked ? " hr-warn-text" : ""}`}>{r.unmarked}</td>
                <td className="r hr-small">{r.workedHours ? `${r.workedHours}h` : "—"}</td>
                <td className="r"><strong>{r.paidDays}</strong></td>
              </tr>
            ))}</tbody>
          </table><p className="hr-muted hr-small">{sum.days} day(s) of {sum.month} elapsed. Unmarked excludes weekly offs, company holidays, and pre-joining / post-exit days. Paid days = present + half days + on duty + marked offs/holidays + paid leave (unpaid LOP excluded).</p></div>
        )}
      </div>
    </div>
  );
}

function LeaveForm({ employees, types, onDone, self = false }) {
  const toast = useToast();
  const [f, setF] = useState({ employee: "", type: "", from: today(), to: today(), halfDay: false, reason: "" });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try { await api.post(self ? "/hr/me/leave" : "/hr/leave", { ...f, to: f.halfDay ? f.from : f.to }); toast.success("Leave applied"); setF({ ...f, reason: "" }); onDone?.(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  return (
    <div className="hr-card hr-inline">
      {!self && <select className="input" value={f.employee} onChange={(e) => setF({ ...f, employee: e.target.value })}><option value="">Employee…</option>{employees.map((e) => <option key={e._id} value={e._id}>{e.code} — {e.name}</option>)}</select>}
      <select className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}><option value="">Leave type…</option>{types.map((t) => <option key={t._id} value={t._id}>{t.code} — {t.name}</option>)}</select>
      <input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value, to: e.target.value > f.to ? e.target.value : f.to })} />
      {!f.halfDay && <input className="input" type="date" value={f.to} min={f.from} onChange={(e) => setF({ ...f, to: e.target.value })} />}
      <label className="hr-small"><input type="checkbox" checked={f.halfDay} onChange={(e) => setF({ ...f, halfDay: e.target.checked })} /> Half day</label>
      <input className="input" style={{ flex: 1, minWidth: 180 }} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="Reason" />
      <button className="btn btn--primary" disabled={busy || (!self && !f.employee) || !f.type || f.reason.trim().length < 3} onClick={submit}><Plus size={14} /> Apply</button>
    </div>
  );
}

export function HrLeave() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState("PENDING");
  const { data, reload } = useResource("/hr/leave", { status });
  const { data: types } = useResource("/hr/leave-types");
  const { data: emps } = useResource(can("hr.create") ? "/hr/employees" : null, { status: "CURRENT" });
  const [notes, setNotes] = useState({});
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const decide = async (l, approve) => {
    try { await api.post(`/hr/leave/${l._id}/decision`, { approve, note: notes[l._id] }); toast.success(approve ? "Approved — attendance updated & employee notified" : "Rejected — employee notified"); reload(); }
    catch (x) { toast.error(err(x)); }
  };
  const submitCancel = async () => {
    if (!cancelTarget) return;
    setCancelBusy(true);
    try {
      await api.post(`/hr/leave/${cancelTarget._id}/cancel`, { reason: cancelReason.trim() || "Cancelled by HR" });
      toast.success("Cancelled — attendance cleared");
      setCancelTarget(null);
      setCancelReason("");
      reload();
    } catch (x) { toast.error(err(x)); } finally { setCancelBusy(false); }
  };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Leave</h1><p className="hr-muted">Requests from everyone. Approving writes the leave into attendance and notifies the employee; balances follow the leave year (April–March).</p></div></header>
      {can("hr.create") && <LeaveForm employees={Array.isArray(emps) ? emps : []} types={types || []} onDone={reload} />}
      <div className="hr-card">
        <div className="hr-toolbar">{["PENDING", "APPROVED", "REJECTED", "CANCELLED", "ALL"].map((s) => <button key={s} className={`chip${status === s ? " is-on" : ""}`} onClick={() => setStatus(s)}>{s.toLowerCase()}</button>)}</div>
        {!(data || []).length ? <p className="hr-empty">Nothing here.</p> : (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>No.</th><th>Employee</th><th>Type</th><th>Dates</th><th className="r">Days</th><th>Reason</th><th>Status</th><th /></tr></thead>
            <tbody>{data.map((l) => (
              <tr key={l._id}>
                <td className="hr-mono">{l.number}</td><td><strong>{l.employee?.name}</strong> <span className="hr-muted hr-small">{l.employee?.code}</span></td><td><span className="hr-pill">{l.typeCode}</span></td>
                <td>{l.status === "PENDING" && l.createdAt && <div className="hr-muted hr-small">Waiting {Math.max(0, Math.floor((Date.now() - Date.parse(l.createdAt)) / 86400000))} days</div>}{l.from}{l.to !== l.from ? ` → ${l.to}` : ""}{l.halfDay ? " (½)" : ""}</td><td className="r">{l.days}</td><td className="hr-small">{l.reason}</td>
                <td><Pill s={l.status} />{l.decidedByName && <div className="hr-small hr-muted">{l.decidedByName}{l.decisionNote ? `: ${l.decisionNote}` : ""}</div>}</td>
                <td className="hr-row-actions">
                  {l.status === "PENDING" && <>
                    <input className="input" placeholder="Note" value={notes[l._id] || ""} onChange={(e) => setNotes({ ...notes, [l._id]: e.target.value })} />
                    <button className="btn btn--sm btn--primary" onClick={() => decide(l, true)}><Check size={13} /> Approve</button>
                    <button className="btn btn--sm" onClick={() => decide(l, false)}><X size={13} /> Reject</button>
                  </>}
                  {["PENDING", "APPROVED"].includes(l.status) && can("hr.approve") && <button className="btn btn--sm" onClick={() => { setCancelTarget(l); setCancelReason(""); }}>Cancel</button>}
                </td>
              </tr>))}</tbody>
          </table></div>
        )}
      </div>
      {cancelTarget && (
        <div className="hr-modal" role="dialog" aria-modal="true" aria-label="Cancel leave request">
          <div className="hr-modal__box" style={{ maxWidth: 460 }}>
            <div className="hr-modal__head">
              <strong>Cancel {cancelTarget.number}</strong>
              <button className="btn btn--ghost btn--sm" onClick={() => setCancelTarget(null)} aria-label="Close"><X size={14} /></button>
            </div>
            <p className="hr-muted hr-small" style={{ marginTop: 8 }}>
              Cancelling this leave for <strong>{cancelTarget.employee?.name}</strong> ({cancelTarget.from}{cancelTarget.to !== cancelTarget.from ? ` → ${cancelTarget.to}` : ""}) will also clear any leave attendance rows.
            </p>
            <label className="hr-field" style={{ marginTop: 12 }}>
              <span>Reason for cancellation</span>
              <input className="input" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="e.g. Employee returned early / plan changed" autoFocus />
            </label>
            <div className="hr-modal__actions">
              <button className="btn" onClick={() => setCancelTarget(null)} disabled={cancelBusy}>Keep leave</button>
              <button className="btn btn--primary" onClick={submitCancel} disabled={cancelBusy}>{cancelBusy ? "Cancelling…" : "Confirm cancel"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const HOL_KINDS = [["NATIONAL", "National"], ["FESTIVAL", "Festival"], ["OPTIONAL", "Optional"]];
const HOL_TONE = { NATIONAL: "bad", FESTIVAL: "warn", OPTIONAL: "neutral" };
const groupHolidays = (rows) => {
  const m = new Map();
  for (const h of rows || []) {
    const k = `${h.day}|${h.name}`;
    const g = m.get(k) || { key: k, day: h.day, name: h.name, kind: h.kind, note: h.note || "", departments: h.departments || [], rows: [] };
    g.rows.push(h);
    m.set(k, g);
  }
  return [...m.values()];
};
const longDay = (day) => new Date(`${day}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short", year: "numeric" });

export function HrHolidays() {
  const { can } = useAuth();
  const toast = useToast();
  const manage = can("hr.update");
  const [year, setYear] = useState(today().slice(0, 4));
  const [view, setView] = useState("list");
  const [cal, setCal] = useState({ date: new Date(), view: "month" });
  const { data, loading, reload } = useResource("/hr/holidays", { year });
  const range = viewRange(cal.date, cal.view);
  const calTo = new Date(range.to.getTime() - 864e5);
  const { data: calData, loading: calLoading, reload: reloadCal } = useResource(view === "calendar" ? "/hr/holidays" : null, { from: dayKey(range.from), to: dayKey(calTo) }, { skip: view !== "calendar" });
  const { data: ref } = useResource(can("hr.read") ? "/hr/reference" : null);
  const blank = { day: "", name: "", kind: "FESTIVAL", plants: [], departments: [], note: "" };
  const [f, setF] = useState(blank);
  const [edit, setEdit] = useState(null);
  const [paste, setPaste] = useState(null);
  const [pasteResult, setPasteResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => groupHolidays(data), [data]);
  const calGroups = useMemo(() => groupHolidays(calData), [calData]);
  const parsed = useMemo(() => (paste == null ? [] : parseHolidayList(paste)), [paste]);
  const depts = ref?.departments || [];
  const plants = ref?.plants || [];
  const refresh = () => { reload(); if (view === "calendar") reloadCal(); };
  const toggle = (list, id) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const outcome = (r) => [
    `${r.added} plant${r.added === 1 ? "" : "s"} added`,
    r.alreadyHoliday ? `${r.alreadyHoliday} already had a holiday that day` : "",
    r.notYourPlants ? `${r.notYourPlants} not in your plants` : "",
  ].filter(Boolean).join(" · ");

  const add = async () => {
    setBusy(true);
    try { const r = unwrap(await api.post("/hr/holidays", f)); toast.success(outcome(r)); setF({ ...blank, kind: f.kind, plants: f.plants, departments: f.departments }); refresh(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const startEdit = (g) => setEdit({ key: g.key, id: g.rows[0]._id, day: g.day, name: g.name, kind: g.kind, note: g.note || "", departments: (g.departments || []).map((d) => String(d._id || d)), plants: g.rows.length });
  const saveEdit = async () => {
    setBusy(true);
    try {
      const r = unwrap(await api.patch(`/hr/holidays/${edit.id}`, { day: edit.day, name: edit.name, kind: edit.kind, note: edit.note, departments: edit.departments, everyPlant: true }));
      toast.success(`Saved for ${r.updated} plant${r.updated === 1 ? "" : "s"}`); setEdit(null); refresh();
    } catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const removeOne = async (h) => { if (!window.confirm(`Remove ${h.name} (${h.day}) for ${h.plant?.code}?`)) return; try { await api.delete(`/hr/holidays/${h._id}`); refresh(); } catch (x) { toast.error(err(x)); } };
  const removeAll = async (g) => {
    if (!window.confirm(`Remove ${g.name} (${g.day}) from ${g.rows.length === 1 ? g.rows[0].plant?.code : `all ${g.rows.length} plants`}?`)) return;
    try { const r = unwrap(await api.delete(`/hr/holidays/${g.rows[0]._id}`, { params: { everyPlant: "1" } })); toast.success(`Removed from ${r.removed} plant${r.removed === 1 ? "" : "s"}`); setEdit(null); refresh(); } catch (x) { toast.error(err(x)); }
  };
  const addList = async () => {
    const rows = parsed.filter((r) => r.ok).map(({ day, name, kind }) => ({ day, name, kind }));
    if (!rows.length) return;
    setBusy(true);
    try {
      const r = unwrap(await api.post("/hr/holidays/bulk", { rows, plants: f.plants, departments: f.departments }));
      setPasteResult(r);
      toast.success(`${r.added} added${r.already ? ` · ${r.already} already on the calendar` : ""}${r.errors ? ` · ${r.errors} not added` : ""}`);
      refresh();
    } catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const scope = (g) => (g.departments || []).map((d) => d.name || d.code).filter(Boolean).join(", ");

  const editor = () => (
    <div className="hr-hol-edit">
      <input className="input" type="date" value={edit.day} onChange={(e) => setEdit({ ...edit, day: e.target.value })} aria-label="Date" />
      <input className="input" style={{ flex: 1, minWidth: 160 }} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} aria-label="Holiday" />
      <select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })} aria-label="Type">{HOL_KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Note (optional)" value={edit.note} maxLength={200} onChange={(e) => setEdit({ ...edit, note: e.target.value })} aria-label="Note" />
      {depts.length > 0 && (
        <div className="hr-hol-depts" role="group" aria-label="Departments">
          <span className="hr-small hr-muted">Departments:</span>
          <button type="button" className={`hr-hol-dept${edit.departments.length ? "" : " is-on"}`} onClick={() => setEdit({ ...edit, departments: [] })}>All</button>
          {depts.map((d) => <button key={d._id} type="button" className={`hr-hol-dept${edit.departments.includes(String(d._id)) ? " is-on" : ""}`} onClick={() => setEdit({ ...edit, departments: toggle(edit.departments, String(d._id)) })}>{d.name}</button>)}
        </div>
      )}
      <div className="hr-actions">
        <button className="btn btn--primary btn--sm" disabled={busy || !edit.day || !edit.name.trim()} onClick={saveEdit}><Save size={13} /> Save{edit.plants > 1 ? ` for ${edit.plants} plants` : ""}</button>
        <button className="btn btn--sm" onClick={() => setEdit(null)}>Cancel</button>
      </div>
    </div>
  );

  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Holidays</h1><p className="hr-muted">The company holiday master. Every dashboard's "Upcoming holidays" reads from here; holidays don't count as leave days and show on the attendance register.</p></div>
        <div className="hr-actions">
          <div className="cal__views" role="tablist" aria-label="Show as">
            {[["list", "List"], ["calendar", "Calendar"]].map(([v, l]) => <button key={v} type="button" role="tab" aria-selected={view === v} className={`cal__view${view === v ? " is-on" : ""}`} onClick={() => setView(v)}>{l}</button>)}
          </div>
          {view === "list" && <input className="input" type="number" style={{ width: 100 }} value={year} onChange={(e) => setYear(e.target.value)} aria-label="Year" />}
          {manage && paste == null && <button className="btn" onClick={() => { setPaste(""); setPasteResult(null); }}>Paste a list</button>}
        </div>
      </header>

      {manage && (
        <div className="hr-card hr-hol-form">
          <div className="hr-inline">
            <input className="input" type="date" value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} aria-label="Date" />
            <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Holiday" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} aria-label="Holiday" />
            <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} aria-label="Type">{HOL_KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            <input className="input" style={{ flex: 1, minWidth: 140 }} placeholder="Note (optional)" maxLength={200} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} aria-label="Note" />
            <button className="btn btn--primary" disabled={busy || !f.day || !f.name.trim()} onClick={add}><Plus size={14} /> Add</button>
          </div>
          <div className="hr-hol-depts" role="group" aria-label="Plants">
            <span className="hr-small hr-muted">Plants:</span>
            <button type="button" className={`hr-hol-dept${f.plants.length ? "" : " is-on"}`} onClick={() => setF({ ...f, plants: [] })}>{ref?.allPlants === false ? "All my plants" : "All plants"}</button>
            {plants.map((p) => <button key={p._id} type="button" className={`hr-hol-dept${f.plants.includes(String(p._id)) ? " is-on" : ""}`} onClick={() => setF({ ...f, plants: toggle(f.plants, String(p._id)) })}>{p.code}</button>)}
          </div>
          {depts.length > 0 && (
            <div className="hr-hol-depts" role="group" aria-label="Departments">
              <span className="hr-small hr-muted">Departments:</span>
              <button type="button" className={`hr-hol-dept${f.departments.length ? "" : " is-on"}`} onClick={() => setF({ ...f, departments: [] })}>All</button>
              {depts.map((d) => <button key={d._id} type="button" className={`hr-hol-dept${f.departments.includes(String(d._id)) ? " is-on" : ""}`} onClick={() => setF({ ...f, departments: toggle(f.departments, String(d._id)) })}>{d.name}</button>)}
            </div>
          )}
        </div>
      )}

      {manage && paste != null && (
        <div className="hr-card">
          <h2>Paste the year's holiday list</h2>
          <p className="hr-small hr-muted">One holiday a line — date, holiday, type — copied from the holiday circular or a spreadsheet. Dates like 26-01-2026, 26/01/2026, 2026-01-26 or 26 Jan 2026. Type is National, Festival or Optional (Festival if left out). They go to the plants and departments chosen above. A day that is already a holiday is reported, not added twice.</p>
          <textarea className="input hr-hol-paste" rows={6} value={paste} onChange={(e) => { setPaste(e.target.value); setPasteResult(null); }} placeholder={"26-01-2026\tRepublic Day\tNational\n15-08-2026\tIndependence Day\tNational"} aria-label="Holiday list" />
          {parsed.length > 0 && (
            <div className="hr-table-wrap" style={{ maxHeight: 280 }}>
              <table className="hr-table"><thead><tr><th>#</th><th>Date</th><th>Holiday</th><th>Type</th><th /></tr></thead>
                <tbody>{parsed.map((r) => {
                  const res = pasteResult?.rows?.find((x) => x.day === r.day && x.name === r.name);
                  return (
                    <tr key={r.line} className={r.ok ? "" : "hr-hol-bad"}>
                      <td className="hr-small">{r.line}</td>
                      <td>{r.day ? longDay(r.day) : <span className="hr-warn-text">date not read</span>}</td>
                      <td>{r.name || <span className="hr-warn-text">no name</span>}</td>
                      <td className="hr-small">{r.kind.toLowerCase()}</td>
                      <td className="hr-small">{res ? (res.status === "ADDED" ? "added" : res.status === "ALREADY" ? "already a holiday" : res.message || "not added") : r.ok ? "" : r.raw}</td>
                    </tr>
                  );
                })}</tbody></table>
            </div>
          )}
          <div className="hr-actions" style={{ marginTop: 10 }}>
            <button className="btn btn--primary" disabled={busy || Boolean(pasteResult) || !parsed.some((r) => r.ok)} onClick={addList}><Plus size={14} /> Add {parsed.filter((r) => r.ok).length} holiday{parsed.filter((r) => r.ok).length === 1 ? "" : "s"}</button>
            <button className="btn" onClick={() => { setPaste(null); setPasteResult(null); }}>Close</button>
            {parsed.some((r) => !r.ok) && <span className="hr-small hr-warn-text">{parsed.filter((r) => !r.ok).length} line(s) could not be read and will be left out.</span>}
          </div>
        </div>
      )}

      {view === "calendar" ? (
        <div className="hr-card">
          <Calendar
            date={cal.date}
            view={cal.view}
            onNavigate={(date, v) => setCal({ date, view: v })}
            loading={calLoading}
            events={calGroups.map((g) => ({ id: g.key, start: g.day, allDay: true, title: g.name, meta: [HOL_KINDS.find(([v]) => v === g.kind)?.[1], g.rows.map((h) => h.plant?.code).filter(Boolean).join(", "), scope(g), g.note].filter(Boolean).join(" · "), tone: HOL_TONE[g.kind] || "info", g }))}
            onEvent={(e) => { if (manage) startEdit(e.g); }}
            onSlot={manage ? (d) => { setF({ ...f, day: dayKey(d) }); window.scrollTo({ top: 0, behavior: "smooth" }); } : undefined}
          />
          {edit && <div style={{ marginTop: 12 }}>{editor()}</div>}
          {manage && !edit && <p className="hr-small hr-muted" style={{ marginTop: 8 }}>Click a holiday to edit it, or an empty day to add one on that date.</p>}
        </div>
      ) : (
        <div className="hr-card">{loading && !data ? <div className="hr-skel" /> : !groups.length ? (
          <p className="hr-empty">{manage ? `No holidays for ${year} yet. Add them above one at a time, or paste the year's list.` : `HR has not published the ${year} holiday list yet.`}</p>
        ) : (
          <div className="hr-table-wrap"><table className="hr-table hr-hol-table"><thead><tr><th>Date</th><th>Holiday</th><th>Type</th><th>Plants</th><th>Departments</th>{manage && <th />}</tr></thead>
            <tbody>{groups.map((g) => edit?.key === g.key ? (
              <tr key={g.key}><td colSpan={manage ? 6 : 5}>{editor()}</td></tr>
            ) : (
              <tr key={g.key}>
                <td className="hr-nowrap">{longDay(g.day)}</td>
                <td>{g.name}{g.note && <div className="hr-small hr-muted">{g.note}</div>}</td>
                <td><span className={`ms-kind ms-kind--${g.kind.toLowerCase()}`}>{HOL_KINDS.find(([v]) => v === g.kind)?.[1] || g.kind}</span></td>
                <td>{g.rows.map((h) => <span key={h._id} className="hr-chip">{h.plant?.code}{manage && g.rows.length > 1 && <button aria-label={`Remove for ${h.plant?.code}`} onClick={() => removeOne(h)}><Trash2 size={11} /></button>}</span>)}</td>
                <td className="hr-small">{scope(g) || "All"}</td>
                {manage && <td className="hr-row-actions"><button className="btn btn--sm" onClick={() => startEdit(g)}>Edit</button><button className="btn btn--sm" aria-label={`Remove ${g.name}`} onClick={() => removeAll(g)}><Trash2 size={13} /></button></td>}
              </tr>
            ))}</tbody></table></div>
        )}</div>
      )}
    </div>
  );
}

export function HrSettings() {
  const toast = useToast();
  const { data, reload } = useResource("/hr/leave-types");
  const [f, setF] = useState(null);
  const save = async () => { try { await api.post("/hr/leave-types", { ...f, annualQuota: Number(f.annualQuota), maxCarryForward: Number(f.maxCarryForward) }); toast.success("Saved"); setF(null); reload(); } catch (x) { toast.error(err(x)); } };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Leave types</h1><p className="hr-muted">Quota per leave year; employees joining mid-year get it prorated by month.</p></div>
        <button className="btn btn--primary" onClick={() => setF({ code: "", name: "", annualQuota: 0, paid: true, allowHalfDay: true, allowNegative: false, maxCarryForward: 0 })}><Plus size={14} /> Add type</button></header>
      {f && (
        <div className="hr-card hr-inline">
          <input className="input" style={{ width: 80 }} placeholder="Code" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
          <input className="input" placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <label className="hr-small">Days / year <input className="input" style={{ width: 70 }} value={f.annualQuota} onChange={(e) => setF({ ...f, annualQuota: e.target.value })} /></label>
          <label className="hr-small">Carry forward up to <input className="input" style={{ width: 70 }} value={f.maxCarryForward} onChange={(e) => setF({ ...f, maxCarryForward: e.target.value })} /></label>
          <label className="hr-small"><input type="checkbox" checked={f.paid} onChange={(e) => setF({ ...f, paid: e.target.checked })} /> Paid</label>
          <label className="hr-small"><input type="checkbox" checked={f.allowHalfDay} onChange={(e) => setF({ ...f, allowHalfDay: e.target.checked })} /> Half days</label>
          <button className="btn btn--primary" onClick={save}>Save</button><button className="btn" onClick={() => setF(null)}>Cancel</button>
        </div>
      )}
      <div className="hr-card"><table className="hr-table"><thead><tr><th>Code</th><th>Name</th><th className="r">Days / year</th><th>Paid</th><th>Half days</th><th className="r">Carry forward</th><th /></tr></thead>
        <tbody>{(data || []).map((t) => <tr key={t._id}><td className="hr-mono">{t.code}</td><td>{t.name}</td><td className="r">{t.annualQuota}</td><td>{t.paid ? "yes" : "no"}</td><td>{t.allowHalfDay ? "yes" : "no"}</td><td className="r">{t.maxCarryForward}</td><td><button className="btn btn--sm" onClick={() => setF({ ...t })}>Edit</button></td></tr>)}</tbody></table></div>
    </div>
  );
}

export function HrMe() {
  const { data, reload } = useResource("/hr/me");
  const { data: types } = useResource("/hr/leave-types");
  const toast = useToast();
  if (!data) return <div className="hr-page"><div className="hr-skel" /></div>;
  if (!data.employee) return <div className="hr-page"><h1>My space</h1><p className="hr-muted">Your login is not linked to an employee record yet. Ask HR to link it.</p><div className="ms-solo"><UpcomingHolidays limit={6} /></div></div>;
  const e = data.employee;
  const cancel = async (l) => { try { await api.post(`/hr/me/leave/${l._id}/cancel`, { reason: "Cancelled by employee" }); toast.success("Cancelled"); reload(); } catch (x) { toast.error(err(x)); } };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>{e.name}</h1><p className="hr-muted"><span className="hr-mono">{e.code}</span> · {e.designation || "—"} · {e.department?.name || "—"} · {e.plant?.code}{e.reportingManager ? ` · reports to ${e.reportingManager.name}` : ""}</p></div></header>
      {/* The coming holidays, directly under the person's details. */}
      <UpcomingHolidays limit={6} />
      <div className="hr-grid hr-grid--4">{data.balances.map((b) => <div key={b.type._id} className="hr-stat"><div className="hr-stat__label">{b.type.name}</div><div className="hr-stat__value">{b.type.paid ? b.available : b.used}</div><div className="hr-stat__hint">{b.type.paid ? `available of ${b.entitled + b.adjusted}` : "days taken"}{b.pending ? ` · ${b.pending} pending` : ""}</div></div>)}</div>
      <h2 className="hr-h2">Apply for leave</h2>
      <LeaveForm self types={types || []} employees={[]} onDone={reload} />
      <div className="hr-card"><h2>My requests</h2>{!data.requests.length ? <p className="hr-muted">None yet.</p> : (
        <table className="hr-table"><thead><tr><th>No.</th><th>Type</th><th>Dates</th><th className="r">Days</th><th>Status</th><th /></tr></thead>
          <tbody>{data.requests.map((l) => <tr key={l._id}><td className="hr-mono">{l.number}</td><td>{l.type?.code}</td><td>{l.from}{l.to !== l.from ? ` → ${l.to}` : ""}</td><td className="r">{l.days}</td><td><Pill s={l.status} />{l.decisionNote && <div className="hr-small hr-muted">{l.decisionNote}</div>}</td>
            <td>{(l.status === "PENDING" || (l.status === "APPROVED" && l.from > today())) && <button className="btn btn--sm" onClick={() => cancel(l)}>Cancel</button>}</td></tr>)}</tbody></table>
      )}</div>
    </div>
  );
}
