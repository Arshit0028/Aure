import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, Save, Archive, ArrowUp, ArrowDown, Trash2, Star } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { api } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader } from "../../components/primitives.jsx";
import "../../styles/document-centre.css";
import { readTerms } from "../../lib/termsImport.js";
import PlaceholderHelp from "../../components/PlaceholderHelp.jsx";

/**
 * Terms and conditions library, per document type.
 *
 * A document takes a *copy* of the template when it is raised. Editing a
 * template here changes future documents only — every invoice or PO already
 * issued keeps the clauses it was printed with, and the version number on the
 * template says which revision a document took.
 *
 * Quotation terms have their own library with approval and versions: Sales › Quotation terms
 * (/sales/terms-templates).
 */

const MODULE_LABELS = {
  SALES_INVOICE: "Tax invoice",
  DELIVERY_CHALLAN: "Delivery challan",
  PURCHASE_ORDER: "Purchase order",
  SERVICE_PURCHASE_ORDER: "Service purchase order",
  RFQ: "Request for quotation",
  REQUISITION: "Purchase requisition",
  WORK_ORDER: "Work order",
  GATE_PASS: "Gate pass (RGP / NRGP)",
  GATE_ENTRY: "Gate entry",
  INSPECTION_REPORT: "Inspection / PDI report",
  MRO_ISSUE: "MRO issue",
};

import { unwrap } from "../../api/client.js";
const errorText = (err) => err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || "Could not save.";
const blank = (module) => ({ _id: null, module, title: "", clauses: [{ heading: "", text: "" }], isDefault: false, isActive: true });

export default function TermsTemplates() {
  const { can } = useAuth();
  const editable = can("admin.update");

  /* ?module=SERVICE_PURCHASE_ORDER opens that document type (linked from the service PO page). */
  const [params] = useSearchParams();
  const [module, setModule] = useState(MODULE_LABELS[params.get("module")] ? params.get("module") : "SALES_INVOICE");
  const [showRetired, setShowRetired] = useState(false);
  const { data, loading, reload } = useResource(`/settings/terms?module=${module}&includeInactive=${showRetired}`);
  const templates = useMemo(() => (Array.isArray(data) ? data.filter(t => t.module === module) : []), [data, module]);

  const [draft, setDraft] = useState(null);
  const [target, setTarget] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(null);

  /* Open the default (or first) template whenever the module changes. */
  useEffect(() => {
    if (!data) return;
    setDraft((d) => {
      if (d && d.module === module && (d._id === null || templates.some((t) => t._id === d._id))) {
        return d._id && !d.dirty ? { ...templates.find(t => t._id === d._id) } : d;
      }
      const pick = templates.find((t) => t.isDefault) || templates[0];
      return pick ? { ...pick } : blank(module);
    });
  }, [data, module, templates]);

  const set = (patch) => { setSaved(null); setDraft((d) => ({ ...d, ...patch, dirty:true })); };
  const setClause = (i, patch) => set({ clauses: draft.clauses.map((c, idx) => (idx === i ? { ...c, ...patch } : c)) });
  const move = (i, dir) => {
    const c = [...draft.clauses];
    const j = i + dir;
    if (j < 0 || j >= c.length) return;
    [c[i], c[j]] = [c[j], c[i]];
    set({ clauses: c });
  };

  const importFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      const imported = await readTerms(file);
      if (target && target === draft?._id && draft.isActive !== false) {
        setDraft({ ...draft, dirty:true, clauses: imported.clauses });
        setSaved(`Preview · ${imported.clauses.length} clauses will replace the clauses in ${draft.title} when you save. Review payment milestones and the closing statement.`);
        return;
      }
      setDraft({ ...blank(module), ...imported });
      setSaved(`Preview only · ${imported.clauses.length} clauses. Give this template a unique title and check company names and payment terms before saving. Templates are shared across plants.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = {
        module: draft.module,
        expectedVersion: draft.version,
        title: draft.title,
        clauses: draft.clauses.filter((c) => c.text?.trim()),
        isDefault: draft.isDefault,
      };
      const res = draft._id
        ? await api.patch(`/settings/terms/${draft._id}`, body)
        : await api.post("/settings/terms", body);
      const out = unwrap(res);
      setDraft({ ...out });
      setTarget("");
      setSaved(`Saved${out.version ? ` as version ${out.version}` : ""}. Documents already raised keep their own copy.`);
      reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const retire = async () => {
    if (!draft?._id) return;
    setSaving(true);
    setError(null);
    try {
      await api.delete(`/settings/terms/${draft._id}`);
      setDraft(null);
      reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const ro = !editable || (draft && draft.isActive === false);

  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Terms and conditions"
        subtitle="Standard terms per document type. Each document copies its terms when raised, so later edits never rewrite an issued document."
        actions={<Link className="btn" to="/sales/terms-templates">Quotation terms (Sales)</Link>}
      />

      <div className="dc-terms">
        <aside className="dc-list">
          <label className="dc-field">
            <span>Document type</span>
            <select disabled={saving} value={module} onChange={(e) => { setTarget(""); setDraft(null); setModule(e.target.value); }}>
              {Object.entries(MODULE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className="dc-switch">
            <input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} /> Show retired
          </label>

          {loading && !data && <div className="dc-step__meta">Loading…</div>}
          {templates.map((t) => (
            <button disabled={saving} key={t._id} aria-current={draft?._id === t._id} onClick={() => { setSaved(null); setError(null); setTarget(""); setDraft({ ...t }); }}>
              <strong>
                {t.title} {t.isDefault && <Star size={12} style={{ verticalAlign: "-1px", color: "#b45309" }} />}
              </strong>
              <small>{t.code} · v{t.version} · {t.clauses.length} clause{t.clauses.length === 1 ? "" : "s"}{t.isActive ? "" : " · retired"}</small>
            </button>
          ))}
          {editable && (
            <button disabled={saving} onClick={() => { setTarget(""); setSaved(null); setError(null); setDraft(blank(module)); }}>
              <strong><Plus size={13} style={{ verticalAlign: "-2px" }} /> New template</strong>
              <small>for {MODULE_LABELS[module].toLowerCase()}</small>
            </button>
          )}
          {editable && <div className="dc-field" style={{padding:12}}>
            <strong>Import terms</strong>
            <select aria-label="Import destination" disabled={saving || loading} value={target === draft?._id ? target : ""}
              onChange={e => setTarget(e.target.value)} style={{maxWidth:"100%"}}>
              <option value="">Create new template</option>
              {draft?._id && !ro && <option value={draft._id}>Update selected template</option>}
            </select>
            {target && target === draft?._id && <small>Replace clauses in {draft.title} · v{draft.version}. The internal title and default setting stay the same.</small>}
            <input aria-label="Import terms" type="file" accept=".docx,.txt" disabled={saving || loading}
              style={{maxWidth:"100%"}} onChange={importFile} />
            <small>Word or text · up to 5 MB. Review before saving. Import replaces unsaved edits.</small>
          </div>}
        </aside>

        {draft && (
          <div className="card">
            <div className="card__body">
              <div className="dc-grid dc-grid--wide">
                <label className="dc-field">
                  <span>{["PURCHASE_ORDER","SERVICE_PURCHASE_ORDER"].includes(module) ? "Internal title · PDF shows Terms and Conditions" : "Title"}</span>
                  <input readOnly={ro} value={draft.title} placeholder="e.g. Terms of sale"
                    onChange={(e) => set({ title: e.target.value })} />
                </label>
                <label className="dc-switch" style={{ alignSelf: "end" }}>
                  <input type="checkbox" disabled={ro} checked={Boolean(draft.isDefault)} onChange={(e) => set({ isDefault: e.target.checked })} />
                  Default for {MODULE_LABELS[draft.module].toLowerCase()}
                </label>
              </div>

              {saved && <div className="dc-ok" role="status" style={{marginBlock:12}}>{saved}</div>}
              {/* Shared templates must not hard-code one plant's GSTIN or bank. */}
              <PlaceholderHelp />

              <div style={{ marginTop: 14 }}>
                {draft.clauses.map((c, i) => (
                  <div className="dc-clause" key={i}>
                    <div className="dc-clause__n">{i + 1}.</div>
                    <div className="dc-clause__body">
                      <input readOnly={ro} value={c.heading || ""} placeholder="Heading (optional) — e.g. Payment"
                        onChange={(e) => setClause(i, { heading: e.target.value })} />
                      <textarea readOnly={ro} rows={2} value={c.text || ""} placeholder="Clause text"
                        onChange={(e) => setClause(i, { text: e.target.value })} />
                    </div>
                    {!ro && (
                      <div style={{ display: "grid", gap: 4 }}>
                        <button className="btn btn--ghost btn--sm" aria-label="Move up" onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp size={13} /></button>
                        <button className="btn btn--ghost btn--sm" aria-label="Move down" onClick={() => move(i, 1)} disabled={i === draft.clauses.length - 1}><ArrowDown size={13} /></button>
                        <button className="btn btn--ghost btn--sm" aria-label="Remove clause"
                          onClick={() => set({ clauses: draft.clauses.filter((_, idx) => idx !== i) })} disabled={draft.clauses.length === 1}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
                {!ro && (
                  <button className="btn btn--ghost btn--sm" style={{ marginTop: 10 }}
                    onClick={() => set({ clauses: [...draft.clauses, { heading: "", text: "" }] })}>
                    <Plus size={13} /> Add clause
                  </button>
                )}
              </div>

              {error && <div className="dc-error" role="alert" style={{ marginTop: 12 }}>{error}</div>}


              {editable && draft.isActive !== false && (
                <div className="dc-actions">
                  {draft._id && (
                    <button className="btn btn--ghost" onClick={retire} disabled={saving}>
                      <Archive size={14} /> Retire
                    </button>
                  )}
                  <button className="btn btn--primary" onClick={save} disabled={saving}>
                    <Save size={14} /> {saving ? "Saving…" : draft._id ? "Save new version" : "Create template"}
                  </button>
                </div>
              )}
              {draft.isActive === false && editable && (
                <div className="dc-actions">
                  <button className="btn btn--primary" disabled={saving}
                    onClick={async () => {
                      setSaving(true);
                      try { await api.patch(`/settings/terms/${draft._id}`, { isActive: true }); reload(); }
                      catch (err) { setError(errorText(err)); }
                      finally { setSaving(false); }
                    }}>
                    Reactivate
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
