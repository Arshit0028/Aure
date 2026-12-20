import { useMemo, useState } from "react";
import { Lock, Search, ShieldCheck, X } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/**
 * Users & access — the ERP logins, managed from HR. Roles and plants decide what
 * each person may do; every change needs a reason and is audit-logged.
 * Locked roles (admin, management, plant head, HR manager) are granted only by
 * an administrator. Nobody edits their own access. Employee records are not
 * created here.
 */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "never");

export function HrAccess() {
  const { can, user: me } = useAuth();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(() => can("hr.read") && new URLSearchParams(window.location.search).has("exits") ? "EXIT_REVIEW" : "ACTIVE");
  const { data, reload, loading, error } = useResource("/hr/access/users", { q: q || undefined, status });
  const { data: roles } = useResource("/hr/access/roles");
  /* The plant list comes from HR reference data (hr.read). Someone who only reads access
     (admin.read) gets the screen without it instead of a refused request. */
  const { data: ref } = useResource(can("hr.read") ? "/hr/reference" : null);
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);
  const mayEdit = can("hr.approve") || can("admin.update");
  const rows = Array.isArray(data) ? data : [];
  const roleList = Array.isArray(roles) ? roles : [];

  const open = (u) => setEdit({ user: u, roles: new Set(u.roles.map((r) => String(r._id))), allPlants: u.allPlants, plants: new Set(u.plants.map((p) => String(p._id))), active: u.active, reportsTo: u.reportsTo?._id ? String(u.reportsTo._id) : "", reason: "" });
  const plantChanges = useMemo(() => {
    if (!edit) return [];
    const before = new Set(edit.user.plants.map(p => String(p._id)));
    const names = new Map([...(edit.user.plants || []), ...(ref?.plants || [])].map(p => [String(p._id), p.code]));
    if (edit.allPlants !== edit.user.allPlants) {
      return [edit.allPlants ? "Access expands to all plants" : "Limit access to " + [...edit.plants].map(id => names.get(id)).join(", ")];
    }
    if (edit.allPlants) return [];
    return [...[...before].filter(id => !edit.plants.has(id)).map(id => "Remove " + names.get(id)),
      ...[...edit.plants].filter(id => !before.has(id)).map(id => "Add " + names.get(id))];
  }, [edit, ref]);
  const changed = useMemo(() => {
    if (!edit) return [];
    const before = new Set(edit.user.roles.map((r) => String(r._id)));
    const added = roleList.filter((r) => edit.roles.has(String(r._id)) && !before.has(String(r._id))).map((r) => `+${r.code}`);
    const removed = roleList.filter((r) => !edit.roles.has(String(r._id)) && before.has(String(r._id))).map((r) => `−${r.code}`);
    return [...plantChanges, ...added, ...removed, ...(edit.active !== edit.user.active ? [edit.active ? "re-activate" : "deactivate"] : []), ...((edit.user.reportsTo?._id ? String(edit.user.reportsTo._id) : "") !== edit.reportsTo ? ["reports to changed"] : [])];
  }, [edit, roleList, plantChanges]);
  const save = async () => {
    setBusy(true);
    try {
      await api.patch(`/hr/access/users/${edit.user._id}`, { roles: [...edit.roles], ...(plantChanges.length ? { allPlants: edit.allPlants, plants: [...edit.plants] } : {}), active: edit.active, reason: edit.reason });
      /* "Reports to" decides whose records a team-level manager sees. */
      if ((edit.user.reportsTo?._id ? String(edit.user.reportsTo._id) : "") !== edit.reportsTo) {
        await api.post(`/visibility/reports-to/${edit.user._id}`, { reportsTo: edit.reportsTo || null, reason: edit.reason });
      }
      toast.success(`${edit.user.name}'s access updated — it applies on their next action`);
      setEdit(null); reload();
    } catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };

  return (
    <div className="hr-page">
      <header className="hr-head"><div><h1>Users &amp; access</h1><p className="hr-muted">{ref?.allPlants === false ? "The logins of your plant(s), and people not yet given a plant. " : "Everyone who signs in to the ERP, with their roles and plants. "}Changes need a reason and are recorded in the audit log.</p></div></header>
      <div className="hr-card">
        <div className="hr-toolbar">
          <label className="hr-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or e-mail" /></label>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>{can("hr.read") && <option value="EXIT_REVIEW">Exited with active login</option>}<option value="ACTIVE">Active</option><option value="INACTIVE">Inactive</option><option value="ALL">All</option></select>
          <span className="hr-muted">{rows.length} login(s)</span>
        </div>
        {status === "EXIT_REVIEW" && <div role="status">
          <strong>Offboarding review</strong>
          <p>Confirm the exit date, return of assets, pending approvals and replacement owner. Check every assigned plant before deactivating a login. Changes require an authorized access editor.</p>
        </div>}
        {loading && <p role="status">Checking access…</p>}
        {error && <p role="alert">Unable to verify access. <button className="btn" onClick={reload}>Retry</button></p>}
        {rows.length === 2000 && <p role="status">Showing up to 2,000 accounts. Narrow the search to verify further records.</p>}
        <div className="hr-table-wrap"><table className="hr-table">
          <thead><tr><th>Name</th><th>Roles</th><th>Reports to</th><th>Plants</th><th>E-mail</th><th>Last sign-in</th><th>Status</th><th /></tr></thead>
          <tbody>{rows.map((u) => (
            <tr key={u._id}>
              <td><strong>{u.name}</strong><div className="hr-muted hr-small">{u.email}{u.employee ? ` · employee ${u.employee.code}` : ""}</div></td>
              <td>{u.roles.map((r) => <span key={r._id} className="hr-chip">{r.code}</span>)}</td>
              <td className="hr-small">{u.reportsTo?.name || "—"}</td>
              <td className="hr-small">{u.allPlants ? "All plants" : u.plants.map((p) => p.code).join(", ") || "—"}</td>
              <td>{u.emailVerified ? <span className="hr-pill hr-pill--approved">verified</span> : <span className="hr-pill hr-pill--pending">not verified</span>}</td>
              <td className="hr-small">{when(u.lastLoginAt)}</td>
              <td><span className={`hr-pill hr-pill--${u.active ? "active" : "exited"}`}>{u.active ? "active" : "inactive"}</span>
                {u.active && u.employee?.status === "EXITED" && <div className="hr-warn">Review exit · {when(u.employee.exitDate)}</div>}
                {u.employee?.status === "ON_NOTICE" && <div>On notice</div>}
                {u.employee?.status === "ACTIVE" && u.employee.onboarding && u.employee.onboarding !== "VERIFIED" && <div className="hr-muted">{u.employee.onboarding.replaceAll("_"," ").toLowerCase()}</div>}
              </td>
              <td>{mayEdit && String(u._id) !== String(me?._id || me?.id) && (u.editable === false
                ? <span className="hr-muted hr-small" title="Also works in a plant you do not manage — an administrator changes their access">other plant</span>
                : <button className="btn btn--sm" onClick={() => open(u)}>Edit access</button>)}</td>
            </tr>))}</tbody>
        </table></div>
      </div>

      {edit && (
        <div className="hr-modal" role="dialog" aria-modal="true" aria-label={`Access of ${edit.user.name}`}>
          <div className="hr-modal__box">
            <div className="hr-modal__head"><strong><ShieldCheck size={15} /> {edit.user.name} · {edit.user.email}</strong><button className="btn btn--ghost btn--sm" onClick={() => setEdit(null)} aria-label="Close"><X size={14} /></button></div>
            <h3>Roles</h3>
            <div className="hr-form">
              {roleList.map((r) => (
                <label key={r._id} className="hr-field" title={r.description}>
                  <span style={{ display: "flex", gap: 6, alignItems: "center", color: "#0f172a" }}>
                    <input type="checkbox" disabled={!r.assignable} checked={edit.roles.has(String(r._id))}
                      onChange={(e) => { const next = new Set(edit.roles); if (e.target.checked) next.add(String(r._id)); else next.delete(String(r._id)); setEdit({ ...edit, roles: next }); }} />
                    {r.code} {r.privileged && <Lock size={11} aria-label="Administrator only" />}
                  </span>
                  <small className="hr-muted">{r.name}{!r.assignable ? " — an administrator grants this" : ""}</small>
                </label>
              ))}
            </div>
            <h3>Plants</h3>
            <div className="hr-days">
              {(ref?.allPlants !== false || edit.allPlants) && <label><input type="checkbox" disabled={ref?.allPlants === false} checked={edit.allPlants} onChange={(e) => setEdit({ ...edit, allPlants: e.target.checked })} /> All plants (including new ones)</label>}
              {!edit.allPlants && (ref?.plants || []).map((p) => (
                <label key={p._id}><input type="checkbox" checked={edit.plants.has(String(p._id))} onChange={(e) => { const next = new Set(edit.plants); if (e.target.checked) next.add(String(p._id)); else next.delete(String(p._id)); setEdit({ ...edit, plants: next }); }} /> {p.code}</label>
              ))}
            </div>
            <h3>Reports to</h3>
            <select className="input" value={edit.reportsTo} onChange={(e) => setEdit({ ...edit, reportsTo: e.target.value })}>
              <option value="">Nobody</option>
              {rows.filter((x) => x.active && String(x._id) !== String(edit.user._id)).map((x) => <option key={x._id} value={x._id}>{x.name}</option>)}
            </select>
            <p className="hr-muted hr-small">A manager whose role sees "own + team" records sees this person's leads, quotations and orders.</p>
            <h3>Status</h3>
            <div className="hr-days"><label><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> Active — may sign in</label></div>
            {!edit.active && edit.user.active && <p className="hr-warn">Saving will end this login’s sessions across all plants.</p>}
            {plantChanges.length > 0 && <p className="hr-warn">Verify shop-floor assignments and hand over pending approvals before transfer.</p>}
            <h3>Reason</h3>
            <input className="input" style={{ width: "100%" }} value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} placeholder="e.g. Moved from stores to purchase — HR note 14/10" />
            {changed.length > 0 && <p className="hr-muted hr-small">{changed.join(" · ")}</p>}
            <div className="hr-modal__actions"><button className="btn" onClick={() => setEdit(null)}>Cancel</button>
              <button className="btn btn--primary" disabled={busy || edit.reason.trim().length < 5} onClick={save}>{busy ? "Saving…" : "Save access"}</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
export default HrAccess;
