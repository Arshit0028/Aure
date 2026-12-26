import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Plus, Search, Pencil, X, Eye, Download, ShieldCheck, ShieldAlert } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import { JoiningPanel, JoinPill } from "./HrJoining.jsx";

/** Employees: list, add / edit, profile with leave, attendance and documents. */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const TYPES = ["PERMANENT", "PROBATION", "CONTRACT", "TRAINEE", "APPRENTICE", "CASUAL"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/* Defined once, outside the form: a component re-created on every render would lose the cursor on each keystroke. */
const F = ({ label, children, wide }) => <label className={`hr-field${wide ? " hr-field--wide" : ""}`}><span>{label}</span>{children}</label>;
const Pill = ({ s }) => <span className={`hr-pill hr-pill--${String(s).toLowerCase()}`}>{String(s).replace("_", " ").toLowerCase()}</span>;
const csvCell = (v) => {
  const s = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function HrEmployees() {
  const { can } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const [plant, setPlant] = useState("");
  const [department, setDepartment] = useState("");
  const [status, setStatus] = useState("CURRENT");
  const [joining, setJoining] = useState("");
  const [kyc, setKyc] = useState("");
  const { data: ref } = useResource("/hr/reference");
  const { data, loading, reload } = useResource("/hr/employees", {
    q: q || undefined,
    plant: plant || undefined,
    department: department || undefined,
    status,
    onboarding: joining || undefined,
  });
  const allRows = Array.isArray(data) ? data : [];
  const rows = useMemo(() => {
    if (!kyc) return allRows;
    return allRows.filter((e) => {
      const hasPan = Boolean(e.statutory?.pan);
      const hasBank = Boolean(e.bank?.account);
      if (kyc === "READY") return hasPan && hasBank;
      if (kyc === "GAPS") return !hasPan || !hasBank;
      if (kyc === "NO_LOGIN") return !e.login;
      return true;
    });
  }, [allRows, kyc]);
  const [adding, setAdding] = useState(params.get("new") === "1");
  const exportCsv = () => {
    if (!rows.length) return;
    const headers = ["Code", "Name", "Phone", "Email", "Designation", "Employment Type", "Department", "Plant", "ERP User ID", "Joined", "Status", "KYC Readiness"];
    const lines = rows.map((e) => {
      const missing = [!e.statutory?.pan && "PAN", !e.bank?.account && "Bank"].filter(Boolean);
      return [
        e.code, e.name, e.phone || "", e.email || e.login?.email || "",
        e.designation || "", e.employmentType || "", e.department?.name || "", e.plant?.code || "",
        e.login?.userId || "", iso(e.dateOfJoining), e.status,
        missing.length ? `Missing ${missing.join(" & ")}` : "Payroll ready",
      ];
    });
    const csv = [headers.map(csvCell).join(","), ...lines.map((r) => r.map(csvCell).join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), { href: url, download: `employees-${iso(new Date())}.csv` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast.success(`Exported ${rows.length} employee(s)`);
  };
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Employees</h1><p className="hr-muted">Everyone on the rolls of every plant you can see.</p></div>
        <div className="hr-actions">
          {rows.length > 0 && <button className="btn" onClick={exportCsv}><Download size={14} /> Export CSV</button>}
          {(can("hr.approve") || can("admin.update")) && <Link className="btn btn--primary" to="/hr/joining?new=1"><Plus size={14} /> New joiner (with login)</Link>}
          {can("hr.create") && <button className="btn" onClick={() => setAdding(true)}><Plus size={14} /> Add record only</button>}
        </div></header>
      <div className="hr-card">
        <div className="hr-toolbar">
          <label className="hr-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, code, designation or phone" /></label>
          <select className="input" value={plant} onChange={(e) => setPlant(e.target.value)}><option value="">All plants</option>{ref?.plants?.map((p) => <option key={p._id} value={p._id}>{p.code}</option>)}</select>
          <select className="input" value={department} onChange={(e) => setDepartment(e.target.value)}><option value="">All departments</option>{ref?.departments?.map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}</select>
          <select className="input" value={kyc} onChange={(e) => setKyc(e.target.value)}><option value="">All KYC</option><option value="READY">Payroll ready</option><option value="GAPS">Missing PAN / Bank</option><option value="NO_LOGIN">No ERP login</option></select>
          <select className="input" value={joining} onChange={(e) => setJoining(e.target.value)}><option value="">Any joining status</option><option value="OPEN">Joining open</option><option value="SUBMITTED">Details to verify</option><option value="DETAILS_PENDING">Details pending</option><option value="VERIFIED">Verified</option></select>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}><option value="CURRENT">Current</option><option value="ACTIVE">Active</option><option value="ON_NOTICE">On notice</option><option value="EXITED">Left</option><option value="ALL">All</option></select>
          <span className="hr-muted hr-small">{rows.length} people</span>
        </div>
        {loading && !data ? <div className="hr-skel" /> : !rows.length ? <p className="hr-empty">No employees match these filters.{can("hr.create") ? " Add a new joiner, or put existing ERP logins on the rolls from Joining." : ""}</p> : (
          <div className="hr-table-wrap"><table className="hr-table">
            <thead><tr><th>Code</th><th>Name</th><th>Designation</th><th>Department</th><th>Plant</th><th>Signs in as</th><th>KYC</th><th>Joined</th><th>Status</th></tr></thead>
            <tbody>{rows.map((e) => {
              const missing = [!e.statutory?.pan && "PAN", !e.bank?.account && "Bank"].filter(Boolean);
              return (
                <tr key={e._id} className="hr-click" onClick={() => navigate(`/hr/employees/${e._id}`)}>
                  <td className="hr-mono">{e.code}</td><td><strong>{e.name}</strong>{e.phone && <div className="hr-muted hr-small">{e.phone}</div>}</td>
                  <td>{e.designation || "—"}<div className="hr-muted hr-small">{e.employmentType?.toLowerCase()}</div></td><td>{e.department?.name || "—"}</td><td>{e.plant?.code}</td>
                  <td className="hr-small">{e.login ? <><span className="hr-mono">{e.login.userId || "—"}</span>{e.login.email && <div className="hr-muted">{e.login.email}</div>}{e.login.active === false && <div className="hr-warn-text">login inactive</div>}</> : <span className="hr-muted">no login</span>}</td>
                  <td>{missing.length ? <span className="hr-pill hr-pill--warn"><ShieldAlert size={11} /> No {missing.join("/")}</span> : <span className="hr-pill hr-pill--ok"><ShieldCheck size={11} /> Ready</span>}</td>
                  <td className="hr-nowrap">{day(e.dateOfJoining)}</td><td><Pill s={e.status} /> <JoinPill s={e.onboarding?.status === "VERIFIED" ? null : e.onboarding?.status} /></td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </div>
      {adding && <EmployeeForm refData={ref} onClose={() => { setAdding(false); if (params.get("new")) setParams({}); }} onSaved={(e) => { reload(); navigate(`/hr/employees/${e._id}`); }} />}
    </div>
  );
}

export function EmployeeForm({ employee, refData, onClose, onSaved }) {
  const toast = useToast();
  const { data: people } = useResource("/hr/employees", { status: "CURRENT" });
  const e = employee || {};
  const [f, setF] = useState({
    code: "", name: e.name || "", gender: e.gender || "", dateOfBirth: iso(e.dateOfBirth), phone: e.phone || "", email: e.email || "", address: e.address || "",
    plant: e.plant?._id || e.plant || "", department: e.department?._id || "", designation: e.designation || "", grade: e.grade || "", employmentType: e.employmentType || "PERMANENT",
    dateOfJoining: iso(e.dateOfJoining), probationEndDate: iso(e.probationEndDate), reportingManager: e.reportingManager?._id || "", shift: e.shift?._id || "", user: e.user?._id || "",
    weeklyOffs: e.weeklyOffs || [0], ecName: e.emergencyContact?.name || "", ecRelation: e.emergencyContact?.relation || "", ecPhone: e.emergencyContact?.phone || "",
    pan: "", aadhaar: "", uan: e.statutory?.uan || "", esicNumber: e.statutory?.esicNumber || "", pfApplicable: e.statutory?.pfApplicable ?? true, esiApplicable: e.statutory?.esiApplicable ?? false,
    bankName: e.bank?.name || "", ifsc: e.bank?.ifsc || "", account: "",
  });
  const [busy, setBusy] = useState(false);
  const set = (k) => (ev) => setF({ ...f, [k]: ev.target.type === "checkbox" ? ev.target.checked : ev.target.value });
  const save = async () => {
    setBusy(true);
    const body = {
      ...(employee ? {} : { code: f.code || undefined }), name: f.name, gender: f.gender || undefined, dateOfBirth: f.dateOfBirth || undefined, phone: f.phone, email: f.email, address: f.address,
      plant: f.plant, department: f.department || null, designation: f.designation, grade: f.grade, employmentType: f.employmentType, dateOfJoining: f.dateOfJoining, probationEndDate: f.probationEndDate || null,
      reportingManager: f.reportingManager || null, shift: f.shift || null, user: f.user || null, weeklyOffs: f.weeklyOffs,
      emergencyContact: { name: f.ecName, relation: f.ecRelation, phone: f.ecPhone },
      statutory: { ...(f.pan ? { pan: f.pan } : {}), ...(f.aadhaar ? { aadhaar: f.aadhaar } : {}), uan: f.uan || null, esicNumber: f.esicNumber || null, pfApplicable: f.pfApplicable, esiApplicable: f.esiApplicable },
      bank: { name: f.bankName || null, ifsc: f.ifsc || null, ...(f.account ? { account: f.account } : {}) },
    };
    try {
      const saved = unwrap(employee ? await api.patch(`/hr/employees/${employee._id}`, body) : await api.post("/hr/employees", body));
      toast.success(employee ? "Saved" : `${saved.code} added`);
      onSaved?.(saved);
      onClose();
    } catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  return (
    <div className="hr-modal" role="dialog" aria-modal="true" aria-label={employee ? "Edit employee" : "Add employee"}>
      <div className="hr-modal__box">
        <div className="hr-modal__head"><strong>{employee ? `Edit ${employee.code}` : "Add employee"}</strong><button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        <h3>Person</h3>
        <div className="hr-form">
          <F label="Full name"><input className="input" value={f.name} onChange={set("name")} /></F>
          <F label="Gender"><select className="input" value={f.gender} onChange={set("gender")}><option value="">—</option><option value="MALE">Male</option><option value="FEMALE">Female</option><option value="OTHER">Other</option></select></F>
          <F label="Date of birth"><input className="input" type="date" value={f.dateOfBirth} onChange={set("dateOfBirth")} /></F>
          <F label="Phone"><input className="input" value={f.phone} onChange={set("phone")} /></F>
          <F label="E-mail"><input className="input" value={f.email} onChange={set("email")} /></F>
          <F label="Address" wide><input className="input" value={f.address} onChange={set("address")} /></F>
          <F label="Emergency contact"><input className="input" value={f.ecName} onChange={set("ecName")} placeholder="Name" /></F>
          <F label="Relation"><input className="input" value={f.ecRelation} onChange={set("ecRelation")} /></F>
          <F label="Their phone"><input className="input" value={f.ecPhone} onChange={set("ecPhone")} /></F>
        </div>
        <h3>Job</h3>
        <div className="hr-form">
          {!employee && <F label="Employee code (blank = next in plant)"><input className="input" value={f.code} onChange={set("code")} /></F>}
          <F label="Plant"><select className="input" value={f.plant} onChange={set("plant")}><option value="">Choose…</option>{refData?.plants?.map((p) => <option key={p._id} value={p._id}>{p.code} — {p.name}</option>)}</select></F>
          <F label="Department"><select className="input" value={f.department} onChange={set("department")}><option value="">—</option>{refData?.departments?.map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}</select></F>
          <F label="Designation"><input className="input" value={f.designation} onChange={set("designation")} /></F>
          <F label="Grade"><input className="input" value={f.grade} onChange={set("grade")} /></F>
          <F label="Employment type"><select className="input" value={f.employmentType} onChange={set("employmentType")}>{TYPES.map((t) => <option key={t} value={t}>{t.toLowerCase()}</option>)}</select></F>
          <F label="Date of joining"><input className="input" type="date" value={f.dateOfJoining} onChange={set("dateOfJoining")} /></F>
          <F label="Probation ends"><input className="input" type="date" value={f.probationEndDate} onChange={set("probationEndDate")} /></F>
          <F label="Reports to"><select className="input" value={f.reportingManager} onChange={set("reportingManager")}><option value="">—</option>{(Array.isArray(people) ? people : []).filter((p) => p._id !== e._id).map((p) => <option key={p._id} value={p._id}>{p.code} — {p.name}</option>)}</select></F>
          <F label="Shift"><select className="input" value={f.shift} onChange={set("shift")}><option value="">—</option>{refData?.shifts?.map((s) => <option key={s._id} value={s._id}>{s.code} {s.startTime ? `(${s.startTime}–${s.endTime})` : ""}</option>)}</select></F>
          <F label="ERP login (for self-service and production attendance)"><select className="input" value={f.user} onChange={set("user")}><option value="">— none —</option>{refData?.users?.map((u) => <option key={u._id} value={u._id}>{u.name} · {u.email}</option>)}</select></F>
          <F label="Weekly off" wide><div className="hr-days">{DAYS.map((d, i) => <label key={d}><input type="checkbox" checked={f.weeklyOffs.includes(i)} onChange={(ev) => setF({ ...f, weeklyOffs: ev.target.checked ? [...f.weeklyOffs, i] : f.weeklyOffs.filter((x) => x !== i) })} /> {d}</label>)}</div></F>
        </div>
        <h3>Statutory and bank <small className="hr-muted">— shown masked; full values only to HR managers</small></h3>
        <div className="hr-form">
          <F label={`PAN${e.statutory?.pan ? ` (now ${e.statutory.pan})` : ""}`}><input className="input" value={f.pan} onChange={set("pan")} placeholder="ABCDE1234F" /></F>
          <F label={`Aadhaar — only the last 4 digits are kept${e.statutory?.aadhaarLast4 ? ` (now …${e.statutory.aadhaarLast4})` : ""}`}><input className="input" value={f.aadhaar} onChange={set("aadhaar")} inputMode="numeric" /></F>
          <F label="UAN (PF)"><input className="input" value={f.uan} onChange={set("uan")} inputMode="numeric" /></F>
          <F label="ESIC number"><input className="input" value={f.esicNumber} onChange={set("esicNumber")} /></F>
          <F label="PF / ESI"><div className="hr-days"><label><input type="checkbox" checked={f.pfApplicable} onChange={set("pfApplicable")} /> PF applies</label><label><input type="checkbox" checked={f.esiApplicable} onChange={set("esiApplicable")} /> ESI applies</label></div></F>
          <F label="Bank"><input className="input" value={f.bankName} onChange={set("bankName")} /></F>
          <F label="IFSC"><input className="input" value={f.ifsc} onChange={set("ifsc")} /></F>
          <F label={`Account number${e.bank?.account ? ` (now ${e.bank.account})` : ""} — stored encrypted`}><input className="input" value={f.account} onChange={set("account")} inputMode="numeric" autoComplete="off" /></F>
        </div>
        <div className="hr-modal__actions"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn--primary" disabled={busy || !f.name || !f.plant || !f.dateOfJoining} onClick={save}>{busy ? "Saving…" : "Save"}</button></div>
      </div>
    </div>
  );
}

export function HrEmployee() {
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const { data: e, reload } = useResource(`/hr/employees/${id}`);
  const { data: ref } = useResource("/hr/reference");
  const { data: bal, reload: reloadBal } = useResource(`/hr/employees/${id}/balances`);
  const { data: leave } = useResource("/hr/leave", { employee: id, status: "ALL" });
  const month = new Date().toISOString().slice(0, 7);
  const { data: att } = useResource(e ? "/hr/attendance/month" : null, { month, plant: e?.plant?._id });
  const [tab, setTab] = useState("overview");
  const [editing, setEditing] = useState(false);
  const [statusForm, setStatusForm] = useState(null);
  const [adj, setAdj] = useState(null);
  const [account, setAccount] = useState(null);
  const myAtt = useMemo(() => att?.rows?.find((r) => r.employee._id === id), [att, id]);
  if (!e) return <div className="hr-page"><div className="hr-skel" /></div>;
  const act = async (fn, ok) => { try { await fn(); toast.success(ok); reload(); reloadBal(); setStatusForm(null); setAdj(null); } catch (x) { toast.error(err(x)); } };
  const Row = ({ k, v }) => <div className="hr-kv"><dt>{k}</dt><dd>{v || "—"}</dd></div>;
  return (
    <div className="hr-page">
      <header className="hr-head">
        <div><Link to="/hr/employees" className="hr-link">← Employees</Link><h1>{e.name} <Pill s={e.status} /></h1><p className="hr-muted"><span className="hr-mono">{e.code}</span> · {e.designation || "—"} · {e.department?.name || "—"} · {e.plant?.code}</p></div>
        <div className="hr-actions">
          {can("hr.update") && <button className="btn" onClick={() => setEditing(true)}><Pencil size={14} /> Edit</button>}
          {can("hr.approve") && e.status === "ACTIVE" && <button className="btn" onClick={() => setStatusForm({ status: "ON_NOTICE", date: new Date().toISOString().slice(0, 10), reason: "" })}>Notice</button>}
          {can("hr.approve") && e.status !== "EXITED" && <button className="btn" onClick={() => setStatusForm({ status: "EXITED", date: new Date().toISOString().slice(0, 10), reason: "" })}>Exit</button>}
          {can("hr.approve") && e.status !== "ACTIVE" && <button className="btn" onClick={() => act(() => api.post(`/hr/employees/${id}/status`, { status: "ACTIVE" }), "Active again")}>Re-activate</button>}
        </div>
      </header>
      {statusForm && (
        <div className="hr-card hr-inline">
          <strong>{statusForm.status === "EXITED" ? "Exit" : "Notice period"}</strong>
          <input className="input" type="date" value={statusForm.date} onChange={(x) => setStatusForm({ ...statusForm, date: x.target.value })} />
          <input className="input" style={{ flex: 1 }} placeholder="Reason" value={statusForm.reason} onChange={(x) => setStatusForm({ ...statusForm, reason: x.target.value })} />
          <button className="btn btn--primary" onClick={() => act(() => api.post(`/hr/employees/${id}/status`, statusForm), "Saved")}>Save</button>
          <button className="btn" onClick={() => setStatusForm(null)}>Cancel</button>
        </div>
      )}
      <JoiningPanel employee={e} onChanged={reload} />
      <div className="hr-tabs">{[["overview", "Overview"], ["leave", "Leave"], ["attendance", "Attendance"], ["documents", "Documents"]].map(([k, l]) => <button key={k} className={`hr-tab${tab === k ? " is-on" : ""}`} onClick={() => setTab(k)}>{l}</button>)}</div>
      {tab === "overview" && (
        <div className="hr-grid hr-grid--3">
          <div className="hr-card"><h2>Job</h2><dl>
            <Row k="Joined" v={day(e.dateOfJoining)} /><Row k="Employment" v={e.employmentType?.toLowerCase()} /><Row k="Probation ends" v={e.probationEndDate && day(e.probationEndDate)} />
            <Row k="Grade" v={e.grade} /><Row k="Reports to" v={e.reportingManager && `${e.reportingManager.name} (${e.reportingManager.code})`} />
            <Row k="Shift" v={e.shift && `${e.shift.code}${e.shift.startTime ? ` ${e.shift.startTime}–${e.shift.endTime}` : ""}`} />
            <Row k="Weekly off" v={(e.weeklyOffs || []).map((d) => DAYS[d]).join(", ")} /><Row k="ERP login" v={e.user && `${e.user.name}${e.user.email && !/\.invalid$/i.test(e.user.email) ? ` · ${e.user.email}` : ""}`} />
            {e.status !== "ACTIVE" && <Row k={e.status === "EXITED" ? "Left on" : "Notice from"} v={`${day(e.exitDate || e.noticeDate)}${e.exitReason ? ` — ${e.exitReason}` : ""}`} />}
          </dl></div>
          <div className="hr-card"><h2>Person</h2><dl>
            <Row k="Date of birth" v={e.dateOfBirth && day(e.dateOfBirth)} /><Row k="Gender" v={e.gender?.toLowerCase()} /><Row k="Phone" v={e.phone} /><Row k="E-mail" v={e.email} />
            <Row k="Address" v={e.address} /><Row k="Emergency" v={e.emergencyContact?.name && `${e.emergencyContact.name} (${e.emergencyContact.relation || "—"}) ${e.emergencyContact.phone || ""}`} />
          </dl></div>
          <div className="hr-card"><h2>Statutory and bank</h2><dl>
            <Row k="PAN" v={e.statutory?.pan} /><Row k="Aadhaar" v={e.statutory?.aadhaarLast4 && `XXXX XXXX ${e.statutory.aadhaarLast4}`} /><Row k="UAN" v={e.statutory?.uan} /><Row k="ESIC" v={e.statutory?.esicNumber} />
            <Row k="PF / ESI" v={`${e.statutory?.pfApplicable ? "PF" : "no PF"} · ${e.statutory?.esiApplicable ? "ESI" : "no ESI"}`} />
            <Row k="Bank" v={e.bank?.name && `${e.bank.name} · ${e.bank.ifsc || ""}`} />
            <Row k="Account" v={account || e.bank?.account} />
          </dl>
            {can("hr.approve") && e.bank?.account && !account && <button className="btn btn--sm" onClick={async () => { try { setAccount(unwrap(await api.get(`/hr/employees/${id}/bank`)).account); } catch (x) { toast.error(err(x)); } }}><Eye size={13} /> Show full account (logged)</button>}
          </div>
        </div>
      )}
      {tab === "leave" && (
        <>
          <div className="hr-grid hr-grid--4">{(bal || []).map((b) => <div key={b.type._id} className="hr-stat"><div className="hr-stat__label">{b.type.name}</div><div className="hr-stat__value">{b.type.paid ? b.available : b.used}</div><div className="hr-stat__hint">{b.type.paid ? `of ${b.entitled + b.adjusted} · used ${b.used}${b.pending ? ` · pending ${b.pending}` : ""}` : "days taken (unpaid)"}</div></div>)}</div>
          {can("hr.approve") && (adj ? (
            <div className="hr-card hr-inline">
              <select className="input" value={adj.type} onChange={(x) => setAdj({ ...adj, type: x.target.value })}><option value="">Leave type…</option>{(bal || []).filter((b) => b.type.paid).map((b) => <option key={b.type._id} value={b.type._id}>{b.type.code}</option>)}</select>
              <select className="input" value={adj.kind} onChange={(x) => setAdj({ ...adj, kind: x.target.value })}>{["OPENING", "CARRY_FORWARD", "CREDIT", "ENCASHMENT", "CORRECTION"].map((k) => <option key={k} value={k}>{k.replace("_", " ").toLowerCase()}</option>)}</select>
              <input className="input" style={{ width: 90 }} value={adj.days} onChange={(x) => setAdj({ ...adj, days: x.target.value })} placeholder="± days" />
              <input className="input" style={{ flex: 1 }} value={adj.reason} onChange={(x) => setAdj({ ...adj, reason: x.target.value })} placeholder="Reason" />
              <button className="btn btn--primary" onClick={() => act(() => api.post(`/hr/employees/${id}/leave-adjustments`, { ...adj, days: Number(adj.days) }), "Balance adjusted")}>Save</button>
              <button className="btn" onClick={() => setAdj(null)}>Cancel</button>
            </div>
          ) : <button className="btn btn--sm" onClick={() => setAdj({ type: "", kind: "OPENING", days: "", reason: "" })}>Adjust a balance (opening, carry forward…)</button>)}
          <div className="hr-card"><h2>Requests</h2>{(leave || []).length ? <table className="hr-table"><thead><tr><th>No.</th><th>Type</th><th>Dates</th><th>Days</th><th>Status</th><th>Reason</th></tr></thead><tbody>{leave.map((l) => <tr key={l._id}><td className="hr-mono">{l.number}</td><td>{l.typeCode}</td><td>{l.from}{l.to !== l.from ? ` → ${l.to}` : ""}</td><td>{l.days}</td><td><Pill s={l.status} /></td><td className="hr-small">{l.reason}{l.decisionNote ? ` — ${l.decisionNote}` : ""}</td></tr>)}</tbody></table> : <p className="hr-muted">No leave yet.</p>}</div>
        </>
      )}
      {tab === "attendance" && (
        <div className="hr-card"><h2>This month ({month})</h2>{myAtt ? (
          <div className="hr-grid hr-grid--stats">
            <div className="hr-stat"><div className="hr-stat__label">Present</div><div className="hr-stat__value">{myAtt.PRESENT + myAtt.HALF_DAY + myAtt.ON_DUTY}</div><div className="hr-stat__hint">{myAtt.workedHours ? `${myAtt.workedHours} worked hrs` : `${myAtt.HALF_DAY ? `${myAtt.HALF_DAY} half-day equiv` : "Full + on-duty"}`}</div></div>
            <div className="hr-stat"><div className="hr-stat__label">Leave</div><div className="hr-stat__value">{myAtt.LEAVE}</div><div className="hr-stat__hint">{myAtt.unpaidLeave ? `${myAtt.paidLeave ?? 0} paid · ${myAtt.unpaidLeave} LOP` : "All paid leave"}</div></div>
            <div className="hr-stat"><div className="hr-stat__label">Absent</div><div className="hr-stat__value">{myAtt.ABSENT}</div></div>
            <div className="hr-stat"><div className="hr-stat__label">Weekly off / holiday</div><div className="hr-stat__value">{myAtt.WEEKLY_OFF + myAtt.HOLIDAY}</div></div>
            <div className={`hr-stat${myAtt.unmarked ? " hr-stat--warn" : ""}`}><div className="hr-stat__label">Not marked</div><div className="hr-stat__value">{myAtt.unmarked}</div></div>
            <div className="hr-stat hr-stat--ok"><div className="hr-stat__label">Paid days</div><div className="hr-stat__value">{myAtt.paidDays}</div><div className="hr-stat__hint">LOP excluded</div></div>
          </div>
        ) : <p className="hr-muted">No attendance this month.</p>}</div>
      )}
      {tab === "documents" && <BusinessDocuments entityType="Employee" entityId={id} title="Employee documents" />}
      {editing && <EmployeeForm employee={e} refData={ref} onClose={() => setEditing(false)} onSaved={() => reload()} />}
    </div>
  );
}

export default HrEmployees;
