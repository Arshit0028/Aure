import { useEffect, useMemo, useState } from "react";
import { Factory, Save, Check, X, Trash2, Plus } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/** Attendance, leave, holidays, leave types and self-service. */
const unwrap = (r) => r?.data?.data ?? r?.data;
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const Pill = ({ s }) => <span className={`hr-pill hr-pill--${String(s).toLowerCase()}`}>{String(s).replace("_", " ").toLowerCase()}</span>;
const STATUSES = [["PRESENT", "Present"], ["ABSENT", "Absent"], ["HALF_DAY", "Half day"], ["ON_DUTY", "On duty"], ["WEEKLY_OFF", "Weekly off"], ["HOLIDAY", "Holiday"]];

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
  const rows = reg?.rows || [];
  const valueOf = (r) => edits[r.employee._id]?.status ?? r.record?.status ?? r.expected ?? "";
  const setRow = (id, patch) => setEdits((x) => ({ ...x, [id]: { ...(x[id] || {}), ...patch } }));
  const save = async () => {
    const entries = Object.entries(edits).filter(([, v]) => v.status).map(([employee, v]) => ({ employee, ...v }));
    if (!entries.length) return;
    setBusy(true);
    try { const r = unwrap(await api.put("/hr/attendance/day", { day, entries })); toast.success(`${r.saved} saved${r.skipped ? ` · ${r.skipped} on approved leave unchanged` : ""}`); setEdits({}); reload(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const markAllPresent = () => { const x = {}; rows.forEach((r) => { if (!r.record && !r.expected) x[r.employee._id] = { status: "PRESENT" }; }); setEdits((e) => ({ ...e, ...x })); };
  const fromProduction = async () => {
    setBusy(true);
    try { const r = unwrap(await api.post("/hr/attendance/from-production", { day, plant: plant || undefined })); toast.success(`${r.marked} marked present from production bookings${r.unlinked ? ` · ${r.unlinked} operator login(s) not linked to an employee` : ""}`); reload(); }
    catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Attendance</h1><p className="hr-muted">One record per person per day (India time). Approved leave fills itself in; production bookings can mark operators present.</p></div></header>
      <div className="hr-tabs"><button className={`hr-tab${view === "day" ? " is-on" : ""}`} onClick={() => setView("day")}>Daily register</button><button className={`hr-tab${view === "month" ? " is-on" : ""}`} onClick={() => setView("month")}>Month summary</button></div>
      <div className="hr-card">
        <div className="hr-toolbar">
          {view === "day" ? <input className="input" type="date" value={day} max={today()} onChange={(e) => setDay(e.target.value)} /> : <input className="input" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />}
          <select className="input" value={plant} onChange={(e) => setPlant(e.target.value)}><option value="">All plants</option>{ref?.plants?.map((p) => <option key={p._id} value={p._id}>{p.code}</option>)}</select>
          {view === "day" && can("hr.update") && <>
            <button className="btn" onClick={markAllPresent}>Mark unmarked as present</button>
            <button className="btn" disabled={busy} onClick={fromProduction}><Factory size={14} /> From production bookings</button>
            <button className="btn btn--primary" disabled={busy || !Object.keys(edits).length} onClick={save}><Save size={14} /> Save {Object.keys(edits).length || ""}</button>
          </>}
        </div>
        {view === "day" && (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>Code</th><th>Name</th><th>Department</th><th>Shift</th><th>Status</th><th>In</th><th>Out</th><th>Remarks</th><th>Source</th></tr></thead>
            <tbody>{rows.map((r) => {
              const lockedLeave = r.record?.source === "LEAVE";
              const e = edits[r.employee._id] || {};
              return (
                <tr key={r.employee._id} className={e.status ? "hr-edited" : ""}>
                  <td className="hr-mono">{r.employee.code}</td><td>{r.employee.name}</td><td className="hr-small">{r.employee.department || "—"}</td><td className="hr-small">{r.employee.shift || "—"}</td>
                  <td>{lockedLeave ? <Pill s="LEAVE" /> : (
                    <select className="input" disabled={!can("hr.update")} value={valueOf(r)} onChange={(x) => setRow(r.employee._id, { status: x.target.value })}>
                      <option value="">— not marked —</option>{STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>)}{r.holiday && <div className="hr-small hr-muted">{r.holiday}</div>}</td>
                  <td><input className="input hr-time" type="time" disabled={lockedLeave || !can("hr.update")} value={e.inTime ?? r.record?.inTime ?? ""} onChange={(x) => setRow(r.employee._id, { inTime: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td><input className="input hr-time" type="time" disabled={lockedLeave || !can("hr.update")} value={e.outTime ?? r.record?.outTime ?? ""} onChange={(x) => setRow(r.employee._id, { outTime: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td><input className="input" disabled={lockedLeave || !can("hr.update")} value={e.remarks ?? r.record?.remarks ?? ""} onChange={(x) => setRow(r.employee._id, { remarks: x.target.value, status: valueOf(r) || "PRESENT" })} /></td>
                  <td className="hr-small hr-muted">{r.record?.source?.toLowerCase() || (r.expected ? "calendar" : "")}</td>
                </tr>);
            })}</tbody>
          </table></div>
        )}
        {view === "month" && sum && (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>Code</th><th>Name</th><th className="r">Present</th><th className="r">Half</th><th className="r">On duty</th><th className="r">Leave</th><th className="r">Absent</th><th className="r">Off / holiday</th><th className="r">Not marked</th><th className="r">Paid days</th></tr></thead>
            <tbody>{sum.rows.map((r) => <tr key={r.employee._id}><td className="hr-mono">{r.employee.code}</td><td>{r.employee.name}</td><td className="r">{r.PRESENT}</td><td className="r">{r.HALF_DAY}</td><td className="r">{r.ON_DUTY}</td><td className="r">{r.LEAVE}</td><td className="r">{r.ABSENT}</td><td className="r">{r.WEEKLY_OFF + r.HOLIDAY}</td><td className={`r${r.unmarked ? " hr-warn-text" : ""}`}>{r.unmarked}</td><td className="r"><strong>{r.paidDays}</strong></td></tr>)}</tbody>
          </table><p className="hr-muted hr-small">{sum.days} day(s) of {sum.month} so far. Paid days = present + half days + on duty + weekly offs + holidays + paid and unpaid leave as recorded; payroll will apply leave-without-pay.</p></div>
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
  const decide = async (l, approve) => {
    try { await api.post(`/hr/leave/${l._id}/decision`, { approve, note: notes[l._id] }); toast.success(approve ? "Approved — attendance updated" : "Rejected"); reload(); }
    catch (x) { toast.error(err(x)); }
  };
  const cancel = async (l) => {
    const reason = window.prompt(`Cancel ${l.number}? Reason:`);
    if (reason == null) return;
    try { await api.post(`/hr/leave/${l._id}/cancel`, { reason }); toast.success("Cancelled — attendance cleared"); reload(); } catch (x) { toast.error(err(x)); }
  };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Leave</h1><p className="hr-muted">Requests from everyone. Approving writes the leave into attendance; balances follow the leave year (April–March).</p></div></header>
      {can("hr.create") && <LeaveForm employees={Array.isArray(emps) ? emps : []} types={types || []} onDone={reload} />}
      <div className="hr-card">
        <div className="hr-toolbar">{["PENDING", "APPROVED", "REJECTED", "CANCELLED", "ALL"].map((s) => <button key={s} className={`chip${status === s ? " is-on" : ""}`} onClick={() => setStatus(s)}>{s.toLowerCase()}</button>)}</div>
        {!(data || []).length ? <p className="hr-empty">Nothing here.</p> : (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>No.</th><th>Employee</th><th>Type</th><th>Dates</th><th className="r">Days</th><th>Reason</th><th>Status</th><th /></tr></thead>
            <tbody>{data.map((l) => (
              <tr key={l._id}>
                <td className="hr-mono">{l.number}</td><td>{l.employee?.name} <span className="hr-muted hr-small">{l.employee?.code}</span></td><td>{l.typeCode}</td>
                <td>{l.from}{l.to !== l.from ? ` → ${l.to}` : ""}{l.halfDay ? " (½)" : ""}</td><td className="r">{l.days}</td><td className="hr-small">{l.reason}</td>
                <td><Pill s={l.status} />{l.decidedByName && <div className="hr-small hr-muted">{l.decidedByName}{l.decisionNote ? `: ${l.decisionNote}` : ""}</div>}</td>
                <td className="hr-row-actions">
                  {l.status === "PENDING" && <>
                    <input className="input" placeholder="Note" value={notes[l._id] || ""} onChange={(e) => setNotes({ ...notes, [l._id]: e.target.value })} />
                    <button className="btn btn--sm btn--primary" onClick={() => decide(l, true)}><Check size={13} /> Approve</button>
                    <button className="btn btn--sm" onClick={() => decide(l, false)}><X size={13} /> Reject</button>
                  </>}
                  {["PENDING", "APPROVED"].includes(l.status) && can("hr.approve") && <button className="btn btn--sm" onClick={() => cancel(l)}>Cancel</button>}
                </td>
              </tr>))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}

export function HrHolidays() {
  const { can } = useAuth();
  const toast = useToast();
  const [year, setYear] = useState(today().slice(0, 4));
  const { data, reload } = useResource("/hr/holidays", { year });
  const { data: ref } = useResource(can("hr.read") ? "/hr/reference" : null);
  const [f, setF] = useState({ day: "", name: "", kind: "FESTIVAL", plants: [] });
  const add = async () => { try { const r = unwrap(await api.post("/hr/holidays", f)); toast.success(`${r.added} added`); setF({ ...f, day: "", name: "" }); reload(); } catch (x) { toast.error(err(x)); } };
  const remove = async (h) => { if (!window.confirm(`Remove ${h.name} (${h.day}) for ${h.plant?.code}?`)) return; try { await api.delete(`/hr/holidays/${h._id}`); reload(); } catch (x) { toast.error(err(x)); } };
  const byDay = useMemo(() => { const m = new Map(); for (const h of data || []) { const k = `${h.day}|${h.name}`; m.set(k, [...(m.get(k) || []), h]); } return [...m.entries()]; }, [data]);
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Holidays</h1><p className="hr-muted">Each plant's calendar. Holidays don't count as leave days and show on the attendance register.</p></div>
        <input className="input" type="number" style={{ width: 100 }} value={year} onChange={(e) => setYear(e.target.value)} /></header>
      {can("hr.update") && (
        <div className="hr-card hr-inline">
          <input className="input" type="date" value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} />
          <input className="input" style={{ flex: 1 }} placeholder="Holiday" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="NATIONAL">National</option><option value="FESTIVAL">Festival</option><option value="OPTIONAL">Optional</option></select>
          <select className="input" value={f.plants[0] || ""} onChange={(e) => setF({ ...f, plants: e.target.value ? [e.target.value] : [] })}><option value="">All plants</option>{ref?.plants?.map((p) => <option key={p._id} value={p._id}>{p.code}</option>)}</select>
          <button className="btn btn--primary" disabled={!f.day || !f.name} onClick={add}><Plus size={14} /> Add</button>
        </div>
      )}
      <div className="hr-card">{!byDay.length ? <p className="hr-empty">No holidays for {year}.</p> : (
        <table className="hr-table"><thead><tr><th>Date</th><th>Holiday</th><th>Type</th><th>Plants</th></tr></thead>
          <tbody>{byDay.map(([k, hs]) => <tr key={k}><td>{new Date(`${hs[0].day}T00:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short" })}</td><td>{hs[0].name}</td><td className="hr-small">{hs[0].kind.toLowerCase()}</td>
            <td>{hs.map((h) => <span key={h._id} className="hr-chip">{h.plant?.code}{can("hr.update") && <button aria-label={`Remove for ${h.plant?.code}`} onClick={() => remove(h)}><Trash2 size={11} /></button>}</span>)}</td></tr>)}</tbody></table>
      )}</div>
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
  if (!data.employee) return <div className="hr-page"><h1>My space</h1><p className="hr-muted">Your login is not linked to an employee record yet. Ask HR to link it.</p></div>;
  const e = data.employee;
  const cancel = async (l) => { try { await api.post(`/hr/me/leave/${l._id}/cancel`, { reason: "Cancelled by employee" }); toast.success("Cancelled"); reload(); } catch (x) { toast.error(err(x)); } };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>{e.name}</h1><p className="hr-muted"><span className="hr-mono">{e.code}</span> · {e.designation || "—"} · {e.department?.name || "—"} · {e.plant?.code}{e.reportingManager ? ` · reports to ${e.reportingManager.name}` : ""}</p></div></header>
      <div className="hr-grid hr-grid--stats">{data.balances.map((b) => <div key={b.type._id} className="hr-stat"><div className="hr-stat__label">{b.type.name}</div><div className="hr-stat__value">{b.type.paid ? b.available : b.used}</div><div className="hr-stat__hint">{b.type.paid ? `available of ${b.entitled + b.adjusted}` : "days taken"}{b.pending ? ` · ${b.pending} pending` : ""}</div></div>)}</div>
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
