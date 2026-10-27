import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Pencil, Trash2, Plus, RotateCcw, Lock, ShieldCheck, TriangleAlert } from "lucide-react";
import { termsApi } from "../../api/salesApi.js";
import { UNIT, DEVIATION, valuesOf, withDerived, render, rangeProblem } from "./termsKit.js";
import "../../styles/terms.css";

/**
 * The quotation's terms, from an approved template (backend services/quotationTerms.js).
 *
 * The recommended template (customer's own → product group default → general default) is applied
 * to a new quotation. Sales fills the values within the template's ranges, may reword an editable
 * clause, leave out an optional one or add a special clause — each listed as a deviation that the
 * approver sees. Mandatory clauses stay; fixed clauses print as approved. The server re-checks all
 * of it on save and is what the quotation keeps.
 *
 * Writes into the form: termsTemplate, termsValues, terms [{ key, heading, body }], and the
 * headline paymentTerms / deliveryTerms / warrantyTerms.
 */
const same = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();

export default function TermsBuilder({ form, setForm, isNew }) {
  const [usable, setUsable] = useState(null);
  const [current, setCurrent] = useState(null);
  const [editing, setEditing] = useState(null);
  const [adding, setAdding] = useState(null);
  const applied = useRef(false);
  const items = useMemo(() => [...new Set((form.lines || []).map((l) => l.item?._id || l.item).filter(Boolean))].join(","), [form.lines]);
  const templateId = form.termsTemplate?._id || form.termsTemplate || "";

  /* The approved templates for this customer and these products, and the recommended one. */
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      termsApi.usable({ customer: form.customer || undefined, items: items || undefined })
        .then(({ data }) => { if (live) setUsable(data || { templates: [], recommended: null }); })
        .catch(() => { if (live) setUsable({ templates: [], recommended: null }); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [form.customer, items]);

  /* The quotation's own template, even when it is no longer offered (an older version, retired). */
  useEffect(() => {
    if (!templateId) { setCurrent(null); return; }
    const fromList = usable?.templates?.find((t) => String(t._id) === String(templateId));
    if (fromList) { setCurrent(fromList); return; }
    let live = true;
    termsApi.get(templateId).then(({ data }) => { if (live) setCurrent(data); }).catch(() => { if (live) setCurrent(null); });
    return () => { live = false; };
  }, [templateId, usable]);

  const apply = (tpl, keepValues = false) => {
    const values = valuesOf(tpl, keepValues ? form.termsValues : {});
    const r = render(tpl, values);
    setForm((f) => ({
      ...f, termsTemplate: tpl._id, termsValues: values,
      paymentTerms: r.paymentTerms, deliveryTerms: r.deliveryTerms, warrantyTerms: r.warrantyTerms,
      terms: r.clauses.map((c) => ({ key: c.key, heading: c.heading, body: c.body })),
    }));
    setEditing(null);
  };

  /* A new quotation starts on the recommended template, once. */
  useEffect(() => {
    if (applied.current || !usable?.recommended || !isNew || templateId || (form.terms || []).length) return;
    const tpl = usable.templates.find((t) => String(t._id) === String(usable.recommended));
    if (tpl) { applied.current = true; apply(tpl); }
  }, [usable, isNew, templateId]); // eslint-disable-line react-hooks/exhaustive-deps

  const keyed = Boolean(current && (current.clauses || []).some((c) => c.key));
  const values = useMemo(() => (current ? valuesOf(current, form.termsValues) : {}), [current, form.termsValues]);
  const std = useMemo(() => (current && keyed ? render(current, values) : null), [current, keyed, values]);
  const stdByKey = useMemo(() => new Map((std?.clauses || []).map((c) => [c.key, c])), [std]);

  /* Changing a value re-renders what still reads as the template; reworded text is kept. */
  const setValue = (key, raw) => {
    const prev = render(current, values);
    const nextValues = withDerived(current, { ...values, [key]: raw });
    const next = render(current, nextValues);
    const prevByKey = new Map(prev.clauses.map((c) => [c.key, c]));
    const nextByKey = new Map(next.clauses.map((c) => [c.key, c]));
    setForm((f) => ({
      ...f, termsValues: nextValues,
      paymentTerms: same(f.paymentTerms, prev.paymentTerms) ? next.paymentTerms : f.paymentTerms,
      deliveryTerms: same(f.deliveryTerms, prev.deliveryTerms) ? next.deliveryTerms : f.deliveryTerms,
      warrantyTerms: same(f.warrantyTerms, prev.warrantyTerms) ? next.warrantyTerms : f.warrantyTerms,
      terms: (f.terms || []).map((c) => (c.key && prevByKey.get(c.key) && same(c.body, prevByKey.get(c.key).body) ? { ...c, heading: nextByKey.get(c.key).heading, body: nextByKey.get(c.key).body } : c)),
    }));
  };
  const setClause = (i, patch) => setForm((f) => ({ ...f, terms: f.terms.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  const removeClause = (i) => setForm((f) => ({ ...f, terms: f.terms.filter((_, j) => j !== i) }));
  const restoreClause = (key) => {
    const c = stdByKey.get(key);
    if (!c) return;
    const order = (std.clauses || []).map((x) => x.key);
    setForm((f) => {
      const list = (f.terms || []).filter((x) => x.key !== key);
      const at = list.findIndex((x) => x.key && order.indexOf(x.key) > order.indexOf(key));
      list.splice(at < 0 ? list.length : at, 0, { key: c.key, heading: c.heading, body: c.body });
      return { ...f, terms: list };
    });
  };

  /* What the approver will see (the server records the same on save). */
  const deviations = useMemo(() => {
    if (!std) return [];
    const out = [];
    for (const v of current.variables || []) if (!same(values[v.key], v.default)) out.push({ kind: "VALUE", label: v.label || v.key, text: `${v.default}${UNIT[v.type] || ""} → ${values[v.key]}${UNIT[v.type] || ""}` });
    for (const [k, label] of [["paymentTerms", "Payment"], ["deliveryTerms", "Delivery"], ["warrantyTerms", "Warranty"]]) if (std[k] && !same(form[k], std[k])) out.push({ kind: "HEADLINE", label });
    const seen = new Set();
    for (const c of form.terms || []) {
      const base = c.key && stdByKey.get(c.key);
      if (base) { seen.add(c.key); if (!same(c.body, base.body) || !same(c.heading, base.heading)) out.push({ kind: "CLAUSE_EDITED", label: base.heading }); }
      else out.push({ kind: "CLAUSE_ADDED", label: c.heading || "Special clause" });
    }
    for (const c of std.clauses) if (!seen.has(c.key)) out.push({ kind: c.mandatory ? "MISSING" : "CLAUSE_REMOVED", label: c.heading });
    return out;
  }, [std, current, values, form.terms, form.paymentTerms, form.deliveryTerms, form.warrantyTerms, stdByKey]);
  const removed = (std?.clauses || []).filter((c) => !(form.terms || []).some((x) => x.key === c.key));

  const templates = usable?.templates || [];
  return (
    <div className="tc-builder">
      <div className="tc-grid">
        <label className="s-field">
          <span>Terms template</span>
          <select value={templateId} onChange={(e) => { const t = templates.find((x) => String(x._id) === e.target.value); if (t) apply(t); }}>
            {!templateId && <option value="">{templates.length ? "Choose an approved template" : "No approved template yet"}</option>}
            {current && !templates.some((t) => String(t._id) === String(current._id)) && <option value={current._id}>{current.code} v{current.version} — {current.name} (as issued)</option>}
            {templates.map((t) => <option key={t._id} value={t._id}>{t.code} v{t.version} — {t.name}{String(t._id) === String(usable?.recommended) ? " (recommended)" : ""}</option>)}
          </select>
        </label>
        {current && <p className="tc-muted tc-small" style={{ alignSelf: "end" }}><ShieldCheck size={13} style={{ verticalAlign: -2 }} /> {current.code} v{current.version}{current.status === "APPROVED" ? " · approved" : ""}{current.customer?.name ? ` · for ${current.customer.name}` : ""}{current.isActive === false ? " · retired — new quotations use the current version" : ""}</p>}
      </div>
      {!templates.length && !current && <p className="tc-muted tc-small">Sales management sets up the approved terms under <Link to="/sales/terms-templates">Quotation terms</Link>. Until then the terms below are written by hand.</p>}

      {std && (current.variables || []).length > 0 && (
        <div className="tc-values">
          {current.variables.map((v) => {
            const val = values[v.key] ?? "";
            const problem = rangeProblem(v, val);
            const off = !same(val, v.default);
            return (
              <label key={v.key} className={`tc-value${off ? " is-off" : ""}`}>
                <span>{v.label || v.key}</span>
                <input className="input" value={val} inputMode={v.type === "text" ? undefined : "decimal"} onChange={(e) => setValue(v.key, e.target.value)} aria-invalid={Boolean(problem)} />
                <small className={problem ? "is-bad" : undefined}>{problem || `Standard ${v.default}${UNIT[v.type] || ""}${v.min != null || v.max != null ? ` · allowed ${v.min ?? "…"}–${v.max ?? "…"}${UNIT[v.type] || ""}` : ""}`}</small>
              </label>
            );
          })}
        </div>
      )}

      <label className="s-field"><span>Payment terms</span><textarea rows={2} value={form.paymentTerms || ""} onChange={(e) => setForm((f) => ({ ...f, paymentTerms: e.target.value }))} /></label>
      <label className="s-field"><span>Delivery terms</span><textarea rows={2} value={form.deliveryTerms || ""} onChange={(e) => setForm((f) => ({ ...f, deliveryTerms: e.target.value }))} /></label>
      <label className="s-field"><span>Warranty</span><textarea rows={2} value={form.warrantyTerms || ""} onChange={(e) => setForm((f) => ({ ...f, warrantyTerms: e.target.value }))} /></label>

      {(form.terms || []).length > 0 && (
        <ol className="tc-qclauses" aria-label="Clauses">
          {form.terms.map((c, i) => {
            const base = c.key && stdByKey.get(c.key);
            const changed = base ? !same(c.body, base.body) || !same(c.heading, base.heading) : Boolean(std);
            const fixed = base && !base.editable;
            return (
              <li key={`${c.key || "x"}-${i}`} className={`tc-qclause${changed ? " is-changed" : ""}`}>
                <div className="tc-qclause__head">
                  <span className="tc-num">{String(i + 1).padStart(2, "0")}</span>
                  {editing === i ? <input className="input" value={c.heading} onChange={(e) => setClause(i, { heading: e.target.value })} aria-label="Heading" /> : <b>{c.heading}</b>}
                  {base?.mandatory && <span className="tc-tag">mandatory</span>}
                  {fixed && <span className="tc-tag"><Lock size={10} /> fixed</span>}
                  {std && !base && <span className="tc-tag">special</span>}
                  {changed && base && <span className="tc-tag">reworded</span>}
                  <span className="tc-tools">
                    {!fixed && editing !== i && <button type="button" className="btn btn--ghost btn--sm" aria-label={`Reword ${c.heading}`} onClick={() => setEditing(i)}><Pencil size={13} /></button>}
                    {editing === i && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEditing(null)}>Done</button>}
                    {changed && base && <button type="button" className="btn btn--ghost btn--sm" aria-label="Back to the template wording" title="Back to the template wording" onClick={() => setClause(i, { heading: base.heading, body: base.body })}><RotateCcw size={13} /></button>}
                    {!base?.mandatory && <button type="button" className="btn btn--ghost btn--sm" aria-label={`Leave out ${c.heading}`} onClick={() => removeClause(i)}><Trash2 size={13} /></button>}
                  </span>
                </div>
                {editing === i ? <textarea className="input" rows={4} value={c.body} onChange={(e) => setClause(i, { body: e.target.value })} aria-label={`Text of ${c.heading}`} /> : <p>{c.body}</p>}
              </li>
            );
          })}
        </ol>
      )}

      {removed.length > 0 && (
        <p className="tc-small tc-muted">Left out: {removed.map((c) => <button key={c.key} type="button" className="btn btn--ghost btn--sm" onClick={() => restoreClause(c.key)}><Plus size={12} /> {c.heading}</button>)}</p>
      )}

      {adding ? (
        <div className="tc-qclause is-changed">
          <input className="input" placeholder="Heading (e.g. Site survey)" value={adding.heading} onChange={(e) => setAdding({ ...adding, heading: e.target.value })} aria-label="Heading of the special clause" />
          <textarea className="input" rows={3} placeholder="Text" value={adding.body} onChange={(e) => setAdding({ ...adding, body: e.target.value })} aria-label="Text of the special clause" />
          <div className="tc-actions">
            <button type="button" className="btn btn--sm" onClick={() => setAdding(null)}>Cancel</button>
            <button type="button" className="btn btn--sm btn--primary" disabled={!adding.body.trim()} onClick={() => { setForm((f) => ({ ...f, terms: [...(f.terms || []), { heading: adding.heading.trim(), body: adding.body.trim() }] })); setAdding(null); }}>Add the clause</button>
          </div>
        </div>
      ) : <button type="button" className="btn btn--sm" onClick={() => setAdding({ heading: "", body: "" })}><Plus size={13} /> Add a special clause</button>}

      {std && (deviations.length ? (
        <div className="tc-note" role="status">
          <TriangleAlert size={14} aria-hidden="true" />
          <div>
            <b>{deviations.length} difference{deviations.length > 1 ? "s" : ""} from {current.code} v{current.version}</b> — shown to the approver.
            <ul className="tc-devs">{deviations.map((d, i) => <li key={i}>{d.kind === "MISSING" ? `${d.label}: mandatory — it cannot be left out` : `${DEVIATION[d.kind]}: ${d.label}${d.text ? ` (${d.text})` : ""}`}</li>)}</ul>
          </div>
        </div>
      ) : <p className="tc-small tc-muted"><ShieldCheck size={13} style={{ verticalAlign: -2 }} /> Standard terms of {current.code} v{current.version} — no deviation.</p>)}
    </div>
  );
}
