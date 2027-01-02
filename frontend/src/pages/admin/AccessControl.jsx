import { isNationalCode, isWorkspaceCode } from "../../lib/plantCodes.js";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post, getWorkingPlant } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { PageHeader, Panel, EmptyState, Skeleton, Field, TextArea } from '../../components/primitives.jsx';
import PermissionMatrix from '../../components/PermissionMatrix.jsx';
import EmployeeRecordAccess from './EmployeeRecordAccess.jsx';
import { MODULES } from '../../config/modules.jsx';
import { filterNavigation } from '../../config/navigationPolicy.js';
import '../../styles/easy-workspace.css';
import { ShieldCheck, Search, Undo2, UserCog, TriangleAlert, Factory, Globe, ArrowRight, Eye } from 'lucide-react';

/**
 * Who can do what, and where that came from.
 *
 * The server grew a dedicated endpoint for access changes — `POST
 * /admin/users/:id/access` — because editing `extraPermissions` through generic
 * CRUD had three problems at once: an invalid key could be written and would
 * silently never match, an administrator could raise their own access with
 * nobody else involved, and the change landed in the audit trail as an ordinary
 * UPDATE indistinguishable from a phone-number edit.
 *
 * This is the screen for it. Two panes, not tabs: an administrator working out
 * why one person can do something a colleague cannot needs the roster to stay
 * put while they move between people.
 *
 * ── The thing this screen does that a permissions screen usually doesn't ──
 *
 * It shows the change before it happens. Editing access is the one admin action
 * where "save and see" is a bad offer — the feedback loop runs through a person
 * discovering tomorrow that they cannot do their job. So the pending diff sits
 * between the matrix and the save button, in plain words, and the button counts
 * what it is about to do.
 *
 * ── Plants ────────────────────────────────────────────────────────────────
 *
 * Below roles: which plants this person may see. The server enforces it on
 * every query (tenancy/plantScope.js) — a Plant 1 user cannot list, open,
 * edit or report on Plant 2 records, whatever screen or URL they use. Saved
 * separately from roles because it is a separate decision with its own audit
 * line, and it shares the same rule: nobody changes their own.
 */

const TIER_OF_ACTION = {
  read: 'read', export: 'read',
  create: 'write', update: 'write', import: 'write',
  post: 'commit',
  approve: 'govern', delete: 'govern', cancel: 'govern'
};

/** Expands `*` and `module.*` the way the server's `expand()` does. */
function expand(keys, all) {
  const out = new Set();
  for (const key of keys || []) {
    if (key === '*') { all.forEach((p) => out.add(p)); continue; }
    if (key.endsWith('.*')) {
      const mod = key.slice(0, -2);
      all.filter((p) => p.startsWith(`${mod}.`)).forEach((p) => out.add(p));
      continue;
    }
    out.add(key);
  }
  return out;
}

/* Product lines (shop floors) by Product Master group (backend services/shopfloors.js): the floors a
   production person works and the lines a design engineer works. */
const SHOPFLOORS = [
  { key: 'TRANSFORMER', label: 'Transformer' },
  { key: 'CSS', label: 'CSS (Compact Sub-Station)' },
  { key: 'HT_PANEL', label: 'HT Panel' },
  { key: 'LT_PANEL', label: 'LT Panel' },
  { key: 'BUS_DUCT', label: 'Bus Duct' },
  { key: 'MEDICAL', label: 'Medical Equipment' },
  { key: 'POWDER_COATING', label: 'Powder Coating' },
  { key: 'OTHER', label: 'Other' },
  { key: 'SS', label: 'SS' },
  { key: 'CLEAN_ROOM', label: 'Clean Room' },
];

export default function AccessControl() {
  const { user: me, can } = useAuth();
  const mayEdit = can('admin.update');

  const [catalogue, setCatalogue] = useState(null);
  const [roles, setRoles] = useState([]);
  const [people, setPeople] = useState(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [step, setStep] = useState('floors');

  const [draftRoles, setDraftRoles] = useState([]);
  const [draftExtra, setDraftExtra] = useState(new Set());
  const [draftDenied, setDraftDenied] = useState(new Set());
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState(null);

  /* Plant access */
  const [plants, setPlants] = useState([]);
  const [plantAccess, setPlantAccess] = useState({});
  const [draftAll, setDraftAll] = useState(false);
  const [draftPlants, setDraftPlants] = useState(new Set());
  const [draftDefault, setDraftDefault] = useState('');
  const [savingPlants, setSavingPlants] = useState(false);
  /* Who has no plant at all — with strict plant access they see no plant records (GET /plant-access/status). */
  const [plantStatus, setPlantStatus] = useState(null);
  const [bulkPlants, setBulkPlants] = useState(new Set());
  const [bulkAll, setBulkAll] = useState(false);
  const [bulkPeople, setBulkPeople] = useState(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  /* Floor-specific users must have an assignment; shared teams and management follow the server policy. */
  const [draftFloors, setDraftFloors] = useState(new Set());
  const [savingFloors, setSavingFloors] = useState(false);
  const [repairingHr, setRepairingHr] = useState(false);

  useEffect(() => {
    Promise.all([
      get('/admin/permissions'),
      get('/admin/roles', { limit: 100 }),
      get('/admin/users', { limit: 200, workingPlantOnly: true })
    ])
      .then(([cat, r, u]) => {
        setCatalogue(cat.data);
        setRoles(r.data || []);
        setPeople(u.data || []);
      })
      .catch((err) => setFlash({ tone: 'alert', text: err.message || 'Could not load the access catalogue' }));

    Promise.all([get('/plant-access/plants'), get('/plant-access/users')])
      .then(([p, a]) => { setPlants(p.data || []); setPlantAccess(a.data || {}); })
      .catch(() => { /* plant access is additive; the rest of the screen still works */ });
    loadPlantStatus();
  }, []);

  const selected = useMemo(
    () => (people || []).find((p) => String(p._id) === String(selectedId)) || null,
    [people, selectedId]
  );

  /** Reset the draft whenever the selected person changes. */
  useEffect(() => {
    if (!selected) return;
    setDraftRoles((selected.roles || []).map((r) => String(r._id || r)));
    setDraftExtra(new Set(selected.extraPermissions || []));
    setDraftDenied(new Set(selected.deniedPermissions || []));
    setReason('');
  }, [selected]);

  useEffect(() => { if (selected) setDraftFloors(new Set(selected.shopfloors || [])); }, [selected]);
  const floorsChanged = useMemo(() => {
    if (!selected) return false;
    const was = new Set(selected.shopfloors || []);
    return was.size !== draftFloors.size || [...draftFloors].some((f) => !was.has(f));
  }, [selected, draftFloors]);
  const saveFloors = async () => {
    setSavingFloors(true);
    setFlash(null);
    try {
      const { data } = await post(`/admin/users/${selected._id}/shopfloors`, { shopfloors: [...draftFloors], reason: reason.trim() || undefined });
      setPeople((list) => (list || []).map((p) => (String(p._id) === String(selected._id) ? { ...p, shopfloors: data.shopfloors } : p)));
      const floorNames = data.shopfloors.length ? data.shopfloors.map((k) => SHOPFLOORS.find((f) => f.key === k)?.label || k).join(', ') : 'no floors assigned';
      const syncedDivs = Array.isArray(data.divisions) && data.divisions.length ? ` · Operational divisions auto-synced: ${data.divisions.join(', ')}` : '';
      setFlash({ tone: 'ok', text: `Shopfloors for ${selected.name}: ${floorNames}${syncedDivs}.` });
    } catch (err) {
      setFlash({ tone: 'alert', text: err.message || 'Shop floors were not saved.' });
    } finally {
      setSavingFloors(false);
    }
  };

  const currentPlantAccess = selected ? plantAccess[String(selected._id)] || null : null;
  const nationalPlant = plants.find(p => isNationalCode(p.code));
  const nationalId = String(nationalPlant?._id || '');
  const national = Boolean(nationalId && String(getWorkingPlant() || "") === nationalId);
  const assignedNational = Boolean(nationalId && (currentPlantAccess?.allPlants || (currentPlantAccess?.plants || []).some(p => String(p._id || p) === nationalId)));
  const canRepairHr = mayEdit && national && assignedNational && !currentPlantAccess?.allPlants && (currentPlantAccess?.plants || []).length===1 && !selected?.department && (selected?.roles||[]).some(r=>['HR_MANAGER','HR_EXECUTIVE'].includes(r.code));
  const repairHr = async () => {
    if(!selected || !window.confirm("Assign Human Resources to this National employee? The shared HR department reference will be created only if it is missing. No other employee will change.")) return;
    setRepairingHr(true);
    try {
      const {data}=await post(`/admin/users/${selected._id}/repair-hr-department`,{confirm:true});
      setPeople(list=>list.map(p=>String(p._id)===String(selected._id)?{...p,department:data}:p));
      setFlash({tone:'ok',text:'Human Resources assigned to this employee.'});
    } catch(err){setFlash({tone:'alert',text:err.message || 'Could not assign department.'});}
    finally {setRepairingHr(false);}
  };
  const workingId=String(getWorkingPlant() || "");
  const supportedWorkspace=plants.some(p=>isWorkspaceCode(p.code) && String(p._id)===workingId);
  const canSetSsFloors=supportedWorkspace && !currentPlantAccess?.allPlants &&
    (currentPlantAccess?.plants || []).length===1 && String(currentPlantAccess.plants[0]?._id || currentPlantAccess.plants[0])===workingId;
  const floorOptions = SHOPFLOORS.filter(f => (!national || f.key !== 'OTHER' || draftFloors.has('OTHER')) &&
    (!['SS','CLEAN_ROOM'].includes(f.key) || supportedWorkspace || draftFloors.has(f.key)));

  useEffect(() => {
    if (!selected) return;
    const a = plantAccess[String(selected._id)];
    setDraftAll(Boolean(a?.allPlants));
    setDraftPlants(new Set((a?.plants || []).map(String)));
    setDraftDefault(a?.defaultPlant ? String(a.defaultPlant) : '');
  }, [selected, plantAccess]);

  const plantCode = (id) => plants.find((p) => String(p._id) === String(id))?.code || '—';
  const exemptRole = (person) => (person?.roles || []).some((r) => (plantStatus?.exemptRoles || ['ADMIN', 'MANAGEMENT']).includes(String(r.code || '').toUpperCase()));
  /* Without an assignment a person sees every plant only while strict plant access is off;
     with it on (production) they see none — the label used to say "All plants" either way. */
  const plantSummary = (a, person) => (!a
    ? (exemptRole(person) ? 'All plants (admin / management)' : person?.isActive === false ? 'No plant (account disabled)' : plantStatus?.strict ? 'No plant — sees no plant records' : 'All plants (not assigned)')
    : a.allPlants ? 'All plants'
      : (a.plants || []).map(plantCode).join(', ') || 'No plant');
  /* Flagged red only for people who can sign in: a disabled account sees nothing anyway. */
  const noPlant = (a, person) => !exemptRole(person) && person?.isActive !== false && (!a ? Boolean(plantStatus?.strict) : !a.allPlants && !(a.plants || []).length);

  function loadPlantStatus() {
    get('/plant-access/status').then((r) => {
      setPlantStatus(r.data);
      setBulkPeople(new Set((r.data?.noAccess || []).map((u) => String(u._id)).filter((id) => id !== String(me?._id))));
      if ((r.data?.plants || []).length === 1) setBulkPlants(new Set([String(r.data.plants[0]._id)]));
    }).catch(() => {});
  }

  const bulkAssign = async () => {
    setBulkBusy(true);
    setFlash(null);
    try {
      const { data } = await post('/plant-access/bulk', {
        users: [...(bulkPeople || [])], allPlants: bulkAll, plants: bulkAll ? [] : [...bulkPlants], reason: 'Assigned in bulk (Setup › Access)',
      });
      const a = await get('/plant-access/users');
      setPlantAccess(a.data || {});
      loadPlantStatus();
      setFlash({ tone: data.skipped?.length ? 'warn' : 'ok', text: `Plant access given to ${data.assigned} ${data.assigned === 1 ? 'person' : 'people'}.${data.skipped?.length ? ` ${data.skipped.length} skipped: ${data.skipped.map((x) => x.reason).join('; ')}` : ''}` });
    } catch (err) {
      setFlash({ tone: 'alert', text: err.message || 'Plant access was not saved.' });
    } finally {
      setBulkBusy(false);
    }
  };

  const plantsChanged = useMemo(() => {
    if (!selected) return false;
    const a = currentPlantAccess;
    if (!a) return draftAll || draftPlants.size > 0;
    if (Boolean(a.allPlants) !== draftAll) return true;
    if (draftAll) return String(a.defaultPlant || '') !== String(draftDefault || '');
    const was = new Set((a.plants || []).map(String));
    if (was.size !== draftPlants.size || [...draftPlants].some((p) => !was.has(p))) return true;
    return String(a.defaultPlant || '') !== String(draftDefault || '');
  }, [selected, currentPlantAccess, draftAll, draftPlants, draftDefault]);

  const togglePlant = (id) => {
    if (!mayEdit) return;
    const next = new Set(draftPlants);
    if (next.has(id)) next.delete(id); else next.add(id);
    setDraftPlants(next);
    if (!next.has(draftDefault)) setDraftDefault(next.size ? [...next][0] : '');
  };

  const savePlants = async () => {
    setSavingPlants(true);
    setFlash(null);
    try {
      const { data } = await post(`/plant-access/users/${selected._id}`, {
        allPlants: draftAll,
        plants: draftAll ? [] : [...draftPlants],
        defaultPlant: draftAll ? (draftDefault || undefined) : (draftDefault || [...draftPlants][0]),
        reason: reason.trim() || undefined,
      });
      setPlantAccess((prev) => ({ ...prev, [String(selected._id)]: data }));
      loadPlantStatus();
      setFlash({ tone: 'ok', text: `Plant access updated for ${selected.name}: ${plantSummary(data, selected)}.` });
    } catch (err) {
      setFlash({ tone: 'alert', text: err.message || 'Plant access was not saved.' });
    } finally {
      setSavingPlants(false);
    }
  };

  /** What the chosen roles grant, before individual grants and denials. */
  const rolePermissions = useMemo(() => {
    if (!catalogue) return new Set();
    const keys = draftRoles.flatMap((id) => {
      const role = roles.find((r) => String(r._id) === String(id));
      return role?.permissions || [];
    });
    return expand(keys, catalogue.permissions || []);
  }, [draftRoles, roles, catalogue]);

  const draftRoleCodes = useMemo(
    () => draftRoles.map((id) => roles.find((r) => String(r._id) === String(id))?.code).filter(Boolean),
    [draftRoles, roles],
  );

  const effectivePreviewPerms = useMemo(() => {
    const out = new Set(rolePermissions);
    for (const k of draftExtra) out.add(k);
    for (const k of draftDenied) out.delete(k);
    return [...out];
  }, [rolePermissions, draftExtra, draftDenied]);

  const workingPlantObj = useMemo(
    () => plants.find((pl) => String(pl._id) === String(getWorkingPlant())) || null,
    [plants],
  );
  const isNationalWorkspace = Boolean(workingPlantObj && isNationalCode(workingPlantObj.code));

  const visibleModulePreview = useMemo(
    () =>
      filterNavigation(MODULES, effectivePreviewPerms, draftRoleCodes, {
        national: isNationalWorkspace,
        strictNational: isNationalWorkspace,
        extraPermissions: [...draftExtra],
      }),
    [effectivePreviewPerms, draftRoleCodes, isNationalWorkspace, draftExtra],
  );

  /*
   * One click cycles a cell through the three states that mean something:
   * whatever the role says → granted individually → taken away individually →
   * back to whatever the role says. There is no fourth state, because "granted
   * individually, and also the role grants it" is not a distinction anyone acts
   * on, and offering it would only produce redundant entries for the next
   * administrator to puzzle over.
   */
  const cycle = useCallback((key, state) => {
    if (!mayEdit) return;
    setDraftExtra((prev) => {
      const next = new Set(prev);
      if (state === 'none') next.add(key); else next.delete(key);
      return next;
    });
    setDraftDenied((prev) => {
      const next = new Set(prev);
      if (state === 'role' || state === 'extra') next.add(key); else next.delete(key);
      return next;
    });
  }, [mayEdit]);

  const toggleRole = (id) => {
    if (!mayEdit) return;
    setDraftRoles((prev) =>
      prev.includes(id) ? prev.filter((r) => r !== id) : [...prev, id]
    );
  };

  /** The pending change, in the words it will be announced in. */
  const pending = useMemo(() => {
    if (!selected) return [];
    const was = {
      roles: (selected.roles || []).map((r) => String(r._id || r)),
      extra: new Set(selected.extraPermissions || []),
      denied: new Set(selected.deniedPermissions || [])
    };
    const roleName = (id) => roles.find((r) => String(r._id) === String(id))?.name || 'a role';
    const out = [];

    draftRoles.filter((r) => !was.roles.includes(r)).forEach((r) => out.push({ kind: 'add', text: `Add the ${roleName(r)} role` }));
    was.roles.filter((r) => !draftRoles.includes(r)).forEach((r) => out.push({ kind: 'remove', text: `Remove the ${roleName(r)} role` }));
    [...draftExtra].filter((k) => !was.extra.has(k)).forEach((k) => out.push({ kind: 'add', key: k, text: `Grant ${k} individually` }));
    [...was.extra].filter((k) => !draftExtra.has(k)).forEach((k) => out.push({ kind: 'remove', key: k, text: `Stop granting ${k} individually` }));
    [...draftDenied].filter((k) => !was.denied.has(k)).forEach((k) => out.push({ kind: 'remove', key: k, text: `Take ${k} away` }));
    [...was.denied].filter((k) => !draftDenied.has(k)).forEach((k) => out.push({ kind: 'add', key: k, text: `Stop taking ${k} away` }));

    return out;
  }, [selected, draftRoles, draftExtra, draftDenied, roles]);

  /*
   * Grants that deserve a second look before the click, not an explanation
   * after it. Approving, posting and deleting are the three that move money or
   * material, and handing one to somebody individually rather than through a
   * role is exactly the pattern that accumulates unnoticed.
   */
  const weighty = useMemo(
    () => pending.filter((p) => p.kind === 'add' && p.key && ['govern', 'commit'].includes(TIER_OF_ACTION[p.key.split('.')[1]])),
    [pending]
  );

  const editingSelf = selected && String(selected._id) === String(me?._id);
  const floorRoleCodes = ['PRODUCTION_PLANNER','PRODUCTION_OPERATOR','PRODUCTION_MANAGER','DESIGN_ENGINEERING','DESIGN_APPROVER','COSTING'];
  const selectedCodes = (selected?.roles || []).map(r => String(r.code || r.name || r).toUpperCase());
  const managementAccess = selectedCodes.some(c => ['ADMIN','MANAGEMENT'].includes(c)) ||
    (rolePermissions.has('admin.update') || draftExtra.has('admin.update')) && !draftDenied.has('admin.update');
  const needsFloor = selectedCodes.some(c => floorRoleCodes.includes(c)) ||
    ['production.read','production.update','design.read','design.update','costing.read'].some(k => rolePermissions.has(k) || draftExtra.has(k));
  const hasFloorStep = needsFloor || managementAccess || (selected?.shopfloors || []).length > 0;
  const dirty = Boolean(pending.length || plantsChanged || floorsChanged);
  const busyAny = saving || savingPlants || savingFloors;
  const selectPerson = (person) => {
    if (busyAny || String(person._id) === String(selectedId)) return;
    if (dirty && !window.confirm('Discard unsaved access changes for this employee?')) return;
    setFlash(null);
    setSelectedId(person._id);
    setStep('floors');
  };
  const chooseStep = (next) => {
    if (busyAny) return;
    if ((step === 'floors' && floorsChanged) || (step === 'plants' && plantsChanged) ||
        (['roles','advanced'].includes(step) && !['roles','advanced'].includes(next) && pending.length)) {
      setFlash({ tone:'alert', text:'Save or revert your changes before moving to another access step.' });
      return;
    }
    setFlash(null);
    setStep(next);
  };

  const save = async () => {
    setSaving(true);
    setFlash(null);
    try {
      const { data } = await post(`/admin/users/${selected._id}/access`, {
        roles: draftRoles,
        extraPermissions: [...draftExtra],
        deniedPermissions: [...draftDenied],
        reason: reason.trim() || undefined
      });
      setPeople((prev) => prev.map((p) =>
        String(p._id) === String(selected._id)
          ? { ...p, roles: roles.filter((r) => draftRoles.includes(String(r._id))), extraPermissions: data.extraPermissions, deniedPermissions: data.deniedPermissions }
          : p));
      setFlash({ tone: 'ok', text: `Access updated for ${selected.name}.` });
      setReason('');
    } catch (err) {
      setFlash({ tone: 'alert', text: err.message || 'The change was not saved.' });
    } finally {
      setSaving(false);
    }
  };

  const revert = () => {
    setDraftRoles((selected.roles || []).map((r) => String(r._id || r)));
    setDraftExtra(new Set(selected.extraPermissions || []));
    setDraftDenied(new Set(selected.deniedPermissions || []));
    setReason('');
    setFlash(null);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return people || [];
    return (people || []).filter((p) =>
      [p.name, p.email, ...(p.roles || []).map((r) => r.name || r.code)]
        .filter(Boolean).join(' ').toLowerCase().includes(q));
  }, [people, query]);

  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Employee access"
        subtitle="Select an employee, assign their shop floor and plant, then review their role."
        actions={<Link className="btn" to="/admin/users">Manage employee accounts</Link>}
      />

      {flash && !selected && <div className="banner banner--alert" role="alert">{flash.text}</div>}
      {mayEdit && plantStatus?.strict && (plantStatus.noAccess || []).length > 0 && (
        <section className="access-bulk" aria-label="People without a plant">
          <div className="access-bulk__head">
            <strong>{plantStatus.noAccess.length} {plantStatus.noAccess.length === 1 ? 'person has' : 'people have'} no plant assigned</strong>
            <span className="muted">
              With strict plant access on, they see no plant records — requisitions, purchase orders, goods receipts, bills,
              work orders, sales orders — which is why those lists look empty for everyone except Admin and Management.
            </span>
          </div>
          <div className="access-bulk__row">
            <span className="muted">Give them</span>
            <button type="button" className={`pill ${bulkAll ? 'pill--info' : 'pill--neutral'} access-role`} aria-pressed={bulkAll} onClick={() => setBulkAll((v) => !v)}>
              <Globe size={12} aria-hidden="true" /> All plants
            </button>
            {!bulkAll && (plantStatus.plants || []).map((pl) => {
              const on = bulkPlants.has(String(pl._id));
              return (
                <button key={pl._id} type="button" className={`pill ${on ? 'pill--info' : 'pill--neutral'} access-role`} aria-pressed={on}
                  onClick={() => { const n = new Set(bulkPlants); if (n.has(String(pl._id))) n.delete(String(pl._id)); else n.add(String(pl._id)); setBulkPlants(n); }}>
                  {pl.code} <span className="muted">{pl.name}</span>
                </button>
              );
            })}
            <button type="button" className="btn btn--primary btn--sm" disabled={bulkBusy || !(bulkPeople?.size) || (!bulkAll && !bulkPlants.size)} onClick={bulkAssign}>
              {bulkBusy ? 'Assigning…' : `Assign to ${bulkPeople?.size || 0} ${bulkPeople?.size === 1 ? 'person' : 'people'}`}
            </button>
          </div>
          <details className="access-bulk__who">
            <summary>Who ({plantStatus.noAccess.length})</summary>
            <ul>
              {plantStatus.noAccess.map((u) => {
                const self = String(u._id) === String(me?._id);
                return (
                  <li key={u._id}>
                    <label>
                      <input type="checkbox" disabled={self} checked={!self && Boolean(bulkPeople?.has(String(u._id)))}
                        onChange={(e) => { const n = new Set(bulkPeople || []); if (e.target.checked) n.add(String(u._id)); else n.delete(String(u._id)); setBulkPeople(n); }} />
                      <span>{u.name}</span> <span className="muted">{u.email} · {(u.roles || []).join(', ') || 'no role'}{self ? ' · you (another administrator sets yours)' : ''}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </details>
        </section>
      )}

      {plantStatus?.recordsWithoutPlantBy?.some(m=>m.model!=="AuditEvent" && m.withoutPlant>0) && (
        <section className="access-bulk" aria-label="Business records without a plant">
          <div className="access-bulk__head">
            <strong>Business records need plant verification</strong>
            <span className="muted">New documents receive their plant automatically. Unresolved historical records remain protected.
              {" "}{plantStatus.recordsWithoutPlantBy.filter(m=>m.model!=="AuditEvent").map(m=>`${m.model} ${m.withoutPlant}`).join(", ")}.
            </span>
          </div>
          {mayEdit && <div className="access-bulk__row"><Link className="btn btn--primary btn--sm" to="/admin/masters">Review source references</Link></div>}
        </section>
      )}
      {plantStatus?.recordsWithoutPlantBy?.some(m=>m.model==="AuditEvent" && m.withoutPlant>0) && (
        <details style={{padding:"8px 12px",fontSize:13}}>
          <summary className="muted">{plantStatus.recordsWithoutPlantBy.find(m=>m.model==="AuditEvent").withoutPlant} audit event(s) without plant context — administrator review</summary>
          <p className="muted">These are audit records, not stock or order documents. They may be organization-wide or historical events. Their original history is preserved; do not assign a plant without evidence.</p>
        </details>
      )}

      <div className="access-layout">
        {/* ── Roster ────────────────────────────────────────────────── */}
        <Panel title="People" padded={false}>
          <div className="access-search">
            <Search size={14} aria-hidden="true" />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find someone by name, email or role"
              aria-label="Find someone"
            />
          </div>

          {people === null && (
            <div className="stack" style={{ padding: 16 }}>
              {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} height={34} />)}
            </div>
          )}

          {people && filtered.length === 0 && (
            <EmptyState
              title="Nobody matches that"
              body="Try a shorter search, or part of an email address."
            />
          )}

          <ul className="access-roster">
            {filtered.map((p) => (
              <li key={p._id}>
                <button
                  type="button"
                  className={`access-person${String(p._id) === String(selectedId) ? ' is-selected' : ''}`}
                  onClick={() => selectPerson(p)} disabled={busyAny}
                >
                  <span className="access-person__name">{p.name}</span>
                  <span className="access-person__meta">
                    {(p.roles || []).map((r) => r.name || r.code).join(', ') || 'No role'}
                    {plants.length > 0 && <> · <span className={noPlant(plantAccess[String(p._id)], p) ? 'access-noplant' : undefined}>{plantSummary(plantAccess[String(p._id)], p)}</span></>}
                  </span>
                  <span className="easy-roster-floor">{p.shopfloors?.length ? p.shopfloors.map(k => SHOPFLOORS.find(f => f.key === k)?.label || k).join(', ') : 'No explicit floor assignment'}</span>
                  {(p.extraPermissions?.length > 0 || p.deniedPermissions?.length > 0) && (
                    <span className="pill pill--warn pill--tiny">
                      {(p.extraPermissions?.length || 0) + (p.deniedPermissions?.length || 0)} exception
                      {(p.extraPermissions?.length || 0) + (p.deniedPermissions?.length || 0) === 1 ? '' : 's'}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </Panel>

        {/* ── Capability ────────────────────────────────────────────── */}
        {!selected ? (
          <Panel title="Capability">
            <EmptyState
              title="Choose an employee to begin"
              body="Search for an employee on the left. Assign their shop floor, plant and role, one step at a time."
            />
          </Panel>
        ) : (
          <Panel
            title={selected.name}
            actions={
              <div className="btn-row"><span className="muted mono-xs">{selected.email}</span>{mayEdit && <Link className="btn btn-sm" to={`/admin/users?edit=${selected._id}`}>Edit employee</Link>}</div>
            }
            footer={
              mayEdit && ['roles','advanced'].includes(step) && (
                <div className="access-commit">
                  <div className="access-commit__diff">
                    {pending.length === 0 ? (
                      <span className="muted">No changes yet.</span>
                    ) : (
                      <ul className="access-diff">
                        {pending.map((p, i) => (
                          <li key={i} className={p.kind === 'add' ? 'is-add' : 'is-remove'}>{p.text}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="access-commit__actions">
                    <button className="btn btn--ghost" onClick={revert} disabled={!pending.length || saving}>
                      <Undo2 size={14} aria-hidden="true" /> Revert
                    </button>
                    <button
                      className="btn btn--primary"
                      onClick={save}
                      disabled={!pending.length || saving || editingSelf}
                    >
                      <ShieldCheck size={14} aria-hidden="true" />
                      {saving ? 'Saving…' : `Save ${pending.length} change${pending.length === 1 ? '' : 's'}`}
                    </button>
                  </div>
                </div>
              )
            }
          >
            {flash && (
              <div className={`banner banner--${flash.tone === 'ok' ? 'ok' : 'alert'}`} role="status">
                {flash.text}
              </div>
            )}

            {editingSelf && (
              <div className="banner banner--warn" role="note">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  This is your own account. Access changes have to be made by a different
                  administrator — that separation is the first thing an audit looks for.
                </span>
              </div>
            )}

            {!mayEdit && (
              <div className="banner banner--info" role="note">
                You can see access here but not change it. That needs <code className="mono-xs">admin.update</code>.
              </div>
            )}

            <nav className="easy-steps" aria-label="Employee access steps">
              {[['floors','1. Operational divisions'],['plants','2. Plant access'],['roles','3. Job roles'],['advanced','4. Advanced permissions'],['records','5. Records & documents']].map(([key,label]) => (
                <button key={key} type="button" className={`btn${step === key ? ' btn--primary' : ''}`} aria-pressed={step === key} disabled={busyAny} onClick={() => chooseStep(key)}>{label}</button>
              ))}
            </nav>
            <p className="easy-hint">Changes are saved separately in each step. Nothing is granted automatically.</p>
            {step === 'records' && <EmployeeRecordAccess key={selected._id} employeeId={selected._id} editable={mayEdit && !editingSelf && !managementAccess}/>}
            {step === 'roles' && <section className="access-roles">
              <h3 className="access-roles__title">Job roles</h3>
              <p className="muted access-roles__lede">
                A role is the job. In National Portal, <strong>ModuleShell enforces job roles strictly</strong> — modules outside the assigned role or explicit operational permissions stay hidden from the employee&apos;s sidebar.
              </p>

              {isNationalWorkspace && (
                <div style={{ margin: '12px 0 16px', padding: '14px 16px', borderRadius: 14, border: '1px solid var(--line)', background: 'var(--bg-subtle, rgba(0,113,227,0.04))' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                    <strong style={{ fontSize: 13.5 }}>National Project Hierarchy (Site → Manager → Approver)</strong>
                    <span className="muted" style={{ fontSize: 12 }}>Supervisor drafts execution, PR &amp; RA bills · Manager leads &amp; approves</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    {['PROJECT_SUPERVISOR', 'PROJECT_MANAGER', 'PROJECT_APPROVER', 'PROJECT_POINT_MANAGER', 'PROJECT_STORE', 'PROJECT_ACCOUNTS', 'PROJECT_VIEWER'].map((code, idx) => {
                      const roleDoc = roles.find((r) => r.code === code);
                      if (!roleDoc) return null;
                      const on = draftRoles.includes(String(roleDoc._id));
                      const meta = catalogue?.roleMeta?.[code];
                      return (
                        <span key={code} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {idx > 0 && idx < 3 && <ArrowRight size={13} className="muted" aria-hidden="true" />}
                          <button
                            type="button"
                            className={`pill ${on ? 'pill--info' : 'pill--neutral'} access-role`}
                            onClick={() => toggleRole(String(roleDoc._id))}
                            disabled={!mayEdit}
                            aria-pressed={on}
                            title={meta?.summary || roleDoc.description || roleDoc.name}
                          >
                            <UserCog size={12} aria-hidden="true" />
                            {roleDoc.name || meta?.label || code}
                            {meta?.level ? <span style={{ opacity: 0.7, fontSize: 10, marginLeft: 3 }}>L{meta.level}</span> : null}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="access-roles__list">
                {roles.filter((r) => !isNationalWorkspace || !String(r.code || '').startsWith('PROJECT_')).map((r) => {
                  const on = draftRoles.includes(String(r._id));
                  const meta = catalogue?.roleMeta?.[r.code];
                  return (
                    <button
                      key={r._id}
                      type="button"
                      className={`pill ${on ? 'pill--info' : 'pill--neutral'} access-role`}
                      onClick={() => toggleRole(String(r._id))}
                      disabled={!mayEdit}
                      aria-pressed={on}
                      title={meta?.summary || r.description || r.name}
                    >
                      <UserCog size={12} aria-hidden="true" />
                      {r.name || r.code}
                    </button>
                  );
                })}
              </div>

              <div style={{ marginTop: 14, padding: '12px 14px', borderRadius: 12, border: '1px solid var(--line)', background: 'var(--surface)' }} aria-label="Visible sidebar modules preview">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8, fontSize: 12.5, fontWeight: 600 }}>
                  <Eye size={14} aria-hidden="true" />
                  <span>Modules visible in {isNationalWorkspace ? 'National' : 'plant'} sidebar ({visibleModulePreview.length})</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {visibleModulePreview.map((m) => (
                    <span key={m.id} className="pill pill--info pill--tiny">{m.label}</span>
                  ))}
                </div>
                {isNationalWorkspace && (
                  <p className="muted" style={{ fontSize: 11.5, margin: '8px 0 0' }}>
                    Unlisted modules are hidden from the rail and blocked on direct URL access for this person.
                  </p>
                )}
              </div>
            </section>}

            {step === 'plants' && plants.length === 0 && <EmptyState title="Plant information unavailable" body="Check your plant setup or reload this page before changing plant permissions." />}
            {step === 'plants' && plants.length > 0 && (
              <section className="access-roles">
                <h3 className="access-roles__title">Plants</h3>
                <p className="muted access-roles__lede">
                  What this person can see and act in. Enforced on the server for every screen,
                  report and export — records from other plants do not exist for them.
                  {!currentPlantAccess && !exemptRole(selected) && (plantStatus?.strict
                    ? <strong className="access-noplant"> Not assigned: with strict plant access on, they see no plant records at all until a plant is chosen here.</strong>
                    : ' Not assigned yet: until strict mode is on they still see every plant.')}
                </p>
                <div className="access-roles__list">
                  <button
                    type="button"
                    className={`pill ${draftAll ? 'pill--info' : 'pill--neutral'} access-role`}
                    onClick={() => {
                      if (!mayEdit) return;
                      setDraftAll((v) => !v);
                      if (draftAll && !draftPlants.has(draftDefault)) setDraftDefault(draftPlants.size ? [...draftPlants][0] : '');
                    }}
                    disabled={!mayEdit}
                    aria-pressed={draftAll}
                  >
                    <Globe size={12} aria-hidden="true" /> All plants
                  </button>
                  {!draftAll && plants.map((pl) => {
                    const on = draftPlants.has(String(pl._id));
                    return (
                      <button
                        key={pl._id}
                        type="button"
                        className={`pill ${on ? 'pill--info' : 'pill--neutral'} access-role`}
                        onClick={() => togglePlant(String(pl._id))}
                        disabled={!mayEdit}
                        aria-pressed={on}
                        title={pl.name}
                      >
                        <Factory size={12} aria-hidden="true" />
                        {pl.code} — {pl.name}
                      </button>
                    );
                  })}
                </div>

                {(draftAll || draftPlants.size > 1) && (
                  <div style={{ marginTop: 10, maxWidth: 320 }}>
                    <Field
                      label={draftAll ? 'Home plant' : 'Default plant'}
                      hint={draftAll
                        ? 'Records this person creates that cannot take a plant from what they reference (a new sales order, say) land here. Leave empty and those records belong to no plant.'
                        : 'New records this person creates are stamped with it.'}
                    >
                      <select className="input" value={draftDefault} disabled={!mayEdit}
                        onChange={(e) => setDraftDefault(e.target.value)}>
                        {draftAll && <option value="">— none —</option>}
                        {(draftAll ? plants.map((p) => String(p._id)) : [...draftPlants]).map((id) => (
                          <option key={id} value={id}>{plantCode(id)}</option>
                        ))}
                      </select>
                    </Field>
                  </div>
                )}

                {supportedWorkspace && !canSetSsFloors && !managementAccess && <p className="muted">SS and Clean Room require a single-plant employee assignment.</p>}
                {mayEdit && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
                    <button
                      className="btn btn--primary"
                      onClick={savePlants}
                      disabled={!plantsChanged || savingPlants || editingSelf || (!draftAll && draftPlants.size === 0)}
                    >
                      <Factory size={14} aria-hidden="true" />
                      {savingPlants ? 'Saving…' : 'Save plant access'}
                    </button>
                    {!draftAll && draftPlants.size === 0 && <span className="muted">Pick at least one plant, or All plants.</span>}
                    <button type="button" className="btn btn--ghost" disabled={!plantsChanged || savingPlants} onClick={() => { setDraftAll(Boolean(currentPlantAccess?.allPlants)); setDraftPlants(new Set((currentPlantAccess?.plants || []).map(p => String(p._id || p)))); setDraftDefault(String(currentPlantAccess?.defaultPlant?._id || currentPlantAccess?.defaultPlant || '')); }}>Revert</button>
                  </div>
                )}
              </section>
            )}

            {step === 'floors' && canRepairHr && <div className="banner warn" role="alert"><div><strong>HR department not assigned</strong><p>The HR roles are already present. Assign the HR department without changing roles, login or shop-floor access.</p></div><button type="button" className="btn btn--sm" onClick={repairHr} disabled={repairingHr}>{repairingHr?"Assigning…":"Assign HR department"}</button></div>}
            {step === 'floors' && !hasFloorStep && <EmptyState title="Shared department" body="HR and other shared teams do not need a production or design floor assignment. Use Edit employee to update their department and details, or review plant access and job roles." />}
            {step === 'floors' && hasFloorStep && (
              <section className="access-roles">
                <h3 className="access-roles__title">Operational divisions & shop floors</h3>
                <p className="muted access-roles__lede">
                  {managementAccess ? "Management or administrator privileges override floor restrictions. To restrict this person, review their roles and permissions first." : "Choose only the operational divisions this employee works on. Production and Design floor queues require an assignment. Business security boundaries are managed separately in Divisions & isolation. Existing legacy floor permissions are retained until explicitly changed."}
                </p>
                <div className="access-roles__list">
                  {floorOptions.map((f) => {
                    const on = draftFloors.has(f.key);
                    return (
                      <button key={f.key} type="button" className={`pill ${on ? 'pill--info' : 'pill--neutral'} access-role`} disabled={!mayEdit || editingSelf || savingFloors || managementAccess || (['SS','CLEAN_ROOM'].includes(f.key) && !canSetSsFloors)} aria-pressed={on}
                        onClick={() => { if (!mayEdit) return; const n = new Set(draftFloors); if (national && f.key === "OTHER" && !n.has(f.key)) return; if (n.has(f.key)) n.delete(f.key); else n.add(f.key); setDraftFloors(n); }}>
                        <Factory size={12} aria-hidden="true" /> {national && f.key === "OTHER" ? "Legacy Other (remove only)" : f.label}
                      </button>
                    );
                  })}
                </div>
                {supportedWorkspace && !canSetSsFloors && !managementAccess && <p className="muted">SS and Clean Room require a single-plant employee assignment.</p>}
                {mayEdit && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
                    <button className="btn btn--primary" onClick={saveFloors} disabled={!floorsChanged || savingFloors || editingSelf || managementAccess}>
                      <Factory size={14} aria-hidden="true" />
                      {savingFloors ? 'Saving…' : 'Save operational divisions'}
                    </button>
                    <button type="button" className="btn btn--ghost" disabled={!floorsChanged || savingFloors} onClick={() => setDraftFloors(new Set(selected.shopfloors || []))}>Revert</button>
                    {!managementAccess && draftFloors.size === 0 && <span className="muted">No floors selected.</span>}
                  </div>
                )}
              </section>
            )}

            {['roles','advanced'].includes(step) && weighty.length > 0 && (
              <div className="banner banner--warn" role="note">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>
                  {weighty.length === 1 ? 'One of these grants lets' : `${weighty.length} of these grants let`} this
                  person approve, post or delete — actions that move money or material. Worth
                  checking the role is not the better place for it.
                </span>
              </div>
            )}

            {step === 'advanced' && (
              <div style={{ margin: '0 0 14px', padding: '10px 14px', borderRadius: 12, border: '1px solid var(--line)', background: 'var(--surface)' }} aria-label="Effective sidebar modules preview">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                    <Eye size={14} aria-hidden="true" />
                    Visible modules in {isNationalWorkspace ? 'National' : 'plant'} sidebar ({visibleModulePreview.length})
                  </span>
                  {isNationalWorkspace && <span className="muted" style={{ fontSize: 11.5 }}>Strict job-role + active permission enforcement</span>}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {visibleModulePreview.map((m) => (
                    <span key={m.id} className="pill pill--info pill--tiny">{m.label}</span>
                  ))}
                </div>
              </div>
            )}

            {step === 'advanced' && (catalogue ? (
              <PermissionMatrix
                catalogue={catalogue}
                rolePermissions={rolePermissions}
                extra={draftExtra}
                denied={draftDenied}
                readOnly={!mayEdit}
                onToggle={cycle}
              />
            ) : (
              <Skeleton height={320} />
            ))}

            {mayEdit && ['roles','advanced'].includes(step) && pending.length > 0 && (
              <Field
                label="Why (optional)"
                hint="Recorded with the change, so the next person to look at this knows what it was for."
              >
                <TextArea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Covering the purchase desk while Anil is on leave"
                  rows={2}
                />
              </Field>
            )}
          </Panel>
        )}
      </div>
    </>
  );
}

