import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ShieldCheck, ShieldOff, Layers, Users, KeyRound, AlertTriangle, RefreshCw, Plus } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel } from "../../components/primitives.jsx";

/**
 * Setup › Divisions & isolation — shopfloor-derived operational divisions,
 * multi-shopfloor assignments with automatic division synchronisation,
 * configurable division mapping rules, management-approved exceptions,
 * isolation pre-flight and denied-attempt log.
 */
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const ask = (what) => {
  const r = window.prompt(`${what}\n\nReason (kept in the audit log):`);
  return r && r.trim().length >= 5 ? r.trim() : null;
};

const ALL_GROUPS = ["A", "B", "C", "D", "E", "F", "G"];

function derivePreview(shopfloors, catalog, divs) {
  const out = new Set();
  const active = (divs || []).filter((d) => d.active !== false && d.code);
  for (const key of shopfloors || []) {
    out.add(key);
    const meta = (catalog || []).find((f) => f.key === key || f.code === key);
    const text = `${key} ${meta?.label || meta?.name || ""}`;
    for (const d of active) {
      const groupHit = (meta?.groups || []).some((g) => (d.groups || []).includes(g));
      let patternHit = false;
      if (d.categoryPattern) {
        try { patternHit = new window.RegExp(d.categoryPattern, "i").test(text); } catch { patternHit = false; }
      }
      if (groupHit || patternHit || d.code === key) out.add(d.code);
    }
  }
  return [...out];
}

export default function DivisionAccess() {
  const { user: me } = useAuth();
  const toast = useToast();
  const [state, setState] = useState(null);
  const [divs, setDivs] = useState([]);
  const [people, setPeople] = useState([]);
  const [grants, setGrants] = useState([]);
  const [denied, setDenied] = useState([]);
  const [draft, setDraft] = useState({});
  const [search, setSearch] = useState("");
  const [g, setG] = useState({ user: "", division: "", days: 7 });
  const [newDiv, setNewDiv] = useState({ code: "", name: "", categoryPattern: "" });
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const [a, b, c, d, e] = await Promise.all(
        ["/access/policy", "/access/divisions", "/access/people", "/access/exceptions", "/access/denials"].map((u) => api.get(u).then(unwrap)),
      );
      setState(a);
      setDivs(b || []);
      setPeople(c || []);
      setGrants(d || []);
      setDenied(e || []);
      setDraft({});
    } catch (x) {
      toast.error(err(x));
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
    } catch (x) {
      toast.error(err(x));
    } finally {
      setBusy(false);
    }
  };

  const catalog = useMemo(
    () => (state?.shopfloorCatalog?.length ? state.shopfloorCatalog : (state?.operationalDivisions || []).map((x) => ({
      code: x.code, key: x.code, name: x.name, label: x.name, groups: x.group ? [x.group] : [],
    }))),
    [state],
  );

  const floorLabel = (k) => catalog.find((f) => f.key === k || f.code === k)?.name || k;
  const policy = state?.policy;
  const myId = String(me?._id || me?.id || "");
  const row = (p) => draft[p._id] || {
    shopfloors: p.shopfloors || [],
    primaryDivision: p.primaryDivision || "",
    allDivisions: p.allDivisions && !p.locked,
  };

  const filteredPeople = useMemo(() => {
    const q = search.trim().toLowerCase();
    return people
      .filter((p) => p.active)
      .filter((p) => !q || `${p.name} ${p.email} ${(p.roles || []).join(" ")} ${(p.shopfloors || []).join(" ")}`.toLowerCase().includes(q));
  }, [people, search]);

  const exceptionChoices = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const f of catalog) {
      if (!seen.has(f.key)) { seen.add(f.key); out.push({ code: f.key, name: f.name }); }
    }
    for (const d of divs) {
      if (d.active !== false && !seen.has(d.code)) { seen.add(d.code); out.push({ code: d.code, name: d.name }); }
    }
    return out;
  }, [catalog, divs]);

  return (
    <>
      <PageHeader
        eyebrow="Setup"
        title="Operational divisions & shopfloor isolation"
        subtitle="Operational divisions are dynamically derived from each employee's assigned shopfloor(s) with automatic synchronisation."
      />

      <Panel
        title={<>{policy?.divisionEnforced ? <ShieldCheck size={15} /> : <ShieldOff size={15} />} Isolation is {policy?.divisionEnforced ? "ON" : "OFF"}</>}
        actions={
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy}
            onClick={() => {
              const r = ask("Synchronise stored operational divisions from every employee's assigned shopfloors?");
              if (r) {
                act(async () => {
                  const res = unwrap(await api.post("/access/sync-shopfloors", { reason: r }));
                  if (res?.synced === 0) toast.info("All assigned shopfloors are already synchronised");
                }, "Operational divisions synchronised from shopfloors");
              }
            }}
          >
            <RefreshCw size={13} /> Sync from shopfloors{state?.syncPendingCount ? ` (${state.syncPendingCount})` : ""}
          </button>
        }
      >
        {!state ? <p className="muted">Loading…</p> : (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              Operational divisions are no longer restricted to hardcoded Medical or Transformer checkboxes — each employee&apos;s division access automatically
              follows their assigned shopfloor(s), while Admin and Management retain full oversight, and Design handover and Production permissions stay enforced.
              {policy.activatedAt ? ` Switched on ${when(policy.activatedAt)}.` : ""}
            </p>
            <ul className="muted" style={{ fontSize: 13 }}>
              <li>Active people without a shopfloor or division: <strong>{state.unassigned.length}</strong>{state.unassigned.length ? ` — ${state.unassigned.slice(0, 8).map((u) => u.name).join(", ")}${state.unassigned.length > 8 ? " …" : ""}` : ""}</li>
              <li>Employees pending shopfloor-to-division sync: <strong>{state.syncPendingCount || 0}</strong></li>
              <li>Documents without a division: <strong>{state.documents.reduce((a, d) => a + d.withoutDivision, 0)}</strong>{state.documents.length ? ` (${state.documents.map((d) => `${d.model} ${d.withoutDivision}`).join(", ")})` : ""}</li>
              <li>Roles without a visibility rule: <strong>{state.rolesWithoutRules.length}</strong>{state.rolesWithoutRules.length ? ` — ${state.rolesWithoutRules.join(", ")}` : ""}</li>
            </ul>
            {policy.divisionEnforced
              ? <button className="btn" disabled={busy} onClick={() => { const r = ask("Switch isolation OFF for everyone?"); if (r) act(() => api.post("/access/policy", { activate: false, reason: r }), "Isolation is off"); }}><ShieldOff size={14} /> Switch off</button>
              : <button className="btn btn--primary" disabled={busy || !state.ready} title={state.ready ? "" : "Assign shopfloors or divisions to every active employee first"} onClick={() => { const r = ask("Switch isolation ON?"); if (r) act(() => api.post("/access/policy", { activate: true, reason: r }), "Isolation is on"); }}><ShieldCheck size={14} /> Switch on</button>}
          </>
        )}
      </Panel>

      <Panel title={<><Layers size={15} /> Active shopfloors & derived operational divisions</>}>
        <p className="muted" style={{ marginTop: 0 }}>
          Every shopfloor acts as a live operational division. Employees may hold one or multiple authorised shopfloors; changing a shopfloor assignment immediately updates their operational division access.
        </p>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {catalog.map((f) => (
            <div key={f.key} className="rounded-xl border border-line p-3 surface">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2"><Layers size={15} className="text-secondary" /><strong>{f.name}</strong></div>
                <span className="mono-xs text-muted">{f.key}</span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                {f.groups?.length ? <span className="pill pill--neutral">Group {f.groups.join(", ")}</span> : null}
                {f.isPlantSpecific ? <span className="pill pill--info">Plant-scoped floor</span> : null}
                {f.isLegacy ? <span className="pill pill--warn">Legacy</span> : null}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-3"><Link className="btn btn--sm" to="/admin/access">Open full employee access workbench</Link></div>
      </Panel>

      <Panel
        title={<><Users size={15} /> People — shopfloors & auto-derived divisions</>}
        actions={
          <input
            className="input"
            style={{ width: 240, height: 32 }}
            placeholder="Filter people, roles, shopfloors…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        }
      >
        <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
          Click one or more shopfloor pills to assign multiple shopfloors directly. Operational divisions derive and synchronise automatically on save. Shared non-floor teams (Accounts, Purchase, Store, HR) can use <strong>All divisions</strong>.
        </p>
        <div className="table-wrap">
          <table className="grid-table">
            <thead>
              <tr>
                <th>Person</th>
                <th>Roles</th>
                <th>Assigned shopfloors (multi-select)</th>
                <th>Derived operational divisions</th>
                <th>All divisions</th>
                <th>Exceptions</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {filteredPeople.map((p) => {
                const r = row(p);
                const self = String(p._id) === myId;
                const set = (patch) => setDraft({ ...draft, [p._id]: { ...r, ...patch } });
                const previewDivs = p.locked || r.allDivisions
                  ? ["ALL"]
                  : derivePreview(r.shopfloors, catalog, divs);
                const toggleFloor = (key) => {
                  const next = r.shopfloors.includes(key)
                    ? r.shopfloors.filter((x) => x !== key)
                    : [...r.shopfloors, key];
                  set({ shopfloors: next, allDivisions: next.length ? false : r.allDivisions });
                };
                return (
                  <tr key={p._id}>
                    <td>
                      <strong>{p.name}</strong>
                      <div className="muted" style={{ fontSize: 12 }}>{p.email}</div>
                    </td>
                    <td className="mono-xs">{p.roles.join(", ") || "—"}</td>
                    <td>
                      {p.locked ? (
                        <span className="pill pill--info">Admin / Management oversight</span>
                      ) : (
                        <div className="flex flex-wrap gap-1" style={{ maxWidth: 380 }}>
                          {catalog.map((f) => {
                            const active = r.shopfloors.includes(f.key);
                            const blockedSs = f.isPlantSpecific && p.multiPlant && !active;
                            return (
                              <button
                                key={f.key}
                                type="button"
                                disabled={self || busy || blockedSs}
                                title={blockedSs ? "SS / Clean Room requires a single-plant employee profile" : f.name}
                                className={`pill ${active ? "pill--info" : "pill--neutral"}`}
                                style={{ cursor: self || blockedSs ? "not-allowed" : "pointer", opacity: active ? 1 : 0.65 }}
                                onClick={() => toggleFloor(f.key)}
                              >
                                {f.name}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        {p.locked || r.allDivisions ? (
                          <span className="pill pill--success">All divisions</span>
                        ) : previewDivs.length ? (
                          previewDivs.map((code) => (
                            <span key={code} className="pill pill--neutral">{floorLabel(code)}</span>
                          ))
                        ) : (
                          <span className="muted">Unassigned</span>
                        )}
                      </div>
                      {p.needsSync && !draft[p._id] ? (
                        <div className="text-xs text-amber-600 mt-1">Pending sync</div>
                      ) : null}
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        disabled={p.locked || self || r.shopfloors.length > 0}
                        checked={p.locked || r.allDivisions}
                        onChange={(e) => set({ allDivisions: e.target.checked })}
                        title={r.shopfloors.length > 0 ? "Clear explicit shopfloors to grant all divisions to a shared team" : "Sees every division (shared team / management-level)"}
                      />
                    </td>
                    <td className="muted" style={{ fontSize: 12 }}>
                      {p.exceptions.map((x) => `${x.division} until ${when(x.expiresAt)}`).join(", ") || "—"}
                    </td>
                    <td>
                      {draft[p._id] && (
                        <button
                          className="btn btn--primary btn--sm"
                          disabled={busy}
                          onClick={() => {
                            const why = ask(`Save shopfloor & operational division changes for ${p.name}?`);
                            if (!why) return;
                            if (r.allDivisions && !r.shopfloors.length) {
                              act(
                                () => api.patch(`/access/people/${p._id}`, { divisions: [], allDivisions: true, reason: why }),
                                `${p.name} granted all divisions`,
                              );
                            } else {
                              act(
                                () => api.patch(`/access/people/${p._id}/shopfloors`, { shopfloors: r.shopfloors, allDivisions: r.allDivisions, reason: why }),
                                `${p.name}'s shopfloors & operational divisions synchronised`,
                              );
                            }
                          }}
                        >
                          Save &amp; Sync
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title={<><ShieldCheck size={15} /> Legacy product-group division mappings (configurable)</>}>
        <p className="muted" style={{ marginTop: 0 }}>
          Optional Product Master group mappings (A–G) used to preserve historical records. No longer restricted to hardcoded Medical or Transformer boundaries.
        </p>
        <table className="grid-table">
          <thead><tr><th>Code</th><th>Name</th><th>Groups (A–G)</th><th>Categories matching</th><th /></tr></thead>
          <tbody>
            {divs.map((d) => (
              <tr key={d.code}>
                <td className="mono-xs">{d.code}</td>
                <td>{d.name}</td>
                <td>
                  {ALL_GROUPS.map((l) => (
                    <label key={l} style={{ marginRight: 8, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={(d.groups || []).includes(l)}
                        onChange={(e) => setDivs(divs.map((x) => (x.code === d.code ? { ...x, groups: e.target.checked ? [...(x.groups || []), l] : (x.groups || []).filter((y) => y !== l), dirty: true } : x)))}
                      /> {l}
                    </label>
                  ))}
                </td>
                <td>
                  <input
                    className="input"
                    value={d.categoryPattern || ""}
                    onChange={(e) => setDivs(divs.map((x) => (x.code === d.code ? { ...x, categoryPattern: e.target.value, dirty: true } : x)))}
                    placeholder="e.g. medical|clean room"
                  />
                </td>
                <td>
                  {d.dirty && (
                    <button
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() => {
                        const r = ask(`Save division mapping ${d.code}?`);
                        if (r) act(() => api.put("/access/divisions", { ...d, reason: r }), `${d.code} saved`);
                      }}
                    >
                      Save
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
          <input className="input" style={{ width: 150 }} placeholder="Code (e.g. CLEAN_ROOM)" value={newDiv.code} onChange={(e) => setNewDiv({ ...newDiv, code: e.target.value.toUpperCase() })} />
          <input className="input" style={{ width: 180 }} placeholder="Display name" value={newDiv.name} onChange={(e) => setNewDiv({ ...newDiv, name: e.target.value })} />
          <input className="input" style={{ width: 200 }} placeholder="Category regex (optional)" value={newDiv.categoryPattern} onChange={(e) => setNewDiv({ ...newDiv, categoryPattern: e.target.value })} />
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy || !newDiv.code.trim()}
            onClick={() => {
              const r = ask(`Create division mapping ${newDiv.code}?`);
              if (r) {
                act(async () => {
                  await api.put("/access/divisions", { code: newDiv.code, name: newDiv.name || newDiv.code, groups: [], categoryPattern: newDiv.categoryPattern, reason: r });
                  setNewDiv({ code: "", name: "", categoryPattern: "" });
                }, `Division ${newDiv.code} added`);
              }
            }}
          >
            <Plus size={13} /> Add division mapping
          </button>
        </div>
      </Panel>

      <Panel title={<><KeyRound size={15} /> Exceptions (management-approved, time-limited)</>}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select className="input" value={g.user} onChange={(e) => setG({ ...g, user: e.target.value })}>
            <option value="">Person…</option>
            {people.filter((p) => p.active && !p.locked && String(p._id) !== myId).map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}
          </select>
          <select className="input" value={g.division} onChange={(e) => setG({ ...g, division: e.target.value })}>
            <option value="">Division / Shopfloor…</option>
            {exceptionChoices.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
          </select>
          <label style={{ fontSize: 13 }}>for <input className="input" type="number" min="1" max="90" style={{ width: 70 }} value={g.days} onChange={(e) => setG({ ...g, days: e.target.value })} /> days</label>
          <button className="btn" disabled={busy || !g.user || !g.division} onClick={() => { const r = ask("Grant this exception?"); if (r) act(() => api.post("/access/exceptions", { ...g, reason: r }), "Exception granted"); }}>Grant</button>
        </div>
        <table className="grid-table" style={{ marginTop: 10 }}>
          <thead><tr><th>Person</th><th>Division</th><th>Why</th><th>By</th><th>Until</th><th /></tr></thead>
          <tbody>
            {grants.map((x) => {
              const live = !x.revokedAt && new Date(x.expiresAt) > new Date();
              return (
                <tr key={x._id}>
                  <td>{x.userName}</td>
                  <td>{floorLabel(x.division)}</td>
                  <td className="muted" style={{ fontSize: 12 }}>{x.reason}</td>
                  <td>{x.grantedByName || "—"}</td>
                  <td>{x.revokedAt ? `revoked ${when(x.revokedAt)}` : live ? when(x.expiresAt) : `expired ${when(x.expiresAt)}`}</td>
                  <td>{live && <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => { const r = ask("Revoke this exception now?"); if (r) act(() => api.post(`/access/exceptions/${x._id}/revoke`, { reason: r }), "Revoked"); }}>Revoke</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>

      <Panel title={<><AlertTriangle size={15} /> Attempts to open records outside one&apos;s access (7 days)</>}>
        {!denied.length ? <p className="muted">None.</p> : (
          <table className="grid-table">
            <thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
            <tbody>{denied.map((x) => <tr key={x._id}><td>{when(x.createdAt)}</td><td>{x.actorName || "—"}</td><td className="mono-xs">{x.entityType} {String(x.entityId)}</td></tr>)}</tbody>
          </table>
        )}
      </Panel>
    </>
  );
}
