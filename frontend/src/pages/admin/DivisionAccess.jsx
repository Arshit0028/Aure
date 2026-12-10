import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ShieldCheck, ShieldOff, Layers, Users, KeyRound, AlertTriangle } from "lucide-react";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";

/**
 * Setup › Access control — divisions (Transformer / Medical …), who belongs to
 * which, management-approved exceptions, the isolation switch with its
 * pre-flight, and attempts to open records outside one's access.
 * Every change needs a reason; the server allows changes by management or
 * administrators only, never to oneself, and logs each one.
 */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const ask = (what) => { const r = window.prompt(`${what}\n\nReason (kept in the audit log):`); return r && r.trim().length >= 5 ? r.trim() : null; };

export default function DivisionAccess() {
  const { user: me } = useAuth();
  const toast = useToast();
  const [state, setState] = useState(null);
  const [divs, setDivs] = useState([]);
  const [people, setPeople] = useState([]);
  const [grants, setGrants] = useState([]);
  const [denied, setDenied] = useState([]);
  const [draft, setDraft] = useState({});
  const [g, setG] = useState({ user: "", division: "", days: 7 });
  const [busy, setBusy] = useState(false);
  const [bulk, setBulk] = useState({ divisions: [], all: false, primary: "" });
  const load = async () => {
    try {
      const [a, b, c, d, e] = await Promise.all(["/access/policy", "/access/divisions", "/access/people", "/access/exceptions", "/access/denials"].map((u) => api.get(u).then(unwrap)));
      setState(a); setDivs(b || []); setPeople(c || []); setGrants(d || []); setDenied(e || []); setDraft({});
    } catch (x) { toast.error(err(x)); }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn, ok) => { setBusy(true); try { await fn(); toast.success(ok); await load(); } catch (x) { toast.error(err(x)); } finally { setBusy(false); } };

  const policy = state?.policy;
  const myId = String(me?._id || me?.id || "");
  const row = (p) => draft[p._id] || { divisions: p.divisions, primaryDivision: p.primaryDivision, allDivisions: p.allDivisions && !p.locked };

  return (
    <>
      <PageHeader eyebrow="Setup" title="Divisions & isolation" subtitle="Operational divisions, business security boundaries and employee access." />

      <Panel title={<>{policy?.divisionEnforced ? <ShieldCheck size={15} /> : <ShieldOff size={15} />} Isolation is {policy?.divisionEnforced ? "ON" : "OFF"}</>}>
        {!state ? <p className="muted">Loading…</p> : (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              When on: people see only their division's records (and, in Sales / Purchase / Costing, only what their role's level allows — Setup › Record visibility,
              where roles without a rule then see only their own). Administrators and management see everything. {policy.activatedAt ? `Switched on ${when(policy.activatedAt)}.` : ""}
            </p>
            <ul className="muted" style={{ fontSize: 13 }}>
              <li>Active people without a division: <strong>{state.unassigned.length}</strong>{state.unassigned.length ? ` — ${state.unassigned.slice(0, 8).map((u) => u.name).join(", ")}${state.unassigned.length > 8 ? " …" : ""}` : ""}</li>
              <li>Documents without a division: <strong>{state.documents.reduce((a, d) => a + d.withoutDivision, 0)}</strong>{state.documents.length ? ` (${state.documents.map((d) => `${d.model} ${d.withoutDivision}`).join(", ")})` : ""}</li>
              <li>Roles without a visibility rule: <strong>{state.rolesWithoutRules.length}</strong>{state.rolesWithoutRules.length ? ` — ${state.rolesWithoutRules.join(", ")}` : ""}</li>
            </ul>
            {policy.divisionEnforced
              ? <button className="btn" disabled={busy} onClick={() => { const r = ask("Switch isolation OFF for everyone?"); if (r) act(() => api.post("/access/policy", { activate: false, reason: r }), "Isolation is off"); }}><ShieldOff size={14} /> Switch off</button>
              : <button className="btn btn--primary" disabled={busy || !state.ready} title={state.ready ? "" : "Assign every active person a division and give every document one first (src/seed/setupAccess.js)"} onClick={() => { const r = ask("Switch isolation ON?"); if (r) act(() => api.post("/access/policy", { activate: true, reason: r }), "Isolation is on"); }}><ShieldCheck size={14} /> Switch on</button>}
          </>
        )}
      </Panel>

      {state && state.unassigned.length > 0 && divs.length > 0 && (() => {
        const people_ = state.unassigned.filter((u) => String(u._id) !== myId);
        const chosen = bulk.all ? divs.map((d) => d.code) : bulk.divisions;
        const primary = bulk.primary && chosen.includes(bulk.primary) ? bulk.primary : chosen[0] || "";
        const toggle = (code) => setBulk((b) => ({ ...b, divisions: b.divisions.includes(code) ? b.divisions.filter((x) => x !== code) : [...b.divisions, code] }));
        return (
          <section className="access-bulk" aria-label="People without a division">
            <div className="access-bulk__head">
              <strong>{state.unassigned.length} active {state.unassigned.length === 1 ? "person has" : "people have"} no division</strong>
              <span className="muted">
                {policy?.divisionEnforced
                  ? "With isolation on they see no division's records, and anything they raise with no order behind it — a store requisition for general material — is refused (\"This record has no division\")."
                  : "Isolation cannot be switched on until they have one."}
                {" "}{state.unassigned.slice(0, 6).map((u) => u.name).join(", ")}{state.unassigned.length > 6 ? " …" : ""}
              </span>
            </div>
            <div className="access-bulk__row">
              <span className="muted">Give them</span>
              {divs.filter((d) => d.active !== false).map((d) => (
                <button key={d.code} type="button" className={`pill ${chosen.includes(d.code) ? "pill--info" : "pill--neutral"} access-role`} aria-pressed={chosen.includes(d.code)} disabled={bulk.all} onClick={() => toggle(d.code)}>{d.name}</button>
              ))}
              <button type="button" className={`pill ${bulk.all ? "pill--info" : "pill--neutral"} access-role`} aria-pressed={bulk.all} onClick={() => setBulk((b) => ({ ...b, all: !b.all }))}>All divisions</button>
              {chosen.length > 1 && (
                <label className="row" style={{ gap: 6 }}>
                  <span className="muted">primary</span>
                  <select className="input" style={{ height: 30 }} value={primary} onChange={(e) => setBulk((b) => ({ ...b, primary: e.target.value }))}>
                    {chosen.map((c) => <option key={c} value={c}>{divs.find((d) => d.code === c)?.name || c}</option>)}
                  </select>
                </label>
              )}
              <button type="button" className="btn btn--primary btn--sm" disabled={busy || !people_.length || !chosen.length}
                onClick={() => { const r = ask(`Give ${people_.length} ${people_.length === 1 ? "person" : "people"} ${bulk.all ? "all divisions" : chosen.join(" + ")}?`); if (r) act(async () => { const out = unwrap(await api.post("/access/people/bulk", { users: people_.map((u) => u._id), divisions: bulk.all ? [] : chosen, allDivisions: bulk.all, primaryDivision: primary || undefined, reason: r })); if (out.skipped?.length) toast.warn(`${out.skipped.length} skipped`, out.skipped.map((x) => x.reason).join("; ")); }, `Divisions given to ${people_.length} ${people_.length === 1 ? "person" : "people"}`); }}>
                Assign to {people_.length} {people_.length === 1 ? "person" : "people"}
              </button>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>The primary division is what a general requisition takes when its raiser does not choose; people with several choose on the requisition.</p>
          </section>
        );
      })()}

      <Panel title={<><Layers size={15} /> Operational divisions</>}>
        <p className="muted" style={{marginTop:0}}>Seven product lines, mapped to existing security boundaries. Floor access remains individually assigned. Powder Coating uses the selected business division; it does not grant cross-division access.</p>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {(state?.operationalDivisions||[]).map(x=><div key={x.code} className="rounded-xl border border-line p-3 surface">
            <div className="flex items-center gap-2"><Layers size={16} className="text-secondary"/><strong>{x.name}</strong></div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs"><span className="pill pill--neutral">Group {x.group}</span><span className="muted">{x.parent ? "Boundary: "+x.parent : "Shared service · selected boundary"}</span></div>
          </div>)}
        </div>
        <div className="mt-3"><Link className="btn btn--sm" to="/admin/access">Manage individual operational division access</Link></div>
      </Panel>
      <Panel title={<><ShieldCheck size={15} /> Business security boundaries</>}>
        <p className="muted" style={{ marginTop: 0 }}>A division is a set of Product Master groups and/or product categories. A product belongs to one division; every order, work order, BOM, requisition, PO, GRN, issue, QC, dispatch and invoice takes its division from the order it serves.</p>
        <table className="grid-table"><thead><tr><th>Code</th><th>Name</th><th>Groups</th><th>Categories matching</th><th /></tr></thead>
          <tbody>{divs.map((d) => (
            <tr key={d.code}>
              <td className="mono-xs">{d.code}</td><td>{d.name}</td>
              <td>{["A", "B", "C", "D", "E"].map((l) => <label key={l} style={{ marginRight: 8, fontSize: 13 }}><input type="checkbox" checked={(d.groups || []).includes(l)} onChange={(e) => setDivs(divs.map((x) => (x.code === d.code ? { ...x, groups: e.target.checked ? [...(x.groups || []), l] : (x.groups || []).filter((y) => y !== l), dirty: true } : x)))} /> {l}</label>)}</td>
              <td><input className="input" value={d.categoryPattern || ""} onChange={(e) => setDivs(divs.map((x) => (x.code === d.code ? { ...x, categoryPattern: e.target.value, dirty: true } : x)))} placeholder="e.g. medical" /></td>
              <td>{d.dirty && <button className="btn btn--sm" disabled={busy} onClick={() => { const r = ask(`Save division ${d.code}?`); if (r) act(() => api.put("/access/divisions", { ...d, reason: r }), `${d.code} saved`); }}>Save</button>}</td>
            </tr>))}</tbody>
        </table>
        {!divs.length && <p className="muted">No divisions yet — run <code>node src/seed/setupAccess.js --apply</code> to create Transformer and Medical.</p>}
      </Panel>

      <Panel title={<><Users size={15} /> People</>}>
        <div className="table-wrap"><table className="grid-table">
          <thead><tr><th>Person</th><th>Roles</th><th>Operational divisions / floors</th>{divs.map((d) => <th key={d.code}>{d.name}</th>)}<th>Primary boundary</th><th>All boundaries</th><th>Exceptions</th><th /></tr></thead>
          <tbody>{people.filter((p) => p.active).map((p) => {
            const r = row(p); const self = String(p._id) === myId;
            const set = (patch) => setDraft({ ...draft, [p._id]: { ...r, ...patch } });
            return (
              <tr key={p._id}>
                <td><strong>{p.name}</strong><div className="muted" style={{ fontSize: 12 }}>{p.email}</div></td>
                <td className="mono-xs">{p.roles.join(", ")}</td>
                <td><div className="flex flex-wrap gap-1">{p.locked ? <span className="pill pill--neutral">Management access</span> : p.shopfloors?.length ? p.shopfloors.map(k=><span key={k} className="pill pill--neutral">{state?.operationalDivisions?.find(x=>x.code===k)?.name||k}</span>) : <span className="muted">No explicit floor</span>}</div></td>
                {divs.map((d) => <td key={d.code}><input type="checkbox" disabled={p.locked || self || r.allDivisions} checked={p.locked || r.allDivisions || r.divisions.includes(d.code)} onChange={(e) => set({ divisions: e.target.checked ? [...r.divisions, d.code] : r.divisions.filter((x) => x !== d.code) })} /></td>)}
                <td><select className="input" disabled={p.locked || self} value={r.primaryDivision || ""} onChange={(e) => set({ primaryDivision: e.target.value })}><option value="">—</option>{(r.allDivisions ? divs.map((d) => d.code) : r.divisions).map((c) => <option key={c} value={c}>{c}</option>)}</select></td>
                <td><input type="checkbox" disabled={p.locked || self} checked={p.locked || r.allDivisions} onChange={(e) => set({ allDivisions: e.target.checked })} title="Sees every division (management-level)" /></td>
                <td className="muted" style={{ fontSize: 12 }}>{p.exceptions.map((x) => `${x.division} until ${when(x.expiresAt)}`).join(", ") || "—"}</td>
                <td>{draft[p._id] && <button className="btn btn--sm" disabled={busy} onClick={() => { const why = ask(`Change ${p.name}'s divisions?`); if (why) act(() => api.patch(`/access/people/${p._id}`, { ...r, reason: why }), `${p.name} updated`); }}>Save</button>}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      </Panel>

      <Panel title={<><KeyRound size={15} /> Exceptions (management-approved, time-limited)</>}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select className="input" value={g.user} onChange={(e) => setG({ ...g, user: e.target.value })}><option value="">Person…</option>{people.filter((p) => p.active && !p.locked && String(p._id) !== myId).map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}</select>
          <select className="input" value={g.division} onChange={(e) => setG({ ...g, division: e.target.value })}><option value="">Division…</option>{divs.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}</select>
          <label style={{ fontSize: 13 }}>for <input className="input" type="number" min="1" max="90" style={{ width: 70 }} value={g.days} onChange={(e) => setG({ ...g, days: e.target.value })} /> days</label>
          <button className="btn" disabled={busy || !g.user || !g.division} onClick={() => { const r = ask("Grant this exception?"); if (r) act(() => api.post("/access/exceptions", { ...g, reason: r }), "Exception granted"); }}>Grant</button>
        </div>
        <table className="grid-table" style={{ marginTop: 10 }}><thead><tr><th>Person</th><th>Division</th><th>Why</th><th>By</th><th>Until</th><th /></tr></thead>
          <tbody>{grants.map((x) => {
            const live = !x.revokedAt && new Date(x.expiresAt) > new Date();
            return (<tr key={x._id}><td>{x.userName}</td><td>{x.division}</td><td className="muted" style={{ fontSize: 12 }}>{x.reason}</td><td>{x.grantedByName || "—"}</td>
              <td>{x.revokedAt ? `revoked ${when(x.revokedAt)}` : live ? when(x.expiresAt) : `expired ${when(x.expiresAt)}`}</td>
              <td>{live && <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => { const r = ask("Revoke this exception now?"); if (r) act(() => api.post(`/access/exceptions/${x._id}/revoke`, { reason: r }), "Revoked"); }}>Revoke</button>}</td></tr>);
          })}</tbody>
        </table>
      </Panel>

      <Panel title={<><AlertTriangle size={15} /> Attempts to open records outside one's access (7 days)</>}>
        {!denied.length ? <p className="muted">None.</p> : (
          <table className="grid-table"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
            <tbody>{denied.map((x) => <tr key={x._id}><td>{when(x.createdAt)}</td><td>{x.actorName || "—"}</td><td className="mono-xs">{x.entityType} {String(x.entityId)}</td></tr>)}</tbody>
          </table>
        )}
      </Panel>
    </>
  );
}
