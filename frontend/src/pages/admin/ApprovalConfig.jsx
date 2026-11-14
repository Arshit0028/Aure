import { useEffect, useMemo, useState } from "react";
import { Workflow, Pencil, Plus, Trash2, ShieldCheck, Inbox, FilePenLine, ArrowRight, CircleAlert } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Modal, Field, fmtDateTime } from "../../components/primitives.jsx";
import "../../styles/approvals.css";

/**
 * Setup › Approval configuration — who approves which document.
 *
 * Each document type that is approved has rules: a value band and the steps that sign it off in
 * order. A step names a specific person, everyone in a role, or the head of a department (Sales
 * also: the requester's manager). Approvers see only the requests they are named on — the server
 * enforces it on the inbox, the lists and each request. Changes apply to documents sent for
 * approval from now on; requests already waiting keep their steps.
 *
 * Also here: purchase requisitions (reviewed by the purchase desk, no approval chain) and the
 * management users authorised to amend purchase orders after approval (and after receipt).
 * Server: /api/approval-config (services/approvalConfig.js).
 */
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const problemsOf = (e) => e?.response?.data?.error?.details?.problems || null;
const TYPE_LABEL = { USER: "A specific person", ROLE: "Everyone in a role", DEPARTMENT_HEAD: "Head of a department", MANAGER: "Requester's manager" };
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN")}`;
const band = (r) => (r.maxAmount == null ? (r.minAmount > 0 ? `${inr(r.minAmount)} and above` : "Any value") : `${inr(r.minAmount)} – ${inr(r.maxAmount)}`);

function StepChip({ s }) {
  const who = s.approverType === "USER" ? s.user?.name : s.approverType === "ROLE" ? s.role?.name : s.approverType === "DEPARTMENT_HEAD" ? `Head of ${s.department?.name || "?"}` : "Requester's manager";
  /* A step nobody it names can decide is marked: a request sent to it would wait for an administrator. */
  const tip = `${TYPE_LABEL[s.approverType] || s.approverType} · decides within ${s.slaHours} h${s.problem ? ` · ${s.problem}` : s.canDecide?.count ? ` · can decide: ${s.canDecide.names.join(", ")}${s.canDecide.count > s.canDecide.names.length ? ` and ${s.canDecide.count - s.canDecide.names.length} more` : ""}` : ""}`;
  return <span className={`ac-chip${s.approverType === "USER" ? " ac-chip--user" : ""}${s.user && s.user.active === false ? " ac-chip--off" : ""}${s.problem ? " ac-chip--stuck" : ""}`} title={tip}>{s.problem && <CircleAlert size={12} aria-label="Nobody can decide this step" />}{who || "—"}</span>;
}

function Chain({ steps }) {
  return <span className="ac-chain">{steps.map((s, i) => <span key={i} className="ac-chain">{i > 0 && <ArrowRight size={12} className="ac-arrow" aria-label="then" />}<StepChip s={s} /></span>)}</span>;
}

export default function ApprovalConfig() {
  const { can } = useAuth();
  const toast = useToast();
  const mayEdit = can("admin.update");
  const [cfg, setCfg] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [authOpen, setAuthOpen] = useState(false);

  const load = () => api.get("/approval-config").then((r) => { setCfg(unwrap(r)); setError(null); }).catch((e) => setError(err(e)));
  useEffect(() => { load(); }, []);

  const groups = useMemo(() => {
    const m = new Map();
    for (const t of cfg?.documentTypes || []) { if (!m.has(t.group)) m.set(t.group, []); m.get(t.group).push(t); }
    return [...m.entries()];
  }, [cfg]);

  return (
    <>
      <PageHeader eyebrow="Setup" title={<><Workflow size={20} style={{ verticalAlign: -3 }} /> Approval configuration</>}
        subtitle="Who approves which document, by value. Approvers see only what is assigned to them. Purchase requisitions go to the purchase desk; purchase-order amendments need management authority." />
      {error && <div className="ac-error" role="alert">{error}</div>}
      {!cfg ? <p className="muted">Loading…</p> : (
        <div className="ac-groups">
          {/* Steps nobody they name can decide: read from the people and roles as they are now. */}
          {cfg.stuckSteps?.length > 0 && (
            <div className="ac-stuck" role="alert">
              <b><CircleAlert size={15} aria-hidden="true" /> {cfg.stuckSteps.length} approval step{cfg.stuckSteps.length === 1 ? "" : "s"} nobody can decide</b>
              <p>A document sent to one of these waits until an administrator overrides it. Name an approver who can decide, or give the role the permission on Setup › Roles.</p>
              <ul>{cfg.stuckSteps.map((x, i) => <li key={i}><b>{x.label}</b> — {x.rule}, step {x.step}{x.approver ? ` (${x.approver})` : ""}: {x.problem}</li>)}</ul>
            </div>
          )}
          <Panel title={<><Inbox size={15} /> Purchase requisitions</>}>
            <div className="pa-form">
              <p style={{ margin: 0 }}>{cfg.purchaseRequisition.text}</p>
              {cfg.purchaseRequisition.ignoredRules.length > 0 && (
                <div className="ac-note ac-note--warn">Approval rules for requisitions are no longer applied: {cfg.purchaseRequisition.ignoredRules.map((r) => r.name).join(", ")}. Routine requisitions do not wait for them.</div>
              )}
              {cfg.purchaseRequisition.pendingInOldChain > 0 && (
                <div className="ac-note">{cfg.purchaseRequisition.pendingInOldChain} requisition(s) sent earlier still show an open approval request. The purchase desk accepts, returns or rejects them as usual; the old request is then closed.</div>
              )}
            </div>
          </Panel>

          <Panel title={<><FilePenLine size={15} /> Purchase-order amendments</>} actions={mayEdit ? <button type="button" className="btn btn-sm" onClick={() => setAuthOpen(true)}><Pencil size={13} /> Change who may amend</button> : null}>
            <div className="pa-form">
              <p style={{ margin: 0 }}>{cfg.poAmendment.text}</p>
              <div className="ac-chain">
                {cfg.poAmendment.users.length ? cfg.poAmendment.users.map((u) => (
                  <span key={u._id} className={`ac-chip ac-chip--user${u.effective ? "" : " ac-chip--off"}`} title={u.effective ? "" : "Not effective: inactive or no longer management"}>
                    {u.name}{u.separatelyAuthorised ? " · authorised separately" : ""}
                  </span>
                )) : <span className="ac-none">Nobody yet — no purchase order can be amended after approval.</span>}
              </div>
              {cfg.poAmendment.history?.[0] && <p className="pa-at" style={{ margin: 0 }}>Last changed {fmtDateTime(cfg.poAmendment.history[0].at)} by {cfg.poAmendment.history[0].byName}: {cfg.poAmendment.history[0].reason}</p>}
            </div>
          </Panel>

          {groups.map(([group, types]) => (
            <section key={group} className="ac-group" aria-label={group}>
              <h3>{group}</h3>
              <div className="ac-types">
                {types.map((t) => (
                  <article key={t.documentType} className="ac-type">
                    <div className="ac-type__head">
                      <h4>{t.label}<small>{t.amount ? `Value: ${t.amount.toLowerCase()}` : "Any value"}</small></h4>
                      {mayEdit && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(t)} aria-label={`Edit approvers for ${t.label}`}><Pencil size={13} /> Edit</button>}
                    </div>
                    {!t.rules.length ? <p className="ac-none" style={{ margin: 0 }}>No approval — approved as soon as it is sent.</p> : t.rules.map((r) => (
                      <div key={r._id} className="ac-rule">
                        <span className="ac-rule__band">{band(r)}{r.enabled === false && <span className="ac-tag">off</span>}{r.narrowed && <span className="ac-tag" title="This rule applies only to some requesters, roles or conditions">narrowed</span>}</span>
                        {r.autoApprove ? <span className="ac-none">Approved at once</span> : <Chain steps={r.steps} />}
                      </div>
                    ))}
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {editing && <RulesEditor type={editing} cfg={cfg} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); toast.success("Approvers saved — they apply to documents sent from now on"); }} />}
      {authOpen && <AuthorityEditor cfg={cfg} onClose={() => setAuthOpen(false)} onSaved={() => { setAuthOpen(false); load(); toast.success("Amendment authority saved"); }} />}
    </>
  );
}

const blankStep = () => ({ approverType: "USER", user: "", role: "", department: "", slaHours: 24 });

function RulesEditor({ type, cfg, onClose, onSaved }) {
  const [rules, setRules] = useState(() => (type.rules.length ? type.rules : [{ _id: null, name: "", minAmount: 0, maxAmount: null, enabled: true, steps: [blankStep()] }]).map((r) => ({
    ...r, maxAmount: r.maxAmount ?? "",
    steps: r.steps.map((s) => ({ approverType: s.approverType, user: s.user?._id || "", role: s.role?._id || "", department: s.department?._id || "", slaHours: s.slaHours ?? 24, name: s.name || "" })),
  })));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const eligible = cfg.people.filter((p) => p.approves.includes(type.module));
  const setRule = (i, patch) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const setStep = (i, k, patch) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, steps: r.steps.map((s, m) => (m === k ? { ...s, ...patch } : s)) } : r)));

  const save = async () => {
    setBusy(true); setProblem(null);
    try {
      const body = rules.map((r) => ({ _id: r._id || undefined, name: r.name, enabled: r.enabled !== false, autoApprove: r.autoApprove, narrowed: r.narrowed, minAmount: Number(r.minAmount || 0), maxAmount: r.maxAmount === "" || r.maxAmount == null ? null : Number(r.maxAmount),
        steps: r.steps.map((s) => ({ approverType: s.approverType, user: s.user || undefined, role: s.role || undefined, department: s.department || undefined, slaHours: Number(s.slaHours || 24) })) }));
      await api.put(`/approval-config/document-types/${type.documentType}`, { rules: body, reason });
      onSaved();
    } catch (e) { setProblem({ message: err(e), problems: problemsOf(e) }); } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} width={900} title={`Approvers — ${type.label}`}
      footer={<>{reason.trim().length < 5 && <span className="pa-at" style={{ marginRight: "auto", alignSelf: "center" }}>To save, say why the approvers are changing (at the end of the form).</span>}<button type="button" className="btn" onClick={onClose}>Back</button><button type="button" className="btn btn-signal" disabled={busy || reason.trim().length < 5} onClick={save}>Save approvers</button></>}>
      <div className="ac-editor">
        <p className="muted" style={{ margin: 0 }}>Each rule covers a value band{type.amount ? ` (${type.amount.toLowerCase()})` : ""}; its steps approve in order. Leave “up to” empty for “and above”. A rule taken off is switched off, not deleted. Documents already waiting keep their approvers.</p>
        {rules.map((r, i) => (
          <div key={r._id || `new-${i}`} className="ac-erule">
            <div className="ac-erule__top">
              <Field label="Rule name"><input className="input" value={r.name || ""} onChange={(e) => setRule(i, { name: e.target.value })} placeholder={`${type.label} — …`} /></Field>
              <Field label="From ₹"><input className="input" inputMode="numeric" value={r.minAmount} onChange={(e) => setRule(i, { minAmount: e.target.value })} /></Field>
              <Field label="Up to ₹"><input className="input" inputMode="numeric" value={r.maxAmount} onChange={(e) => setRule(i, { maxAmount: e.target.value })} placeholder="and above" /></Field>
              <button type="button" className="btn btn-ghost btn-sm" aria-label="Remove this rule" onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
            </div>
            <label className="tc-check" style={{ display: "inline-flex", gap: 6, fontSize: 13 }}><input type="checkbox" checked={r.enabled !== false} onChange={(e) => setRule(i, { enabled: e.target.checked })} /> In use</label>
            {type.sales && <label className="tc-check" style={{ display: "inline-flex", gap: 6, fontSize: 13 }}><input type="checkbox" checked={Boolean(r.autoApprove)} onChange={(e) => setRule(i, { autoApprove: e.target.checked })} /> Approved at once (no approver)</label>}
            {r.narrowed && <div className="ac-note">This rule applies only to some requesters, roles or conditions — those stay as they are; only its approvers change here.</div>}
            {!r.autoApprove && r.steps.map((s, k) => (
              <div key={k} className="ac-estep">
                <span className="num">{k + 1}.</span>
                <select className="input" aria-label={`Rule ${i + 1} step ${k + 1}: who approves`} value={s.approverType} onChange={(e) => setStep(i, k, { approverType: e.target.value })}>
                  {type.approverTypes.map((a) => <option key={a} value={a}>{TYPE_LABEL[a]}</option>)}
                </select>
                {s.approverType === "USER" ? (
                  <select className="input" aria-label="Person" value={s.user} onChange={(e) => setStep(i, k, { user: e.target.value })}>
                    <option value="">— choose a person —</option>
                    {eligible.map((p) => <option key={p._id} value={p._id}>{p.name}{p.roles?.length ? ` (${p.roles.join(", ")})` : ""}</option>)}
                  </select>
                ) : s.approverType === "ROLE" ? (
                  <select className="input" aria-label="Role" value={s.role} onChange={(e) => setStep(i, k, { role: e.target.value })}>
                    <option value="">— choose a role —</option>
                    {cfg.roles.map((ro) => <option key={ro._id} value={ro._id}>{ro.name || ro.code}</option>)}
                  </select>
                ) : s.approverType === "DEPARTMENT_HEAD" ? (
                  <select className="input" aria-label="Department" value={s.department} onChange={(e) => setStep(i, k, { department: e.target.value })}>
                    <option value="">— choose a department —</option>
                    {cfg.departments.map((d) => <option key={d._id} value={d._id}>{d.name}{d.hasHead ? "" : " (no head set — its members decide)"}</option>)}
                  </select>
                ) : <span className="muted">The requester's manager</span>}
                <input className="input" inputMode="numeric" aria-label="Hours to decide" title="Hours to decide" value={s.slaHours} onChange={(e) => setStep(i, k, { slaHours: e.target.value })} />
                <button type="button" className="btn btn-ghost btn-sm" aria-label="Remove this step" disabled={r.steps.length === 1} onClick={() => setRule(i, { steps: r.steps.filter((_, m) => m !== k) })}><Trash2 size={13} /></button>
              </div>
            ))}
            {!r.autoApprove && r.steps.length < 5 && <button type="button" className="btn btn-sm" onClick={() => setRule(i, { steps: [...r.steps, blankStep()] })}><Plus size={13} /> Add a step</button>}
          </div>
        ))}
        <button type="button" className="btn btn-sm" onClick={() => setRules((rs) => [...rs, { _id: null, name: "", minAmount: 0, maxAmount: "", enabled: true, steps: [blankStep()] }])}><Plus size={13} /> Add a value band</button>
        <p className="pa-at" style={{ margin: 0 }}>The person list shows only people who can approve {type.label.toLowerCase()}s ({type.module}.approve or approvals.approve). Hours to decide: after that the request shows as overdue.</p>
        <Field label="Why the approvers are changing *" hint="Kept in the audit log."><textarea className="textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. MD approves routine purchase orders from November" /></Field>
        {problem && <div className="ac-error" role="alert">{problem.problems?.length ? <ul>{problem.problems.map((p) => <li key={p}>{p}</li>)}</ul> : problem.message}</div>}
      </div>
    </Modal>
  );
}

function AuthorityEditor({ cfg, onClose, onSaved }) {
  const [picked, setPicked] = useState(() => new Set(cfg.poAmendment.users.map((u) => String(u._id))));
  const [separately, setSeparately] = useState(() => new Set(cfg.poAmendment.users.filter((u) => u.separatelyAuthorised).map((u) => String(u._id))));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const people = [...cfg.people].sort((a, b) => Number(b.management) - Number(a.management) || a.name.localeCompare(b.name));
  const toggle = (set, setter, id) => setter((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const save = async () => {
    setBusy(true); setProblem(null);
    try {
      await api.put("/approval-config/po-amendment-authority", { users: [...picked], separatelyAuthorise: [...separately].filter((id) => picked.has(id)), reason });
      onSaved();
    } catch (e) { setProblem({ message: err(e), problems: problemsOf(e) }); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} width={640} title="Who may amend purchase orders"
      footer={<>{reason.trim().length < 10 && <span className="pa-at" style={{ marginRight: "auto", alignSelf: "center" }}>To save, give the reason (10 characters or more).</span>}<button type="button" className="btn" onClick={onClose}>Back</button><button type="button" className="btn btn-signal" disabled={busy || reason.trim().length < 10} onClick={save}>Save authority</button></>}>
      <div className="ac-editor">
        <div className="ac-note"><ShieldCheck size={15} aria-hidden="true" /><span>Management users only. Someone outside management (Finance, Purchase) can be added only with “authorise separately” ticked — Finance cannot amend unless you do that.</span></div>
        <div className="ac-people" role="group" aria-label="People">
          {people.map((p) => {
            const id = String(p._id);
            const on = picked.has(id);
            return (
              <div key={id} className={`ac-person${on ? " is-on" : ""}`}>
                <input type="checkbox" aria-label={`Authorise ${p.name}`} checked={on} onChange={() => toggle(picked, setPicked, id)} />
                <span>{p.name}<small>{(p.roles || []).join(", ") || "no role"}</small></span>
                {p.management ? <span className="ac-tag ac-tag--mgmt">management</span> : on ? (
                  <label className="pa-at" style={{ display: "inline-flex", gap: 4, alignItems: "center" }}><input type="checkbox" checked={separately.has(id)} onChange={() => toggle(separately, setSeparately, id)} /> authorise separately</label>
                ) : <span className="ac-tag">not management</span>}
              </div>
            );
          })}
        </div>
        <Field label="Why the authority is changing *" hint="At least 10 characters. Kept with the list and in the audit log."><textarea className="textarea" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        {problem && <div className="ac-error" role="alert">{problem.problems?.length ? <ul>{problem.problems.map((p) => <li key={p}>{p}</li>)}</ul> : problem.message}</div>}
      </div>
    </Modal>
  );
}
