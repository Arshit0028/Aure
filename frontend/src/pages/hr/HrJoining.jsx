import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { UserPlus, Printer, Copy, X, KeyRound, CheckCircle2, Undo2, Link2 } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/**
 * Joining — every ERP login is a person on the HR rolls.
 *
 * HR adds a joiner with only the company's part (name, plant, department,
 * designation, joining date, type, roles). The ERP generates the User ID
 * (the employee code), a temporary password, and the access; the joining slip
 * is printed and handed over. The person sets their password and fills in their
 * own details at first sign-in; HR verifies them here.
 */
const unwrap = (r) => r?.data?.data ?? r?.data;
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—");
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const TYPES = ["PERMANENT", "PROBATION", "CONTRACT", "TRAINEE", "APPRENTICE", "CASUAL"];
const F = ({ label, children, wide }) => <label className={`hr-field${wide ? " hr-field--wide" : ""}`}><span>{label}</span>{children}</label>;
export const JOIN_LABEL = { DETAILS_PENDING: "details pending", SUBMITTED: "to verify", RETURNED: "returned", VERIFIED: "verified" };
export const JoinPill = ({ s }) => (s ? <span className={`hr-pill hr-pill--join-${s.toLowerCase()}`}>{JOIN_LABEL[s] || s}</span> : null);

/* ------------------------------- joining slip ------------------------------- */

export function JoiningSlip({ slip, onClose }) {
  const toast = useToast();
  const text = `User ID: ${slip.userId}${slip.email ? `\nOr e-mail: ${slip.email}` : ""}\nTemporary password: ${slip.password}`;
  const print = () => {
    const w = window.open("", "_blank", "width=520,height=640"); // our own content: noopener would hand back null
    if (!w) return toast.error("Allow pop-ups to print the slip.");
    const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    w.document.write(`<!doctype html><title>Joining slip ${esc(slip.userId)}</title><style>body{font:14px/1.5 system-ui,sans-serif;padding:28px;color:#0f172a}h1{font-size:18px;margin:0 0 4px}small{color:#64748b}table{margin:18px 0;border-collapse:collapse;width:100%}td{padding:8px 10px;border:1px solid #cbd5e1}td:first-child{color:#475569;width:42%}.pw{font:600 18px ui-monospace,monospace;letter-spacing:.06em}ol{padding-left:18px}</style>
<h1>ERP sign-in — ${esc(slip.name)}</h1><small>${esc(slip.plant || "")} · issued ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</small>
<table><tr><td>User ID</td><td class="pw">${esc(slip.userId)}</td></tr>${slip.email ? `<tr><td>Or work e-mail</td><td>${esc(slip.email)}</td></tr>` : ""}<tr><td>Temporary password</td><td class="pw">${esc(slip.password)}</td></tr>${slip.roles ? `<tr><td>Access</td><td>${esc(slip.roles.join(", "))} · ${esc(slip.plant || "")}</td></tr>` : ""}</table>
<ol><li>Open the ERP and sign in with the User ID and the temporary password.</li><li>Choose your own password.</li><li>Fill in your details and send them to HR.</li></ol><small>Keep this slip private. The temporary password stops working once you set your own.</small>`);
    w.document.close(); w.focus(); w.print();
  };
  return (
    <div className="hr-modal" role="dialog" aria-modal="true" aria-label="Joining slip">
      <div className="hr-modal__box hr-slip">
        <div className="hr-modal__head"><strong><KeyRound size={15} /> Sign-in for {slip.name}</strong><button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        <p className="hr-warn">Shown once. Print it or copy it now — it cannot be seen again (a new one can be issued).</p>
        <dl className="hr-slip__grid">
          <dt>User ID</dt><dd className="hr-mono hr-slip__big">{slip.userId}</dd>
          {slip.email && <><dt>Or work e-mail</dt><dd>{slip.email}</dd></>}
          <dt>Temporary password</dt><dd className="hr-mono hr-slip__big">{slip.password}</dd>
          {slip.roles && <><dt>Access</dt><dd>{slip.roles.join(", ")} · {slip.plant}</dd></>}
        </dl>
        <p className="hr-muted hr-small">At first sign-in they choose their own password, then fill in their details for you to verify.</p>
        <div className="hr-modal__actions">
          <button className="btn" onClick={async () => { try { await navigator.clipboard.writeText(text); toast.success("Copied"); } catch { toast.error("Copy failed — select and copy by hand"); } }}><Copy size={14} /> Copy</button>
          <button className="btn btn--primary" onClick={print}><Printer size={14} /> Print slip</button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------- new joiner ------------------------------- */

export function JoinerForm({ onClose, onDone }) {
  const toast = useToast();
  const { data: ref } = useResource("/hr/reference");
  const { data: roles } = useResource("/hr/access/roles");
  const roleList = (Array.isArray(roles) ? roles : []).filter((r) => r.assignable);
  const plants = ref?.plants || [];
  const [f, setF] = useState({ name: "", plant: "", department: "", designation: "", employmentType: "PERMANENT", dateOfJoining: today(), email: "", createLogin: true, roles: new Set() });
  const [busy, setBusy] = useState(false);
  const plant = f.plant || (plants.length === 1 ? plants[0]._id : "");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async () => {
    setBusy(true);
    try {
      const r = unwrap(await api.post("/hr/onboard", { ...f, plant, roles: [...f.roles], email: f.email || undefined }));
      toast.success(`${r.employee.code} ${r.employee.name} added`);
      onDone?.(r.login ? { ...r.login, name: r.employee.name } : null, r.employee);
    } catch (x) { toast.error(err(x)); } finally { setBusy(false); }
  };
  const ok = f.name.trim().length >= 2 && plant && (!f.createLogin || f.roles.size);
  return (
    <div className="hr-modal" role="dialog" aria-modal="true" aria-label="New joiner">
      <div className="hr-modal__box">
        <div className="hr-modal__head"><strong><UserPlus size={15} /> New joiner</strong><button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        <p className="hr-muted hr-small">Only the company's part. The ERP generates the User ID and a temporary password; the person fills in their own details at first sign-in.</p>
        <h3>Job</h3>
        <div className="hr-form">
          <F label="Name"><input className="input" value={f.name} onChange={set("name")} autoFocus /></F>
          <F label="Plant"><select className="input" value={plant} onChange={set("plant")}><option value="">Choose…</option>{plants.map((p) => <option key={p._id} value={p._id}>{p.code} — {p.name}</option>)}</select></F>
          <F label="Department"><select className="input" value={f.department} onChange={set("department")}><option value="">—</option>{ref?.departments?.map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}</select></F>
          <F label="Designation"><input className="input" value={f.designation} onChange={set("designation")} /></F>
          <F label="Employment type"><select className="input" value={f.employmentType} onChange={set("employmentType")}>{TYPES.map((t) => <option key={t} value={t}>{t.toLowerCase()}</option>)}</select></F>
          <F label="Date of joining"><input className="input" type="date" value={f.dateOfJoining} onChange={set("dateOfJoining")} /></F>
        </div>
        <h3>ERP access</h3>
        <div className="hr-days"><label><input type="checkbox" checked={f.createLogin} onChange={set("createLogin")} /> Give them an ERP login (User ID + temporary password)</label></div>
        {f.createLogin && (
          <>
            <div className="hr-form">
              <F label="Work e-mail (optional — they can also sign in with it)"><input className="input" value={f.email} onChange={set("email")} placeholder="name@nemr.in" /></F>
            </div>
            <p className="hr-muted hr-small">Roles — what they may do. Locked roles are given by an administrator.</p>
            <div className="hr-form">
              {roleList.map((r) => (
                <label key={r._id} className="hr-field" title={r.description}>
                  <span style={{ display: "flex", gap: 6, alignItems: "center", color: "#0f172a" }}>
                    <input type="checkbox" checked={f.roles.has(String(r._id))} onChange={(e) => { const n = new Set(f.roles); if (e.target.checked) n.add(String(r._id)); else n.delete(String(r._id)); setF({ ...f, roles: n }); }} /> {r.code}
                  </span>
                  <small className="hr-muted">{r.name}</small>
                </label>
              ))}
            </div>
          </>
        )}
        <div className="hr-modal__actions"><button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn--primary" disabled={busy || !ok} onClick={save}>{busy ? "Creating…" : f.createLogin ? "Create login and slip" : "Add to the rolls"}</button></div>
      </div>
    </div>
  );
}

/* ------------------------------- the queue page ------------------------------- */

export function HrJoining() {
  const { can } = useAuth();
  const toast = useToast();
  const { data, reload } = useResource("/hr/onboarding");
  const { data: ref } = useResource("/hr/reference");
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(params.get("new") === "1");
  const [slip, setSlip] = useState(null);
  const [linkPlant, setLinkPlant] = useState({});
  const mayOnboard = can("hr.approve") || can("admin.update");
  const q = data || { toVerify: [], waiting: [], returned: [], notOnRolls: [] };
  const link = async (u) => {
    try { const r = unwrap(await api.post("/hr/onboarding/link", { user: u._id, plant: linkPlant[u._id] || u.plant?._id })); toast.success(`${r.code} ${r.name} is on the rolls — they will be asked for their details`); reload(); } catch (x) { toast.error(err(x)); }
  };
  const List = ({ title, rows, hint, empty, cols }) => (
    <div className="hr-card">
      <h2>{title} <span className="hr-muted">({rows.length})</span></h2>
      {hint && <p className="hr-muted hr-small">{hint}</p>}
      {rows.length ? <table className="hr-table"><thead><tr><th>Code</th><th>Name</th><th>Plant</th>{cols.map((c) => <th key={c[0]}>{c[0]}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r._id}><td className="hr-mono"><Link to={`/hr/employees/${r._id}`}>{r.code}</Link></td><td><strong>{r.name}</strong>{r.designation && <div className="hr-muted hr-small">{r.designation}</div>}</td><td>{r.plant}</td>{cols.map((c) => <td key={c[0]} className="hr-small">{c[1](r)}</td>)}</tr>)}</tbody></table>
        : <p className="hr-muted">{empty}</p>}
    </div>
  );
  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Joining</h1><p className="hr-muted">Everyone who signs in to the ERP is on the rolls. New joiners get a User ID and temporary password; they fill in their own details and you verify them.</p></div>
        {mayOnboard && <button className="btn btn--primary" onClick={() => setAdding(true)}><UserPlus size={14} /> New joiner</button>}</header>
      <List title="Details to verify" rows={q.toVerify} empty="Nothing waiting." hint="Open the person, check the details against their documents, then verify or send back." cols={[["Sent", (r) => day(r.submittedAt)], ["", (r) => <Link className="btn btn--sm" to={`/hr/employees/${r._id}`}><CheckCircle2 size={13} /> Review</Link>]]} />
      <div className="hr-grid hr-grid--2">
        <List title="Waiting for their details" rows={q.waiting} empty="Nobody." cols={[["Since", (r) => day(r.invitedAt)], ["Login", (r) => (r.hasLogin ? "yes" : "no")]]} />
        <List title="Sent back to correct" rows={q.returned} empty="Nobody." cols={[["What to fix", (r) => r.returnNote]]} />
      </div>
      <div className="hr-card">
        <h2>Logins not on the rolls <span className="hr-muted">({q.notOnRolls.length})</span></h2>
        <p className="hr-muted hr-small">People who sign in to the ERP but have no employee record. Putting them on the rolls asks them for their details at their next sign-in.</p>
        {q.notOnRolls.length ? <table className="hr-table"><thead><tr><th>Name</th><th>E-mail</th><th>Roles</th><th>Plant</th><th /></tr></thead>
          <tbody>{q.notOnRolls.map((u) => (
            <tr key={u._id}><td><strong>{u.name}</strong></td><td className="hr-small">{u.email || "—"}</td><td>{u.roles.map((r) => <span key={r} className="hr-chip">{r}</span>)}</td>
              <td>{u.plant?.code && !u.allPlants ? u.plant.code : <select className="input" value={linkPlant[u._id] || u.plant?._id || ""} onChange={(e) => setLinkPlant({ ...linkPlant, [u._id]: e.target.value })}><option value="">Plant…</option>{(ref?.plants || []).map((p) => <option key={p._id} value={p._id}>{p.code}</option>)}</select>}</td>
              <td>{can("hr.create") && <button className="btn btn--sm" disabled={!(linkPlant[u._id] || u.plant?._id)} onClick={() => link(u)}><Link2 size={13} /> Put on the rolls</button>}</td></tr>))}</tbody></table>
          : <p className="hr-muted">Everyone who signs in is on the rolls.</p>}
      </div>
      {adding && <JoinerForm onClose={() => { setAdding(false); if (params.get("new")) setParams({}); }} onDone={(s) => { setAdding(false); if (params.get("new")) setParams({}); reload(); if (s) setSlip(s); }} />}
      {slip && <JoiningSlip slip={slip} onClose={() => setSlip(null)} />}
    </div>
  );
}

/* ------------------------- on the employee's own page ------------------------- */

export function JoiningPanel({ employee: e, onChanged }) {
  const { can, user: me } = useAuth();
  const toast = useToast();
  const [note, setNote] = useState(null);
  const [slip, setSlip] = useState(null);
  const st = e.onboarding?.status;
  const self = String(e.user?._id || e.user || "") === String(me?.id || me?._id || "");
  const act = async (decision) => {
    try { await api.post(`/hr/employees/${e._id}/onboarding`, { decision, note: note || undefined }); toast.success(decision === "VERIFY" ? "Verified" : "Sent back"); setNote(null); onChanged?.(); } catch (x) { toast.error(err(x)); }
  };
  const reset = async () => {
    if (!window.confirm(`Issue a new temporary password for ${e.name}? Their current password stops working and they are signed out everywhere.`)) return;
    try { const r = unwrap(await api.post(`/hr/employees/${e._id}/reset-password`, {})); setSlip({ ...r, name: e.name, plant: e.plant?.code }); } catch (x) { toast.error(err(x)); }
  };
  if (!st && !e.user) return null;
  return (
    <div className="hr-card hr-join">
      <div className="hr-join__row">
        <div><h2 style={{ margin: 0 }}>Joining and sign-in <JoinPill s={st} /></h2>
          <p className="hr-muted hr-small" style={{ margin: "4px 0 0" }}>
            {st === "DETAILS_PENDING" && `Waiting for ${e.name} to fill in their details at sign-in${e.onboarding?.invitedAt ? ` (since ${day(e.onboarding.invitedAt)})` : ""}.`}
            {st === "SUBMITTED" && `${e.name} sent their details on ${day(e.onboarding?.submittedAt)}. Check them against their documents (Documents tab), then verify or send back.`}
            {st === "RETURNED" && `Sent back: ${e.onboarding?.returnNote || ""}`}
            {st === "VERIFIED" && `Verified ${day(e.onboarding?.verifiedAt)}.`}
            {!st && "Details were keyed in by HR."}
          </p>
        </div>
        <div className="hr-actions">
          {can("hr.update") && st === "SUBMITTED" && !self && (note === null
            ? <><button className="btn btn--primary btn--sm" onClick={() => act("VERIFY")}><CheckCircle2 size={13} /> Verify</button><button className="btn btn--sm" onClick={() => setNote("")}><Undo2 size={13} /> Send back</button></>
            : <><input className="input" style={{ minWidth: 260 }} autoFocus value={note} onChange={(x) => setNote(x.target.value)} placeholder="What should they correct?" /><button className="btn btn--sm btn--primary" disabled={note.trim().length < 5} onClick={() => act("RETURN")}>Send back</button><button className="btn btn--sm" onClick={() => setNote(null)}>Cancel</button></>)}
          {(can("hr.approve") || can("admin.update")) && e.user && !self && <button className="btn btn--sm" onClick={reset}><KeyRound size={13} /> New temporary password</button>}
        </div>
      </div>
      {slip && <JoiningSlip slip={slip} onClose={() => setSlip(null)} />}
    </div>
  );
}

export default HrJoining;
