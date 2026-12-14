import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Fingerprint, Download, Save, AlertTriangle, RefreshCw } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import "../../styles/biometric.css";

/**
 * HR › Biometric (round 119) — what the OnTime machines recorded, delivered by the bridge on the HR
 * PC. Kept apart from HR › Employees: nothing here adds or changes an employee record.
 *
 *   Day            everyone on a day: first in, last out, hours on site, canteen, OnTime's reading
 *   Month          per person: present, half days, leave, absent, off, late, overtime, days on site
 *   Saved months   (round 121) each closed month as it was saved — summary, muster roll, Excel,
 *                  one person across months; close a month that has ended, reopen with a reason
 *   Leave & half   every leave and half-day of the month, with OnTime's own codes
 *   Punches        the raw punches
 *   OnTime people  OnTime's employee list
 *   Setup          sync health; what OnTime's codes mean; devices (canteen); names; plants
 */

const TABS = [["day", "Day"], ["month", "Month"], ["saved", "Saved months"], ["records", "Leave & half days"], ["punches", "Punches"], ["people", "OnTime people"], ["setup", "Setup"]];
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const time = (d) => (d ? new Date(d).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }) : "—");
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const hm = (m) => (m || m === 0 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : "—");
const ago = (d) => {
  if (!d) return "never";
  const s = Math.max(0, (Date.now() - new Date(d)) / 1000);
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const KIND = {
  PRESENT: ["Present", "present"], HALF_DAY: ["Half day", "half"], LEAVE: ["Leave", "leave"], ABSENT: ["Absent", "absent"],
  WEEKLY_OFF: ["Weekly off", "off"], HOLIDAY: ["Holiday", "off"], UNMAPPED: ["Code not mapped", "unmapped"],
  PUNCHED: ["Punched", "punched"], NO_PUNCH: ["No punch", "nopunch"],
};
const MEANING = { PRESENT: "Present", HALF_DAY: "Half day", ABSENT: "Absent", LEAVE: "Leave", WEEKLY_OFF: "Weekly off", HOLIDAY: "Holiday", OFF: "Off", IGNORE: "Ignore" };
const Kind = ({ k }) => { const [label, cls] = KIND[k] || [k, "nopunch"]; return <span className={`hr-pill bio-kind bio-kind--${cls}`}>{label}</span>; };
const Code = ({ code, m }) => (code === null || code === undefined || code === "" ? <span className="hr-muted">—</span> : (
  <span className="bio-code" title={m ? `${MEANING[m.meaning] || m.meaning}${m.confirmed ? "" : " (suggested — confirm in Setup)"}` : "No meaning yet — set it in Setup"}>
    <b className="hr-mono">{code}</b>{m ? <span className={m.confirmed ? "" : "bio-suggested"}> {MEANING[m.meaning] || m.meaning}{m.confirmed ? "" : "?"}</span> : <span className="bio-suggested"> ?</span>}
  </span>
));

export default function HrBiometric() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = TABS.some(([k]) => k === params.get("tab")) ? params.get("tab") : "day";
  const setTab = (k) => setParams((p) => { const n = new URLSearchParams(p); n.set("tab", k); return n; }, { replace: true });
  const { data: st, loading, reload: reloadStatus } = useResource("/hr/biometric/status", undefined, { live: true });
  const [day, setDay] = useState(today());
  const [month, setMonth] = useState(today().slice(0, 7));
  const [f, setF] = useState({ company: "", department: "", q: "" });
  const filters = { company: f.company || undefined, department: f.department || undefined, q: f.q.trim() || undefined };
  const [exporting, setExporting] = useState(false);
  const toast = useToast();

  const exportXlsx = async () => {
    setExporting(true);
    try {
      const r = await api.get("/hr/biometric/export.xlsx", { params: { month, day, ...filters }, responseType: "blob" });
      const url = URL.createObjectURL(r.data);
      const a = Object.assign(document.createElement("a"), { href: url, download: `biometric-${month}.xlsx` });
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    } catch (e) { toast.error(err(e)); } finally { setExporting(false); }
  };

  if (loading && !st) return <div className="hr-page"><div className="hr-skel" style={{ height: 240 }} /></div>;
  const need = st?.needsHr || {};
  const needs = [need.devices && `${need.devices} device(s)`, need.dayCodes && `${need.dayCodes} day status code(s)`, need.halfCodes && `${need.halfCodes} half-day code(s)`, need.companies && `${need.companies} company ID(s)`].filter(Boolean);
  const stale = st?.lastHeartbeat && Date.now() - new Date(st.lastHeartbeat) > 30 * 60 * 1000;

  return (
    <div className="hr-page">
      <header className="hr-head">
        <div>
          <h1><Fingerprint size={20} aria-hidden="true" /> Biometric attendance</h1>
          <p className="hr-muted">From the OnTime machines, delivered by the bridge on the HR PC. Kept apart from Employees — nothing here changes an employee record.</p>
        </div>
        {st?.hasData && <div className="hr-actions"><button className="btn" disabled={exporting} onClick={exportXlsx}><Download size={14} /> Excel ({month})</button></div>}
      </header>

      {!st?.hasData ? <NotYet configured={st?.configured} /> : <>
        <div className={`bio-sync${stale ? " bio-sync--stale" : ""}`}>
          <span><b>Last sync</b> {ago(st.lastHeartbeat)}</span>
          <span><b>Latest punch</b> {when(st.lastPunch)}</span>
          <span><b>{st.counts.employees}</b> OnTime people · <b>{st.counts.punches.toLocaleString("en-IN")}</b> punches</span>
          <span><b>OnTime days</b> {st.snapshot ? `${st.snapshot.rows.toLocaleString("en-IN")} rows, ${st.snapshot.ready ? `as of ${when(st.snapshot.publishedAt)}` : "being prepared…"}` : "not sent yet"}</span>
          {stale && <span className="bio-warn"><AlertTriangle size={13} /> No sync for over 30 minutes — check the HR PC and the bridge.</span>}
        </div>
        {needs.length > 0 && (
          <div className="bio-banner"><AlertTriangle size={14} /> {needs.join(", ")} still need HR's meaning — until then they show as "?" or suggested.{" "}
            <button className="link-btn" onClick={() => setTab("setup")}>Open Setup</button></div>
        )}
        <div className="hr-tabs" role="tablist">
          {TABS.map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} className={`hr-tab${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>{label}</button>)}
        </div>
        {["day", "month", "records", "people"].includes(tab) && (
          <Filters st={st} f={f} setF={setF} extra={
            tab === "day" ? <input className="input" type="date" aria-label="Day" value={day} max={today()} onChange={(e) => setDay(e.target.value || today())} />
              : tab === "people" ? null
                : <input className="input" type="month" aria-label="Month" value={month} max={today().slice(0, 7)} onChange={(e) => setMonth(e.target.value || today().slice(0, 7))} />
          } />
        )}
        {tab === "day" && <DayTab day={day} filters={filters} />}
        {tab === "month" && <MonthTab month={month} filters={filters} onSaved={() => setTab("saved")} />}
        {tab === "saved" && <SavedTab />}
        {tab === "records" && <RecordsTab month={month} filters={filters} />}
        {tab === "punches" && <PunchesTab st={st} />}
        {tab === "people" && <PeopleTab filters={filters} />}
        {tab === "setup" && <SetupTab st={st} canEdit={can("hr.update")} canCodes={can("hr.approve")} onSaved={reloadStatus} />}
      </>}
    </div>
  );
}

function NotYet({ configured }) {
  return (
    <div className="hr-card bio-empty">
      <h2><Fingerprint size={16} /> No biometric data yet</h2>
      {configured
        ? <p>The server is ready to receive. On the HR PC, run the bridge (<span className="hr-mono">Start-Agent.ps1</span>) as described in its START_HERE.md: the employee list and every punch arrive in the first sync, and show here straight away.</p>
        : <p>The server is not set up to receive yet. On Render, set <span className="hr-mono">BIOMETRIC_SYNC_TOKEN</span> (a new 64-character token) and <span className="hr-mono">BIOMETRIC_SOURCE_ID</span>, then run the bridge on the HR PC with the same token.</p>}
    </div>
  );
}

function Filters({ st, f, setF, extra }) {
  const depts = st?.departments || [];
  const comps = st?.companies || [];
  return (
    <div className="hr-toolbar bio-filters">
      {extra}
      {comps.length > 1 && <select className="input" aria-label="Company" value={f.company} onChange={(e) => setF({ ...f, company: e.target.value })}><option value="">All companies</option>{comps.map((c) => <option key={c.id} value={c.id}>{c.name || `Company ${c.id}`}</option>)}</select>}
      <select className="input" aria-label="Department" value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })}><option value="">All departments</option>{depts.map((d) => <option key={d.id} value={d.id}>{d.name || `Department ${d.id}`} ({d.people})</option>)}</select>
      <input className="input" type="search" aria-label="Search code or name" placeholder="Code or name" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
    </div>
  );
}

const Stat = ({ label, value, tone, hint }) => <div className={`hr-stat${tone ? ` hr-stat--${tone}` : ""}`}><div className="hr-stat__label">{label}</div><div className="hr-stat__value">{value}</div>{hint && <div className="hr-small hr-muted">{hint}</div>}</div>;
const Loading = () => <div className="hr-skel" style={{ height: 180 }} />;
const dept = (r) => r.departmentName || (r.department !== null && r.department !== undefined ? `Dept ${r.department}` : "—");

function DayTab({ day, filters }) {
  const { data: d, loading } = useResource("/hr/biometric/day", { day, ...filters }, { live: true });
  const [show, setShow] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const [open, setOpen] = useState(null);
  if (loading && !d) return <Loading />;
  const t = d?.totals || {};
  const rows = (d?.rows || []).filter((r) => !show || (show === "MISSING_OUT" ? r.missingOut : show === "CANTEEN" ? r.canteenPunches > 0 : r.kind === show));
  return (
    <div className="hr-card bio-register">
      <div className="bio-register-head"><div><h2>Daily attendance</h2><p className="hr-muted hr-small">OnTime attendance · {day}</p></div><span className="bio-count">{rows.length} records shown</span></div>
      <div className="bio-stats">
        <Stat label="Punched in" value={t.punchedIn ?? 0} hint={`of ${t.people ?? 0}`} tone="ok" />
        <Stat label="Present" value={d?.ontimeDay ? (t.present ?? 0) : "—"} hint={d?.ontimeDay ? "OnTime" : "OnTime day not sent yet"} />
        <Stat label="Half day" value={d?.ontimeDay ? (t.halfDay ?? 0) : "—"} />
        <Stat label="Leave" value={d?.ontimeDay ? (t.leave ?? 0) : "—"} />
        <Stat label="Absent" value={d?.ontimeDay ? (t.absent ?? 0) : "—"} tone={d?.ontimeDay && t.absent ? "warn" : null} />
        <Stat label="Missing out-punch" value={t.missingOut ?? 0} tone={t.missingOut ? "warn" : null} />
        <Stat label="Canteen" value={t.canteen ?? 0} />
      </div>
      <div className="hr-toolbar">
        <select className="input" aria-label="Show" value={show} onChange={(e) => setShow(e.target.value)}>
          <option value="">Everyone ({d?.rows?.length || 0})</option>
          {["PRESENT", "HALF_DAY", "LEAVE", "ABSENT", "WEEKLY_OFF", "UNMAPPED", "PUNCHED", "NO_PUNCH"].map((k) => <option key={k} value={k}>{KIND[k][0]}</option>)}
          <option value="MISSING_OUT">Missing out-punch</option><option value="CANTEEN">Used the canteen</option>
        </select>
        <button type="button" className="btn btn--sm" aria-pressed={showDetails} onClick={() => setShowDetails(v => !v)}>{showDetails ? "Hide OnTime details" : "Show OnTime details"}</button>
        <span className="hr-small hr-muted">Times are India time. "Counted as" is OnTime's own reading of the day through the code legend; without it, what the punches show.</span>
      </div>
      <div className="hr-table-wrap"><table className={`hr-table bio-table bio-day-table${showDetails ? " bio-day-table--details" : ""}`}>
        <thead><tr><th>Code</th><th>Name</th><th>Department</th><th>First in</th><th>Last out</th><th className="r">On site</th><th className="r">Punches</th><th className="r">Canteen</th><th>OnTime day</th><th>1st / 2nd half</th><th className="r">Late</th><th className="r">OT</th><th>Counted as</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <FragmentRow key={r.id} r={r} showDetails={showDetails} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
          ))}
          {!rows.length && <tr><td colSpan={showDetails ? 13 : 8} className="hr-empty">Nobody here for {day}.</td></tr>}
        </tbody>
      </table></div>
    </div>
  );
}

function FragmentRow({ r, open, onToggle, showDetails }) {
  const o = r.ontime;
  return <>
    <tr className={open ? "is-open" : ""}>
      <td className="hr-mono"><button className="link-btn" aria-expanded={open} onClick={onToggle} title="Every punch of the day">{r.code}</button></td>
      <td>{r.name}{!r.active && <span className="hr-pill bio-left">Left in OnTime</span>}</td>
      <td>{dept(r)}</td>
      <td className="hr-mono">{time(r.firstIn)}</td>
      <td className="hr-mono">{r.missingOut ? <span className="bio-out-pending">No out-punch</span> : time(r.lastOut)}</td>
      <td className="r">{r.onSiteMinutes ? hm(r.onSiteMinutes) : "—"}</td>
      <td className="r">{r.punches}</td>
      <td className="r">{r.canteenPunches || ""}</td>
      <td>{o ? <Code code={o.dayStatus} m={o.dayMeaning} /> : <span className="hr-muted">—</span>}</td>
      <td>{o ? <><Code code={o.firstHalf} m={o.firstHalfMeaning} /> · <Code code={o.secondHalf} m={o.secondHalfMeaning} /></> : <span className="hr-muted">—</span>}</td>
      <td className="r">{o?.lateMinutes ? `${o.lateMinutes}m` : ""}</td>
      <td className="r">{o?.overtimeMinutes ? hm(o.overtimeMinutes) : ""}</td>
      <td><Kind k={r.kind} /></td>
    </tr>
    {open && (
      <tr className="bio-detail"><td colSpan={showDetails ? 13 : 8}>
        {r.times.length ? r.times.map((p, i) => <span key={i} className="bio-punch"><b className="hr-mono">{time(p.t)}</b> {p.device}{p.direction !== null && p.direction !== undefined ? ` · dir ${p.direction}` : ""}</span>) : <span className="bio-punch hr-muted">No attendance punches.</span>}
        {o && <span className="bio-punch">OnTime: in {time(o.inTime)} · out {time(o.outTime)} · worked {hm(o.workingMinutes)}{o.earlyDepartureMinutes ? ` · left ${o.earlyDepartureMinutes}m early` : ""}{o.rowsThatDay > 1 ? ` · ${o.rowsThatDay} OnTime rows that day` : ""}</span>}
      </td></tr>
    )}
  </>;
}

function MonthTab({ month, filters, onSaved }) {
  const { data: d, loading } = useResource("/hr/biometric/month", { month, ...filters });
  if (loading && !d) return <Loading />;
  const t = d?.totals || {};
  const n = (v) => (v === null || v === undefined ? "—" : Number.isInteger(v) ? v : v.toFixed(1));
  const sv = d?.saved;
  return (
    <div className="hr-card">
      {sv && (
        <div className="bio-banner bio-banner--saved" data-saved={sv.status}>
          {sv.final ? <>{month} is closed — saved as version {sv.version} by {sv.closedByName || "HR"} on {when(sv.closedAt)}. What you see below is OnTime's live data; the saved register does not change.</>
            : <>{month} was reopened by {sv.reopenedByName || "HR"} on {when(sv.reopenedAt)} ({sv.reopenReason}) — the last saved version ({sv.version}) is not final until it is closed again.</>}
          {" "}<button className="link-btn" onClick={onSaved}>Open Saved months</button>
        </div>
      )}
      <div className="bio-stats">
        <Stat label="People" value={t.people ?? 0} />
        <Stat label="Present days" value={n(t.present)} />
        <Stat label="Half days" value={t.halfDays ?? 0} />
        <Stat label="Leave days" value={n(t.leave)} />
        <Stat label="Absent days" value={n(t.absent)} tone={t.absent ? "warn" : null} />
        <Stat label="Late days" value={t.lateDays ?? 0} />
        <Stat label="Overtime" value={hm(t.overtimeMinutes || 0)} />
      </div>
      {!d?.ontimeMonth && <p className="hr-small hr-warn-text">OnTime's processed days for {month} have not been sent yet — the punch columns are still complete.</p>}
      <div className="hr-table-wrap"><table className="hr-table bio-table">
        <thead><tr><th>Code</th><th>Name</th><th>Department</th><th className="r">Present</th><th className="r">Half days</th><th className="r">Leave</th><th className="r">Absent</th><th className="r">Off</th><th className="r">Not mapped</th><th className="r">Late days</th><th className="r">OT</th><th className="r bio-sep">Days on site</th><th className="r">On site</th><th className="r">One punch only</th></tr></thead>
        <tbody>
          {(d?.rows || []).map((r) => {
            const o = r.ontime;
            return (
              <tr key={r.id}>
                <td className="hr-mono">{r.code}</td><td>{r.name}{!r.active && <span className="hr-pill bio-left">left</span>}</td><td>{dept(r)}</td>
                <td className="r">{o ? n(o.present) : "—"}</td><td className="r">{o ? o.halfDays || "" : "—"}</td><td className="r">{o ? n(o.leave) || "" : "—"}</td><td className="r">{o ? n(o.absent) || "" : "—"}</td>
                <td className="r">{o ? (o.weeklyOff + o.holidays) || "" : "—"}</td><td className="r">{o?.unmapped ? <span className="hr-warn-text">{o.unmapped}</span> : ""}</td>
                <td className="r">{o?.lateDays ? `${o.lateDays} (${o.lateMinutes}m)` : ""}</td><td className="r">{o?.overtimeMinutes ? hm(o.overtimeMinutes) : ""}</td>
                <td className="r bio-sep">{r.punches.daysOnSite || ""}</td><td className="r">{r.punches.onSiteMinutes ? hm(r.punches.onSiteMinutes) : ""}</td><td className="r">{r.punches.daysOneP ? <span className="hr-warn-text">{r.punches.daysOneP}</span> : ""}</td>
              </tr>
            );
          })}
          {!d?.rows?.length && <tr><td colSpan={14} className="hr-empty">Nobody here for {month}.</td></tr>}
        </tbody>
      </table></div>
      <p className="hr-small hr-muted">Present / half / leave / absent come from OnTime's processed days through the code legend (a half day with leave counts ½ present, ½ leave). Days and hours on site come from the punches, canteen excluded.</p>
    </div>
  );
}

function RecordsTab({ month, filters }) {
  const [kind, setKind] = useState("LEAVE_HALF");
  const { data: d, loading } = useResource("/hr/biometric/records", { month, kind, ...filters });
  return (
    <div className="hr-card">
      <div className="hr-toolbar">
        <select className="input" aria-label="Which records" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="LEAVE_HALF">Leave and half days</option><option value="LEAVE">Leave</option><option value="HALF_DAY">Half days</option><option value="ABSENT">Absent</option><option value="UNMAPPED">Codes not mapped</option><option value="ALL">Every day</option>
        </select>
        <span className="hr-small hr-muted">{d?.rows?.length ?? 0} record(s) in {month}</span>
      </div>
      {loading && !d ? <Loading /> : (
        <div className="hr-table-wrap"><table className="hr-table bio-table">
          <thead><tr><th>Date</th><th>Code</th><th>Name</th><th>Department</th><th>Counted as</th><th className="r">Present</th><th className="r">Leave</th><th>OnTime day</th><th>1st half</th><th>2nd half</th><th>In</th><th>Out</th></tr></thead>
          <tbody>
            {(d?.rows || []).map((r, i) => (
              <tr key={`${r.id}-${r.day}-${i}`}>
                <td className="hr-mono">{r.day}</td><td className="hr-mono">{r.code}</td><td>{r.name}</td><td>{dept(r)}</td><td><Kind k={r.kind} /></td>
                <td className="r">{r.present || ""}</td><td className="r">{r.leave || ""}</td>
                <td><Code code={r.dayStatus} m={r.dayMeaning} /></td><td><Code code={r.firstHalf} m={r.firstHalfMeaning} /></td><td><Code code={r.secondHalf} m={r.secondHalfMeaning} /></td>
                <td className="hr-mono">{time(r.inTime)}</td><td className="hr-mono">{time(r.outTime)}</td>
              </tr>
            ))}
            {!d?.rows?.length && <tr><td colSpan={12} className="hr-empty">{d?.snapshot ? "None this month." : "OnTime's processed days have not been sent yet."}</td></tr>}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

function PunchesTab({ st }) {
  const [day, setDay] = useState(today());
  const [device, setDevice] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [day, device]);
  const { data: d, loading } = useResource("/hr/biometric/punches", { day, device: device || undefined, page, limit: 200 }, { live: true });
  const pages = Math.max(1, Math.ceil((d?.total || 0) / 200));
  return (
    <div className="hr-card">
      <div className="hr-toolbar">
        <input className="input" type="date" aria-label="Day" value={day} max={today()} onChange={(e) => setDay(e.target.value || today())} />
        <select className="input" aria-label="Device" value={device} onChange={(e) => setDevice(e.target.value)}><option value="">All devices</option>{(st?.devices || []).map((x) => <option key={x.deviceId} value={x.deviceId}>{x.name || `Device ${x.deviceId}`}</option>)}</select>
        <span className="hr-small hr-muted">{(d?.total || 0).toLocaleString("en-IN")} punch(es)</span>
        {pages > 1 && <span className="bio-pager"><button className="btn btn--sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button> {page} / {pages} <button className="btn btn--sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button></span>}
      </div>
      {loading && !d ? <Loading /> : (
        <div className="hr-table-wrap"><table className="hr-table bio-table">
          <thead><tr><th>Time</th><th>Code</th><th>Name</th><th>Device</th><th>Use</th><th>Direction</th><th>Verified by</th><th>OnTime record</th></tr></thead>
          <tbody>
            {(d?.rows || []).map((p) => (
              <tr key={p.record} className={p.role !== "ATTENDANCE" ? "bio-dim" : ""}>
                <td className="hr-mono">{time(p.punchTime)}</td><td className="hr-mono">{p.code || p.employee}</td><td>{p.name || <span className="hr-warn-text">not in OnTime's list</span>}</td>
                <td>{p.deviceName || `Device ${p.device}`}</td><td>{p.role === "CANTEEN" ? "Canteen" : p.role === "IGNORE" ? "Ignored" : "Attendance"}</td>
                <td className="hr-mono">{p.direction ?? "—"}</td><td className="hr-mono">{p.verification ?? "—"}</td><td className="hr-mono hr-muted">{p.record}</td>
              </tr>
            ))}
            {!d?.rows?.length && <tr><td colSpan={8} className="hr-empty">No punches on {day}.</td></tr>}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

function PeopleTab({ filters }) {
  const [status, setStatus] = useState("ACTIVE");
  const { data: d, loading } = useResource("/hr/biometric/employees", { status, ...filters });
  return (
    <div className="hr-card">
      <div className="hr-toolbar">
        <select className="input" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="ACTIVE">Working</option><option value="LEFT">Left</option><option value="ALL">Everyone</option></select>
        <span className="bio-count">{d?.rows?.length ?? 0} in OnTime's own list — these are not HR employee records and are not added to Employees.</span>
      </div>
      {loading && !d ? <Loading /> : (
        <div className="hr-table-wrap"><table className="hr-table bio-table">
          <thead><tr><th>Code</th><th>Name</th><th>Company</th><th>Department</th><th>Joined</th><th>Left</th><th>Status</th><th>Last punch</th><th className="r">Punches</th></tr></thead>
          <tbody>
            {(d?.rows || []).map((r) => (
              <tr key={r.id}>
                <td className="hr-mono">{r.code}</td><td>{r.name}</td><td>{r.companyName || `Company ${r.company}`}</td><td>{dept(r)}</td>
                <td className="hr-mono">{r.joiningDate || "—"}</td><td className="hr-mono">{r.leavingDate || "—"}</td>
                <td>{r.active ? <span className="hr-pill hr-pill--active">working</span> : <span className="hr-pill hr-pill--exited">left</span>}</td>
                <td>{when(r.lastPunch)}</td><td className="r">{r.punches.toLocaleString("en-IN")}</td>
              </tr>
            ))}
            {!d?.rows?.length && <tr><td colSpan={9} className="hr-empty">Nobody here.</td></tr>}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */

const DAY_OPTS = ["PRESENT", "HALF_DAY", "ABSENT", "LEAVE", "WEEKLY_OFF", "HOLIDAY", "IGNORE"];
const HALF_OPTS = ["PRESENT", "ABSENT", "LEAVE", "OFF", "IGNORE"];

function SetupTab({ st, canEdit, canCodes, onSaved }) {
  const toast = useToast();
  const { data: ref } = useResource("/hr/reference");
  const init = useMemo(() => ({
    day: Object.fromEntries((st.dayCodes || []).map((c) => [c.code, c.confirmed ? c.meaning : (c.meaning || "")])),
    half: Object.fromEntries((st.halfCodes || []).map((c) => [c.code, c.confirmed ? c.meaning : ""])),
    devices: Object.fromEntries((st.devices || []).map((d) => [d.deviceId, { name: d.name || "", role: d.role || "ATTENDANCE" }])),
    companies: Object.fromEntries((st.companies || []).map((c) => [c.id, { name: c.name || "", plant: c.plant || "" }])),
    departments: Object.fromEntries((st.departments || []).map((d) => [d.id, d.name || ""])),
  }), [st]);
  const [v, setV] = useState(init);
  useEffect(() => setV(init), [init]);
  const [busy, setBusy] = useState("");
  const save = async (part, body) => {
    setBusy(part);
    try { unwrap(await api.put("/hr/biometric/settings", body)); toast.success("Saved"); onSaved?.(); }
    catch (e) { toast.error(err(e)); } finally { setBusy(""); }
  };
  const lock = !canEdit;
  return (
    <div className="bio-setup">
      <section className="hr-card">
        <h2><RefreshCw size={15} /> Sync</h2>
        <dl className="bio-dl">
          <dt>Receiving</dt><dd>{st.configured ? "Set up on this server" : <span className="hr-warn-text">Not set up — BIOMETRIC_SYNC_TOKEN / BIOMETRIC_SOURCE_ID missing on the server</span>}</dd>
          <dt>Source</dt><dd className="hr-mono">{st.source}</dd>
          <dt>Last heartbeat</dt><dd>{when(st.lastHeartbeat)} ({ago(st.lastHeartbeat)})</dd>
          <dt>Last data received</dt><dd>{when(st.lastReceived)}</dd>
          <dt>Latest punch</dt><dd>{when(st.lastPunch)}</dd>
          <dt>OnTime processed days</dt><dd>{st.snapshot ? `${st.snapshot.rows.toLocaleString("en-IN")} rows, published ${when(st.snapshot.publishedAt)}${st.snapshot.ready ? "" : " — being prepared"}` : "not sent yet (Start-Agent.ps1 -DailySnapshot)"}{st.snapshotsStored > 1 ? ` · ${st.snapshotsStored} snapshots kept on the server` : ""}</dd>
        </dl>
      </section>

      <section className="hr-card">
        <h2>OnTime day status codes</h2>
        <p className="hr-small hr-muted">OnTime writes a code for each person's day. Say what each one means — it decides present, half day, leave and absent everywhere on this page. Suggestions are only guesses until saved.{!canCodes && " Deciding these needs HR approval rights (hr.approve)."}</p>
        <CodeTable rows={st.dayCodes} opts={DAY_OPTS} value={v.day} disabled={!canCodes} onChange={(code, m) => setV({ ...v, day: { ...v.day, [code]: m } })} />
        <SaveBtn show={canCodes} busy={busy === "day"} onClick={() => save("day", { dayStatus: Object.entries(v.day).filter(([, m]) => m).map(([code, meaning]) => ({ code, meaning })) })} />
      </section>

      <section className="hr-card">
        <h2>OnTime first / second half codes</h2>
        <p className="hr-small hr-muted">The same for each half of the day: a day with one half present and the other on leave counts as a half day with half a day's leave.</p>
        <CodeTable rows={st.halfCodes} opts={HALF_OPTS} value={v.half} disabled={!canCodes} onChange={(code, m) => setV({ ...v, half: { ...v.half, [code]: m } })} />
        <SaveBtn show={canCodes} busy={busy === "half"} onClick={() => save("half", { halfStatus: Object.entries(v.half).filter(([, m]) => m).map(([code, meaning]) => ({ code, meaning })) })} />
      </section>

      <section className="hr-card">
        <h2>Devices</h2>
        <p className="hr-small hr-muted">Make a test punch on each machine to see which ID it is. A canteen machine's punches are listed but never count as attendance.</p>
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Device ID</th><th className="r">Punches</th><th>Last punch</th><th>Name</th><th>Use</th></tr></thead>
          <tbody>{(st.devices || []).map((d) => (
            <tr key={d.deviceId}>
              <td className="hr-mono">{d.deviceId}</td><td className="r">{d.punches.toLocaleString("en-IN")}</td><td>{when(d.lastPunch)}</td>
              <td><input className="input input--sm" aria-label={`Name of device ${d.deviceId}`} disabled={lock} value={v.devices[d.deviceId]?.name || ""} placeholder="e.g. Main gate" onChange={(e) => setV({ ...v, devices: { ...v.devices, [d.deviceId]: { ...v.devices[d.deviceId], name: e.target.value } } })} /></td>
              <td><select className="input input--sm" aria-label={`Use of device ${d.deviceId}`} disabled={lock} value={v.devices[d.deviceId]?.role || "ATTENDANCE"} onChange={(e) => setV({ ...v, devices: { ...v.devices, [d.deviceId]: { ...v.devices[d.deviceId], role: e.target.value } } })}><option value="ATTENDANCE">Attendance</option><option value="CANTEEN">Canteen</option><option value="IGNORE">Ignore</option></select></td>
            </tr>))}</tbody>
        </table></div>
        <SaveBtn show={!lock} busy={busy === "devices"} onClick={() => save("devices", { devices: Object.entries(v.devices).map(([deviceId, x]) => ({ deviceId, name: x.name, role: x.role })) })} />
      </section>

      <section className="hr-card">
        <h2>Companies and plants</h2>
        <p className="hr-small hr-muted">OnTime keeps a company ID per person. Tie each to a plant: HR limited to some plants then sees only those companies. A company tied to no plant is seen only by HR with every plant.</p>
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Company ID</th><th>Name</th><th>Plant</th></tr></thead>
          <tbody>{(st.companies || []).map((c) => (
            <tr key={c.id}>
              <td className="hr-mono">{c.id}</td>
              <td><input className="input input--sm" aria-label={`Name of company ${c.id}`} disabled={lock} value={v.companies[c.id]?.name || ""} onChange={(e) => setV({ ...v, companies: { ...v.companies, [c.id]: { ...v.companies[c.id], name: e.target.value } } })} /></td>
              <td><select className="input input--sm" aria-label={`Plant of company ${c.id}`} disabled={lock} value={v.companies[c.id]?.plant || ""} onChange={(e) => setV({ ...v, companies: { ...v.companies, [c.id]: { ...v.companies[c.id], plant: e.target.value } } })}><option value="">No plant</option>{(ref?.plants || []).map((p) => <option key={p._id} value={p._id}>{p.code} — {p.name}</option>)}</select></td>
            </tr>))}</tbody>
        </table></div>
        <SaveBtn show={!lock} busy={busy === "companies"} onClick={() => save("companies", { companies: Object.entries(v.companies).map(([id, x]) => ({ id: Number(id), name: x.name, plant: x.plant || null })) })} />
      </section>

      <section className="hr-card">
        <h2>Department names</h2>
        <p className="hr-small hr-muted">OnTime sends department numbers only. Name them once for the filters and reports.</p>
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Department ID</th><th className="r">People</th><th>Name</th></tr></thead>
          <tbody>{(st.departments || []).map((d) => (
            <tr key={d.id}><td className="hr-mono">{d.id}</td><td className="r">{d.people}</td>
              <td><input className="input input--sm" aria-label={`Name of department ${d.id}`} disabled={lock} value={v.departments[d.id] || ""} onChange={(e) => setV({ ...v, departments: { ...v.departments, [d.id]: e.target.value } })} /></td></tr>))}</tbody>
        </table></div>
        <SaveBtn show={!lock} busy={busy === "departments"} onClick={() => save("departments", { departments: Object.entries(v.departments).filter(([, n]) => n.trim()).map(([id, name]) => ({ id: Number(id), name })) })} />
      </section>
      <p className="hr-small hr-muted">Every change here is in the audit log. <Link to="/hr">Back to the dashboard</Link></p>
    </div>
  );
}

function CodeTable({ rows, opts, value, disabled, onChange }) {
  if (!rows?.length) return <p className="hr-muted hr-small">No codes yet — they appear once OnTime's processed days arrive (Start-Agent.ps1 -DailySnapshot).</p>;
  return (
    <div className="hr-table-wrap"><table className="hr-table">
      <thead><tr><th>Code</th><th className="r">Days with it</th><th>Means</th><th /></tr></thead>
      <tbody>{rows.map((c) => (
        <tr key={c.code}>
          <td className="hr-mono"><b>{c.code}</b></td><td className="r">{c.rows.toLocaleString("en-IN")}</td>
          <td><select className="input input--sm" aria-label={`Meaning of code ${c.code}`} disabled={disabled} value={value[c.code] || ""} onChange={(e) => onChange(c.code, e.target.value)}><option value="">— not set —</option>{opts.map((o) => <option key={o} value={o}>{MEANING[o]}</option>)}</select></td>
          <td>{c.confirmed ? <span className="hr-pill hr-pill--active">confirmed</span> : c.meaning ? <span className="hr-pill hr-pill--pending">suggested</span> : <span className="hr-pill hr-pill--exited">not set</span>}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

const SaveBtn = ({ show, busy, onClick }) => (show ? <div className="hr-actions bio-save"><button className="btn btn--primary" disabled={busy} onClick={onClick}><Save size={14} /> {busy ? "Saving…" : "Save"}</button></div> : null);

/* ------------------------------------------------------------------------------------------- *
 * Saved months (round 121)
 * ------------------------------------------------------------------------------------------- */

const num1 = (v) => (v === null || v === undefined ? "—" : Number.isInteger(v) ? v : Number(v).toFixed(1));
const MARK_CLS = { P: "present", HD: "half", HL: "half", L: "leave", "L½": "leave", A: "absent", WO: "off", H: "off", "-": "nopunch", "?": "unmapped" };
const download = async (url, params, name, toast) => {
  try {
    const r = await api.get(url, { params, responseType: "blob" });
    const href = URL.createObjectURL(r.data);
    const a = Object.assign(document.createElement("a"), { href, download: name });
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(href);
  } catch (e) { toast.error(err(e)); }
};
const problemsOf = (e) => e?.response?.data?.error?.problems || null;

function SavedTab() {
  const toast = useToast();
  const { can } = useAuth();
  const { data: list, loading, reload } = useResource("/hr/biometric/months");
  const [sel, setSel] = useState(null);
  const [act, setAct] = useState(null); // { month, kind: "close" | "reopen", check?, problems?, reason }
  const [busy, setBusy] = useState(false);
  if (loading && !list) return <Loading />;
  const months = list?.months || [];
  const canClose = Boolean(list?.canClose && can("hr.approve"));

  const check = async (month) => {
    setBusy(true); setAct({ month, kind: "close" });
    try { const c = unwrap(await api.get(`/hr/biometric/months/${month}/check`)); setAct({ month, kind: "close", check: c, problems: c.problems }); }
    catch (e) { setAct({ month, kind: "close", problems: problemsOf(e) || [{ message: err(e) }] }); }
    finally { setBusy(false); }
  };
  const close = async (month) => {
    setBusy(true);
    try { const r = unwrap(await api.post(`/hr/biometric/months/${month}/close`)); toast.success(`${month} closed — ${r.people} people saved as version ${r.version}`); setAct(null); setSel(month); reload(); }
    catch (e) { setAct((a) => ({ ...a, problems: problemsOf(e) || [{ message: err(e) }] })); }
    finally { setBusy(false); }
  };
  const reopen = async (month, reason) => {
    setBusy(true);
    try { await api.post(`/hr/biometric/months/${month}/reopen`, { reason }); toast.success(`${month} reopened — the saved version is kept`); setAct(null); reload(); }
    catch (e) { toast.error(err(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="hr-card">
      <p className="hr-small hr-muted" style={{ marginTop: 0 }}>
        When a month is over and checked, HR closes it: every person's month — counted days, the day-by-day muster roll, late and overtime minutes, days on site — is saved as it is, and later OnTime data no longer changes it.
        A closed month can be reopened with a reason and closed again; each closing is kept as its own version.
        {!canClose && " Closing and reopening needs HR approval rights and access to all plants."}
      </p>
      <div className="hr-table-wrap"><table className="hr-table bio-table" data-testid="saved-months">
        <thead><tr><th>Month</th><th>Status</th><th>Closed</th><th className="r">People</th><th className="r">OnTime rows now</th><th /></tr></thead>
        <tbody>
          {months.map((m) => (
            <tr key={m.month} data-month={m.month} className={sel === m.month ? "is-sel" : ""}>
              <td className="hr-mono">{m.month}</td>
              <td>{m.status === "CLOSED" ? <span className="hr-pill bio-kind bio-kind--present">Closed · v{m.version}</span>
                : m.status === "REOPENED" ? <span className="hr-pill bio-kind bio-kind--half" title={m.reopenReason || ""}>Reopened · v{m.version} not final</span>
                  : <span className="hr-pill bio-kind bio-kind--nopunch">{m.ended ? "Not closed" : "Month running"}</span>}</td>
              <td>{m.closedAt ? <>{when(m.closedAt)}<div className="hr-small hr-muted">{m.closedByName}</div></> : "—"}</td>
              <td className="r">{m.version ? m.people : "—"}</td>
              <td className="r">{m.ontimeRows ? m.ontimeRows.toLocaleString("en-IN") : "—"}</td>
              <td className="bio-actions">
                {m.version > 0 && <button className="btn btn--sm" onClick={() => setSel(sel === m.month ? null : m.month)}>{sel === m.month ? "Hide" : "View"}</button>}
                {m.version > 0 && <button className="btn btn--sm" onClick={() => download(`/hr/biometric/months/${m.month}/export.xlsx`, {}, `attendance-${m.month}.xlsx`, toast)}><Download size={13} /> Excel</button>}
                {canClose && m.status !== "CLOSED" && m.ended && <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => check(m.month)}>{m.status === "REOPENED" ? "Check & close again" : "Check & close"}</button>}
                {canClose && m.status === "CLOSED" && <button className="btn btn--sm" disabled={busy} onClick={() => setAct({ month: m.month, kind: "reopen", reason: "" })}>Reopen</button>}
              </td>
            </tr>
          ))}
          {!months.length && <tr><td colSpan={6} className="hr-empty">No months yet — they appear once OnTime has sent its processed days.</td></tr>}
        </tbody>
      </table></div>

      {act?.kind === "close" && (
        <div className="bio-close" role="region" aria-label={`Close ${act.month}`}>
          <h3>Close {act.month}</h3>
          {busy && !act.check && !act.problems && <p className="hr-muted">Checking {act.month}…</p>}
          {act.problems?.length > 0 && (
            <div className="bio-problems" role="alert">
              <b>{act.month} cannot be closed yet:</b>
              <ul>{act.problems.map((p, i) => <li key={i}>{p.message}{p.items?.length ? <ul>{p.items.slice(0, 12).map((x, j) => <li key={j} className="hr-small">{x}</li>)}{p.items.length > 12 && <li className="hr-small hr-muted">…and {p.items.length - 12} more</li>}</ul> : null}</li>)}</ul>
            </div>
          )}
          {act.check?.closable && !act.problems?.length && (
            <p>Ready: <b>{act.check.people}</b> people, read from <b>{act.check.ontimeRows.toLocaleString("en-IN")}</b> OnTime day rows, will be saved as version {act.check.nextVersion}. After closing, later OnTime data no longer changes this month.</p>
          )}
          <div className="hr-actions">
            <button className="btn" disabled={busy} onClick={() => setAct(null)}>Cancel</button>
            {act.check?.closable && !act.problems?.length && <button className="btn btn--primary" disabled={busy} onClick={() => close(act.month)}>{busy ? "Closing…" : `Close ${act.month}`}</button>}
            {act.problems?.length > 0 && <button className="btn" disabled={busy} onClick={() => check(act.month)}><RefreshCw size={13} /> Check again</button>}
          </div>
        </div>
      )}
      {act?.kind === "reopen" && (
        <div className="bio-close" role="region" aria-label={`Reopen ${act.month}`}>
          <h3>Reopen {act.month}</h3>
          <p className="hr-small hr-muted">The saved version stays and can still be read and downloaded; the month shows as "not final" until it is closed again, which saves a new version.</p>
          <input className="input" autoFocus placeholder="Reason (kept with the month)" value={act.reason} onChange={(e) => setAct({ ...act, reason: e.target.value })} />
          <div className="hr-actions">
            <button className="btn" disabled={busy} onClick={() => setAct(null)}>Cancel</button>
            <button className="btn btn--primary" disabled={busy || act.reason.trim().length < 5} onClick={() => reopen(act.month, act.reason.trim())}>Reopen {act.month}</button>
          </div>
        </div>
      )}

      {sel && <SavedMonth key={sel} month={sel} />}
    </div>
  );
}

function SavedMonth({ month }) {
  const toast = useToast();
  const [version, setVersion] = useState("");
  const [view, setView] = useState("summary");
  const [q, setQ] = useState("");
  const [person, setPerson] = useState(null);
  const { data: d, loading, error } = useResource(`/hr/biometric/months/${month}`, { version: version || undefined, q: q.trim() || undefined });
  if (loading && !d) return <Loading />;
  if (error && !d) return <p className="hr-warn-text">{err(error)}</p>;
  if (!d) return null;
  const h = d.header || {};
  const days = Array.from({ length: d.days }, (_, i) => i + 1);
  return (
    <div className="bio-saved" data-testid="saved-month">
      <div className="bio-saved__head">
        <div>
          <h3>{month} · version {d.version} {d.final ? <span className="hr-pill bio-kind bio-kind--present">final</span> : <span className="hr-pill bio-kind bio-kind--half">{d.latest ? "reopened — not final" : "earlier version"}</span>}</h3>
          <div className="hr-small hr-muted">
            {(h.history || []).filter((x) => x.action === "CLOSED" && x.version === d.version).map((x) => <span key={x.at}>Closed by {x.byName || "HR"} on {when(x.at)}. </span>)}
            {h.snapshot?.publishedAt && <>From OnTime data published {when(h.snapshot.publishedAt)}. </>}
            {d.rows.length} people.
          </div>
        </div>
        <div className="hr-actions">
          {h.version > 1 && (
            <select className="input" aria-label="Version" value={version || String(h.version)} onChange={(e) => setVersion(e.target.value === String(h.version) ? "" : e.target.value)}>
              {Array.from({ length: h.version }, (_, i) => h.version - i).map((v) => <option key={v} value={String(v)}>Version {v}{v === h.version ? " (latest)" : ""}</option>)}
            </select>
          )}
          <button className={`btn btn--sm${view === "summary" ? " btn--primary" : ""}`} onClick={() => setView("summary")}>Summary</button>
          <button className={`btn btn--sm${view === "muster" ? " btn--primary" : ""}`} onClick={() => setView("muster")}>Muster roll</button>
          <button className="btn btn--sm" onClick={() => download(`/hr/biometric/months/${month}/export.xlsx`, { version: version || undefined }, `attendance-${month}-v${d.version}.xlsx`, toast)}><Download size={13} /> Excel</button>
        </div>
      </div>
      <input className="input" style={{ maxWidth: 280, margin: "6px 0" }} placeholder="Find a person" value={q} onChange={(e) => setQ(e.target.value)} />
      {view === "summary" ? (
        <div className="hr-table-wrap"><table className="hr-table bio-table">
          <thead><tr><th>Code</th><th>Name</th><th>Department</th><th className="r">Present</th><th className="r">Half days</th><th className="r">Leave</th><th className="r">Absent</th><th className="r">Off</th><th className="r">No row</th><th className="r">Late days</th><th className="r">OT</th><th className="r bio-sep">Days on site</th></tr></thead>
          <tbody>{d.rows.map((r) => {
            const t = r.totals || {};
            return (
              <tr key={r.employee}>
                <td className="hr-mono">{r.code}</td>
                <td><button className="link-btn" onClick={() => setPerson(person === r.employee ? null : r.employee)}>{r.name || "(not in OnTime's list)"}</button></td>
                <td>{dept(r)}</td>
                <td className="r">{num1(t.present)}</td><td className="r">{t.halfDays || ""}</td><td className="r">{num1(t.leave) || ""}</td><td className="r">{t.absent ? num1(t.absent) : ""}</td>
                <td className="r">{(t.weeklyOff + t.holidays) || ""}</td><td className="r">{t.noRow ? <span className="hr-muted">{t.noRow}</span> : ""}</td>
                <td className="r">{t.lateDays ? `${t.lateDays} (${t.lateMinutes}m)` : ""}</td><td className="r">{t.overtimeMinutes ? hm(t.overtimeMinutes) : ""}</td>
                <td className="r bio-sep">{r.punches?.daysOnSite || ""}</td>
              </tr>
            );
          })}
          {!d.rows.length && <tr><td colSpan={12} className="hr-empty">Nobody here.</td></tr>}</tbody>
        </table></div>
      ) : (
        <div className="hr-table-wrap"><table className="hr-table bio-muster">
          <thead><tr><th>Code</th><th>Name</th>{days.map((n) => <th key={n} className="c">{n}</th>)}<th className="r">P</th><th className="r">L</th><th className="r">A</th></tr></thead>
          <tbody>{d.rows.map((r) => (
            <tr key={r.employee}>
              <td className="hr-mono">{r.code}</td><td className="bio-muster__name">{r.name || "—"}</td>
              {days.map((n) => { const m = r.grid?.[n - 1] || ""; return <td key={n} className={`c${m ? ` bio-m bio-kind--${MARK_CLS[m] || "nopunch"}` : ""}`}>{m}</td>; })}
              <td className="r">{num1(r.totals?.present)}</td><td className="r">{num1(r.totals?.leave)}</td><td className="r">{num1(r.totals?.absent)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <p className="hr-small hr-muted">{(d.marks || []).filter(([k]) => k).map(([k, v]) => `${k} = ${v}`).join(" · ")} · blank = no OnTime row that day.</p>
      {person !== null && <PersonMonths employee={person} onClose={() => setPerson(null)} />}
    </div>
  );
}

function PersonMonths({ employee, onClose }) {
  const { data: d, loading } = useResource(`/hr/biometric/employee-months/${employee}`);
  if (loading && !d) return <Loading />;
  return (
    <div className="bio-close" data-testid="person-months">
      <div className="bio-saved__head"><h3>{d?.code} {d?.name} — every saved month</h3><button className="btn btn--sm" onClick={onClose}>Close</button></div>
      <div className="hr-table-wrap"><table className="hr-table bio-table">
        <thead><tr><th>Month</th><th>Status</th><th className="r">Present</th><th className="r">Half days</th><th className="r">Leave</th><th className="r">Absent</th><th className="r">Off</th><th className="r">Late days</th><th className="r">OT</th><th className="r">Days on site</th></tr></thead>
        <tbody>{(d?.rows || []).map((r) => {
          const t = r.totals || {};
          return (
            <tr key={r.month}>
              <td className="hr-mono">{r.month}</td><td>{r.final ? `v${r.version}` : `v${r.version} · reopened`}</td>
              <td className="r">{num1(t.present)}</td><td className="r">{t.halfDays || ""}</td><td className="r">{num1(t.leave) || ""}</td><td className="r">{t.absent ? num1(t.absent) : ""}</td>
              <td className="r">{(t.weeklyOff + t.holidays) || ""}</td><td className="r">{t.lateDays || ""}</td><td className="r">{t.overtimeMinutes ? hm(t.overtimeMinutes) : ""}</td><td className="r">{r.punches?.daysOnSite || ""}</td>
            </tr>
          );
        })}
        {!d?.rows?.length && <tr><td colSpan={10} className="hr-empty">No saved months for this person.</td></tr>}</tbody>
      </table></div>
    </div>
  );
}
