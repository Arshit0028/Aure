import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Plus, Save, Send, CheckCircle2, Undo2, GitBranch, Archive, Star, ArrowUp, ArrowDown, Trash2, FileText, Lock, ShieldCheck, RefreshCw } from "lucide-react";
import { termsApi, fetchReference } from "../../api/salesApi.js";
import { useCan } from "../../components/sales/primitives.jsx";
import { PageHeader, Modal, Field, StatusPill, Skeleton, fmtDate, fmtDateTime } from "../../components/primitives.jsx";
import { PLACEHOLDERS } from "../../components/PlaceholderHelp.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import { VAR_TYPES, CATEGORIES, GROUPS, STATUS, DERIVED, statusOf, valuesOf, render } from "../../components/sales/termsKit.js";
import "../../styles/terms.css";

/**
 * Quotation terms & conditions — the template library (Sales › Quotation terms).
 *
 * A template carries the headline terms (payment, delivery, warranty), the variables a quotation
 * fills in (advance %, delivery weeks, warranty months … each with its standard value and the range
 * Sales may offer) and the numbered clauses, each mandatory or optional, fixed or editable.
 *
 *   draft → submitted for approval → approved by Sales management (never by its drafter, except
 *   an administrator, who says why — kept on the template and in the audit log)
 *   approved → revised (a new version, approved again) or retired
 *
 * Quotations copy the approved template when they are made; a later version never changes a
 * quotation already issued. Server: /api/sales/config/terms-templates (services/quotationTerms.js).
 */

const blank = () => ({
  _id: null, code: "", name: "", description: "", productGroups: [], customer: "", status: "DRAFT", isActive: true, version: 1,
  paymentTerms: "", deliveryTerms: "", warrantyTerms: "", variables: [], clauses: [{ key: "", category: "Commercial", heading: "", body: "", mandatory: false, editable: true }],
});
/* The template part of the standard-terms answer (it also carries the kinds and the word lists). */
const standardContent = ({ kind, kinds, derived, variableTypes, categories, groups, ...tpl }) => tpl;
const editableCopy = (t) => ({
  ...t, customer: t.customer?._id || t.customer || "", productGroups: t.productGroups || [],
  variables: (t.variables || []).map((v) => ({ ...v })), clauses: (t.clauses || []).map((c) => ({ ...c })),
});

export default function TermsTemplates() {
  const can = useCan();
  const toast = useToast();
  const mayEdit = can("sales.template.edit");
  const mayApprove = can("sales.template.approve");
  const { user, can: canNative } = useAuth();
  const isAdmin = canNative("admin.update");
  const [params, setParams] = useSearchParams();
  const openId = params.get("open");
  const [showRetired, setShowRetired] = useState(false);
  const [list, setList] = useState(null);
  const [detail, setDetail] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [dlg, setDlg] = useState(null);
  const [customers, setCustomers] = useState([]);

  const loadList = useCallback(() => termsApi.list({ includeRetired: showRetired ? "true" : undefined }).then(({ data }) => setList(Array.isArray(data) ? data : [])).catch((e) => { setList([]); setError(e.message); }), [showRetired]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { fetchReference("customers", "?limit=200").then(setCustomers).catch(() => setCustomers([])); }, []);

  const open = useCallback(async (id) => {
    setError(null);
    if (!id) { setDetail(null); setDraft(null); return; }
    try {
      const { data } = await termsApi.get(id);
      setDetail(data);
      setDraft(editableCopy(data));
    } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { if (openId) open(openId); }, [openId, open]);
  const select = (id) => { const n = new URLSearchParams(params); if (id) n.set("open", id); else n.delete("open"); setParams(n, { replace: true }); if (!id) { setDetail(null); } };

  const startNew = async (kind) => {
    setError(null);
    select(null);
    if (!kind) { setDraft(blank()); setDetail(null); return; }
    try {
      const { data } = await termsApi.standard(kind);
      setDraft({ ...blank(), ...editableCopy(standardContent(data)), _id: null, status: "DRAFT", customer: "" });
      setDetail(null);
      setDlg(null);
    } catch (e) { setError(e.message); }
  };
  /* The standard texts are offered in more than one form (NEMR's own, and the extended one with legal clauses). */
  const chooseStandard = async (mode) => {
    setError(null);
    try {
      const { data } = await termsApi.standard();
      setDlg({ k: "standard", mode, kind: data.kind, kinds: data.kinds || [] });
    } catch (e) { setError(e.message); }
  };
  /* A draft takes the standard's variables, headline terms and clauses; its code, customer and groups stay. */
  const replaceWithStandard = async (kind) => {
    setError(null);
    try {
      const { data } = await termsApi.standard(kind);
      const std = editableCopy(standardContent(data));
      setDraft((d) => ({ ...d, name: std.name, description: std.description, paymentTerms: std.paymentTerms, deliveryTerms: std.deliveryTerms, warrantyTerms: std.warrantyTerms, variables: std.variables, clauses: std.clauses }));
      setDlg(null);
      toast.success("Standard terms copied into the draft — save the draft to keep them");
    } catch (e) { setError(e.message); }
  };

  /* Codes with their latest version first: one row per code. */
  const rows = useMemo(() => {
    const seen = new Map();
    for (const t of list || []) if (!seen.has(t.code) || (t.version > seen.get(t.code).version)) seen.set(t.code, t);
    return [...seen.values()].sort((a, b) => a.code.localeCompare(b.code));
  }, [list]);

  const status = draft ? statusOf(draft) : null;
  const editing = Boolean(draft) && status === "DRAFT" && mayEdit;
  /* Maker–checker: the drafter or submitter does not approve, except an administrator with a reason. */
  const me = String(user?.id || user?._id || "");
  const own = Boolean(me) && [detail?.createdBy?._id || detail?.createdBy, detail?.submittedBy?._id || detail?.submittedBy].some((x) => x && String(x) === me);
  const derivedKeys = draft ? Object.entries(DERIVED).filter(([, d]) => draft.variables.some((v) => v.key === d.from)) : [];
  const preview = useMemo(() => (draft ? render(draft, valuesOf(draft)) : null), [draft]);

  const act = async (fn, okText, after) => {
    setBusy(true);
    setError(null);
    try {
      const { data } = await fn();
      toast.success(okText);
      await loadList();
      if (after) await after(data); else if (data?._id) { select(data._id); await open(data._id); }
      setDlg(null);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const body = () => ({
    code: draft.code, name: draft.name, description: draft.description, productGroups: draft.productGroups, customer: draft.customer || null,
    paymentTerms: draft.paymentTerms, deliveryTerms: draft.deliveryTerms, warrantyTerms: draft.warrantyTerms, variables: draft.variables, clauses: draft.clauses,
  });
  const save = () => act(() => (draft._id ? termsApi.update(draft._id, body()) : termsApi.create(body())), "Draft saved");

  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const setVar = (i, patch) => setDraft((d) => ({ ...d, variables: d.variables.map((v, j) => (j === i ? { ...v, ...patch } : v)) }));
  const setClause = (i, patch) => setDraft((d) => ({ ...d, clauses: d.clauses.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  const moveClause = (i, by) => setDraft((d) => { const c = [...d.clauses]; const [x] = c.splice(i, 1); c.splice(Math.max(0, Math.min(c.length, i + by)), 0, x); return { ...d, clauses: c }; });

  return (
    <>
      <PageHeader eyebrow="Sales" title={<><ShieldCheck size={20} style={{ verticalAlign: -3 }} /> Quotation terms &amp; conditions</>}
        subtitle="Approved templates that every quotation takes its terms from. Sales fills in the values; anything outside the template is recorded as a deviation for the approver."
        actions={mayEdit ? <>
          <button type="button" className="btn" onClick={() => startNew(false)}><Plus size={14} /> New template</button>
          <button type="button" className="btn btn--primary" onClick={() => chooseStandard("new")}><FileText size={14} /> Start from the standard terms</button>
        </> : null} />

      <div className="tc-layout">
        <aside className="tc-list" aria-label="Templates">
          <label className="tc-check"><input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} /> Show retired</label>
          {list == null ? <Skeleton height={160} /> : !rows.length ? <p className="tc-muted">No template yet. {mayEdit ? "Start from the standard terms." : ""}</p> : (
            <ul>
              {rows.map((t) => {
                const st = statusOf(t);
                return (
                  <li key={t._id}>
                    <button type="button" className={`tc-row${String(draft?._id) === String(t._id) || String(detail?.code) === t.code ? " is-on" : ""}`} onClick={() => { select(t._id); open(t._id); }}>
                      <span className="tc-row__top"><b>{t.code}</b> <span className="tc-muted">v{t.version}</span>{t.isDefault && <Star size={12} aria-label="Default" className="tc-star" />}</span>
                      <span className="tc-row__name">{t.name}</span>
                      <span className="tc-row__meta"><StatusPill value={STATUS[st][0]} tone={STATUS[st][1]} />{t.customer?.name ? <span className="tc-muted">for {t.customer.name}</span> : t.productGroups?.length ? <span className="tc-muted">groups {t.productGroups.join(", ")}</span> : null}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section className="tc-main">
          {error && <div className="tc-error" role="alert">{error}</div>}
          {!draft ? <div className="tc-empty"><ShieldCheck size={22} aria-hidden="true" /><p>Choose a template, or start a new one from the standard terms.</p></div> : (
            <>
              <div className="tc-head">
                <div>
                  <h2>{draft.code || "New template"}{draft._id ? <span className="tc-muted"> v{draft.version}</span> : null}</h2>
                  <div className="tc-head__pills"><StatusPill value={STATUS[status][0]} tone={STATUS[status][1]} />{draft.isDefault && <StatusPill value="Default" tone="info" />}{detail?.usedOn != null && <span className="tc-muted">used on {detail.usedOn} quotation(s)</span>}</div>
                </div>
                <div className="tc-actions">
                  {editing && <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => chooseStandard("replace")}><RefreshCw size={14} /> Replace with standard terms</button>}
                  {editing && <button type="button" className="btn" disabled={busy} onClick={save}><Save size={14} /> Save draft</button>}
                  {editing && draft._id && <button type="button" className="btn btn--primary" disabled={busy} onClick={() => act(() => termsApi.update(draft._id, body()).then(() => termsApi.submit(draft._id)), "Sent for approval")}><Send size={14} /> Submit for approval</button>}
                  {status === "PENDING" && mayApprove && <button type="button" className="btn btn--primary" disabled={busy} onClick={() => setDlg({ k: "approve", makeDefault: !rows.some((r) => r.isDefault && r.code !== draft.code), reason: "" })}><CheckCircle2 size={14} /> Approve</button>}
                  {status === "PENDING" && mayApprove && <button type="button" className="btn" disabled={busy} onClick={() => setDlg({ k: "reject", text: "" })}><Undo2 size={14} /> Send back</button>}
                  {status === "APPROVED" && mayEdit && <button type="button" className="btn" disabled={busy} onClick={() => setDlg({ k: "revise", text: "" })}><GitBranch size={14} /> Revise</button>}
                  {status === "APPROVED" && mayApprove && !draft.isDefault && <button type="button" className="btn" disabled={busy} onClick={() => act(() => termsApi.makeDefault(draft._id), "Now the default")}><Star size={14} /> Make default</button>}
                  {status === "APPROVED" && mayApprove && <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setDlg({ k: "retire", text: "" })}><Archive size={14} /> Retire</button>}
                </div>
              </div>

              {draft.rejection?.reason && status === "DRAFT" && <div className="tc-note" role="note"><b>Sent back</b> by {draft.rejection.byName || "the approver"} {fmtDate(draft.rejection.at)}: {draft.rejection.reason}</div>}
              {status === "PENDING" && <div className="tc-note tc-note--info" role="note">Waiting for approval{detail?.submittedBy?.name ? ` — submitted by ${detail.submittedBy.name} ${fmtDateTime(detail.submittedAt)}` : ""}. {own ? (isAdmin ? " You drafted or submitted it: another approver signs it off, or, as an administrator, you may approve it yourself with a reason." : " You drafted or submitted it, so another approver (a sales manager or an administrator) signs it off.") : " The person who drafted or submitted it cannot approve it."}</div>}
              {status === "APPROVED" && <div className="tc-note tc-note--ok" role="note"><Lock size={13} aria-hidden="true" /> Approved{detail?.approvedBy?.name ? ` by ${detail.approvedBy.name} ${fmtDate(detail.approvedAt)}` : ""}{detail?.selfApproved ? ` (self-approved by an administrator: ${detail.selfApprovalReason})` : ""}. Quotations take it as it is; to change it, revise it — the new version is approved again and quotations already issued keep this one.</div>}
              {draft.changeReason && <p className="tc-muted tc-small">Why this version: {draft.changeReason}</p>}

              <fieldset className="tc-card" disabled={!editing}>
                <legend>Template</legend>
                <div className="tc-grid">
                  <Field label="Code"><input className="input" value={draft.code} readOnly={Boolean(draft._id)} onChange={(e) => set({ code: e.target.value.toUpperCase() })} placeholder="TC-STD" /></Field>
                  <Field label="Name"><input className="input" value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
                  <Field label="Only for this customer" hint="Leave empty for a general template. A customer's own approved template is offered ahead of the general one.">
                    <select className="input" value={draft.customer || ""} onChange={(e) => set({ customer: e.target.value })}>
                      <option value="">— General —</option>
                      {customers.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
                    </select>
                  </Field>
                </div>
                <Field label="Description"><textarea className="input" rows={2} value={draft.description || ""} onChange={(e) => set({ description: e.target.value })} /></Field>
                <div className="tc-sub">Default for product groups</div>
                <div className="tc-chips">
                  {GROUPS.map(([g, label]) => {
                    const on = draft.productGroups.includes(g);
                    return <button key={g} type="button" className={`tc-chip${on ? " is-on" : ""}`} aria-pressed={on} onClick={() => set({ productGroups: on ? draft.productGroups.filter((x) => x !== g) : [...draft.productGroups, g] })}>{g} – {label}</button>;
                  })}
                </div>
                <p className="tc-muted tc-small">Which template a new quotation starts with: the customer's own, then the default for the quotation's product group, then the general default.</p>
              </fieldset>

              <fieldset className="tc-card" disabled={!editing}>
                <legend>Variables a quotation fills in</legend>
                <p className="tc-muted tc-small">Use them in the text as <code>{"{{terms.key}}"}</code>. Sales may offer any value within the range; a value other than the standard is shown to the approver.</p>
                {derivedKeys.map(([k, d]) => <p key={k} className="tc-muted tc-small">Worked out, not entered: <code>{`{{terms.${k}}}`}</code> — {d.label}.</p>)}
                <div className="tc-vars">
                  {draft.variables.map((v, i) => (
                    <div key={i} className="tc-var">
                      <input className="input" aria-label="Key" value={v.key} onChange={(e) => setVar(i, { key: e.target.value.replace(/[^a-zA-Z0-9_]/g, "") })} placeholder="advancePct" />
                      <input className="input" aria-label="Label" value={v.label || ""} onChange={(e) => setVar(i, { label: e.target.value })} placeholder="Label" />
                      <select className="input" aria-label="Type" value={v.type || "number"} onChange={(e) => setVar(i, { type: e.target.value })}>{VAR_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                      <input className="input" aria-label="Standard value" value={v.default ?? ""} onChange={(e) => setVar(i, { default: e.target.value })} placeholder="Standard" />
                      {v.type !== "text" ? <>
                        <input className="input" aria-label="Minimum" value={v.min ?? ""} onChange={(e) => setVar(i, { min: e.target.value })} placeholder="Min" inputMode="decimal" />
                        <input className="input" aria-label="Maximum" value={v.max ?? ""} onChange={(e) => setVar(i, { max: e.target.value })} placeholder="Max" inputMode="decimal" />
                      </> : <span className="tc-muted tc-small tc-var__span">free text</span>}
                      <button type="button" className="btn btn--ghost btn--sm" aria-label={`Remove ${v.key || "variable"}`} onClick={() => set({ variables: draft.variables.filter((_, j) => j !== i) })}><Trash2 size={13} /></button>
                    </div>
                  ))}
                </div>
                {editing && <button type="button" className="btn btn--sm" onClick={() => set({ variables: [...draft.variables, { key: "", label: "", type: "number", default: "", min: "", max: "" }] })}><Plus size={13} /> Add a variable</button>}
              </fieldset>

              <fieldset className="tc-card" disabled={!editing}>
                <legend>Headline terms</legend>
                <p className="tc-muted tc-small">Shown at the top of the quotation's terms.</p>
                <Field label="Payment"><textarea className="input" rows={2} value={draft.paymentTerms || ""} onChange={(e) => set({ paymentTerms: e.target.value })} /></Field>
                <Field label="Delivery"><textarea className="input" rows={2} value={draft.deliveryTerms || ""} onChange={(e) => set({ deliveryTerms: e.target.value })} /></Field>
                <Field label="Warranty"><textarea className="input" rows={2} value={draft.warrantyTerms || ""} onChange={(e) => set({ warrantyTerms: e.target.value })} /></Field>
              </fieldset>

              <fieldset className="tc-card" disabled={!editing}>
                <legend>Clauses ({draft.clauses.length})</legend>
                <p className="tc-muted tc-small"><b>Mandatory</b>: cannot be left off a quotation. <b>Fixed</b>: prints exactly as approved; editable clauses may be reworded on a quotation, which is recorded as a deviation.</p>
                <ol className="tc-clauses">
                  {draft.clauses.map((c, i) => (
                    <li key={i} className="tc-clause">
                      <div className="tc-clause__head">
                        <span className="tc-num">{String(i + 1).padStart(2, "0")}</span>
                        <input className="input" aria-label={`Heading of clause ${i + 1}`} value={c.heading} onChange={(e) => setClause(i, { heading: e.target.value })} placeholder="Heading" />
                        <select className="input tc-cat" aria-label="Category" value={c.category || "Commercial"} onChange={(e) => setClause(i, { category: e.target.value })}>{CATEGORIES.map((k) => <option key={k}>{k}</option>)}</select>
                        <label className="tc-check"><input type="checkbox" checked={Boolean(c.mandatory)} onChange={(e) => setClause(i, { mandatory: e.target.checked })} /> Mandatory</label>
                        <label className="tc-check"><input type="checkbox" checked={c.editable === false} onChange={(e) => setClause(i, { editable: !e.target.checked })} /> Fixed</label>
                        {editing && <span className="tc-tools">
                          <button type="button" className="btn btn--ghost btn--sm" aria-label="Move up" disabled={i === 0} onClick={() => moveClause(i, -1)}><ArrowUp size={13} /></button>
                          <button type="button" className="btn btn--ghost btn--sm" aria-label="Move down" disabled={i === draft.clauses.length - 1} onClick={() => moveClause(i, 1)}><ArrowDown size={13} /></button>
                          <button type="button" className="btn btn--ghost btn--sm" aria-label="Remove clause" onClick={() => set({ clauses: draft.clauses.filter((_, j) => j !== i) })}><Trash2 size={13} /></button>
                        </span>}
                      </div>
                      <textarea className="input" rows={3} aria-label={`Text of clause ${i + 1}`} value={c.body} onChange={(e) => setClause(i, { body: e.target.value })} />
                    </li>
                  ))}
                </ol>
                {editing && <button type="button" className="btn btn--sm" onClick={() => set({ clauses: [...draft.clauses, { key: "", category: "Commercial", heading: "", body: "", mandatory: false, editable: true }] })}><Plus size={13} /> Add a clause</button>}
                <details className="tc-placeholders">
                  <summary>Placeholders</summary>
                  <div className="tc-chips">
                    {draft.variables.filter((v) => v.key).map((v) => <code key={v.key} title={v.label}>{`{{terms.${v.key}}}`}</code>)}
                    {derivedKeys.map(([k, d]) => <code key={k} title={d.label}>{`{{terms.${k}}}`}</code>)}
                    {PLACEHOLDERS.map(([k, label]) => <code key={k} title={label}>{`{{${k}}}`}</code>)}
                  </div>
                  <p className="tc-muted tc-small"><code>terms.*</code> is filled with the quotation's value when it is made; <code>plant.*</code>, <code>bank.*</code> and <code>doc.*</code> are filled from the quotation's plant when it prints.</p>
                </details>
              </fieldset>

              {preview && (
                <section className="tc-card tc-preview" aria-label="Preview">
                  <h3>Preview with the standard values</h3>
                  <dl className="tc-head-terms">
                    {preview.paymentTerms && <><dt>Payment</dt><dd>{preview.paymentTerms}</dd></>}
                    {preview.deliveryTerms && <><dt>Delivery</dt><dd>{preview.deliveryTerms}</dd></>}
                    {preview.warrantyTerms && <><dt>Warranty</dt><dd>{preview.warrantyTerms}</dd></>}
                  </dl>
                  <ol className="tc-print">
                    {preview.clauses.map((c, i) => <li key={i}><b>{c.heading}</b>{c.mandatory ? <span className="tc-tag">mandatory</span> : null}{!c.editable ? <span className="tc-tag">fixed</span> : null}<div>{c.body}</div></li>)}
                  </ol>
                </section>
              )}

              {detail?.history?.length > 0 && (
                <section className="tc-card">
                  <h3>Versions of {detail.code}</h3>
                  <ul className="tc-history">
                    {detail.history.map((h) => {
                      const st = statusOf(h);
                      return (
                        <li key={h._id}>
                          <button type="button" className="btn btn--ghost btn--sm" onClick={() => { select(h._id); open(h._id); }}>v{h.version}</button>
                          <StatusPill value={STATUS[st][0]} tone={STATUS[st][1]} />{h.isDefault && <StatusPill value="Default" tone="info" />}
                          <span className="tc-muted tc-small">{h.approvedAt ? `approved ${fmtDate(h.approvedAt)}${h.approvedBy?.name ? ` by ${h.approvedBy.name}` : ""}` : `drafted ${fmtDate(h.createdAt)}`}{h.changeReason ? ` — ${h.changeReason}` : ""}</span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </>
          )}
        </section>
      </div>

      {dlg?.k === "approve" && (
        <Modal open onClose={() => setDlg(null)} title={`Approve ${draft.code} v${draft.version}`}
          footer={<><button className="btn" onClick={() => setDlg(null)}>Back</button><button className="btn btn--primary" disabled={busy || (own && (!isAdmin || dlg.reason.trim().length < 10))} onClick={() => act(() => termsApi.approve(draft._id, dlg.makeDefault, own ? dlg.reason.trim() : undefined), "Template approved")}>{own && isAdmin ? "Approve as administrator" : "Approve"}</button></>}>
          <p className="tc-muted" style={{ marginTop: 0 }}>Quotations will take these terms from now on. An earlier approved version of {draft.code} is retired; quotations already issued keep the terms they went out with.</p>
          {own && !isAdmin && <div className="tc-note" role="note">You drafted or submitted this template, so another approver (a sales manager or an administrator) signs it off.</div>}
          {own && isAdmin && <>
            <div className="tc-note" role="note">You drafted or submitted this template. As an administrator you may approve it yourself — say why. The reason is kept on the template and in the audit log.</div>
            <Field label="Why you are approving your own template *" hint={`At least 10 characters (${dlg.reason.trim().length} so far).`}>
              <textarea className="input" rows={3} value={dlg.reason} onChange={(e) => setDlg({ ...dlg, reason: e.target.value })} placeholder="e.g. Only administrator at the plant; terms agreed with the MD on 27 Oct" />
            </Field>
          </>}
          <label className="tc-check"><input type="checkbox" checked={dlg.makeDefault} onChange={(e) => setDlg({ ...dlg, makeDefault: e.target.checked })} /> Make it the default{draft.customer ? " for its customer" : ""}</label>
        </Modal>
      )}
      {dlg?.k === "standard" && (
        <Modal open onClose={() => setDlg(null)} title={dlg.mode === "replace" ? `Replace the terms of ${draft?.code || "this draft"}` : "Start from the standard terms"}
          footer={<><button className="btn" onClick={() => setDlg(null)}>Back</button><button className="btn btn--primary" disabled={busy || !dlg.kind} onClick={() => (dlg.mode === "replace" ? replaceWithStandard(dlg.kind) : startNew(dlg.kind))}>{dlg.mode === "replace" ? "Replace the terms" : "Start the draft"}</button></>}>
          <p className="tc-muted" style={{ marginTop: 0 }}>{dlg.mode === "replace"
            ? "The draft's variables, headline terms and clauses are replaced by the standard ones. Its code, customer and product groups stay. Nothing is saved until you save the draft."
            : "A new draft is made from the standard terms; edit it, then submit it for approval."}</p>
          <div className="tc-standard-kinds" role="radiogroup" aria-label="Standard terms">
            {dlg.kinds.map((k) => (
              <label key={k.kind} className={`tc-kind${dlg.kind === k.kind ? " is-on" : ""}`}>
                <input type="radio" name="std-kind" value={k.kind} checked={dlg.kind === k.kind} onChange={() => setDlg({ ...dlg, kind: k.kind })} />
                <span><b>{k.name}</b><small className="tc-muted"> {k.code} · {k.clauses} clauses</small></span>
              </label>
            ))}
          </div>
        </Modal>
      )}
      {["reject", "revise", "retire"].includes(dlg?.k) && (
        <Modal open onClose={() => setDlg(null)} title={{ reject: "Send back to the drafter", revise: `Revise ${draft.code}`, retire: `Retire ${draft.code} v${draft.version}` }[dlg.k]}
          footer={<><button className="btn" onClick={() => setDlg(null)}>Back</button><button className={`btn ${dlg.k === "retire" ? "btn--danger" : "btn--primary"}`} disabled={busy || (dlg.k !== "retire" && dlg.text.trim().length < 5)}
            onClick={() => act(() => (dlg.k === "reject" ? termsApi.reject(draft._id, dlg.text.trim()) : dlg.k === "revise" ? termsApi.revise(draft._id, dlg.text.trim()) : termsApi.retire(draft._id, dlg.text.trim())), { reject: "Sent back", revise: "New version drafted", retire: "Retired" }[dlg.k])}>
            {{ reject: "Send back", revise: "Draft the new version", retire: "Retire" }[dlg.k]}</button></>}>
          <p className="tc-muted" style={{ marginTop: 0 }}>{{
            reject: "Say what has to change; the drafter sees it on the template.",
            revise: "A new draft version is made from this one. This version stays in use until the new one is approved.",
            retire: "It will no longer be offered for new quotations. Quotations already made with it keep their terms.",
          }[dlg.k]}</p>
          <Field label={dlg.k === "retire" ? "Reason (optional)" : dlg.k === "revise" ? "Why the terms are changing *" : "What has to change *"}>
            <textarea className="input" rows={3} value={dlg.text} onChange={(e) => setDlg({ ...dlg, text: e.target.value })} />
          </Field>
        </Modal>
      )}
    </>
  );
}

