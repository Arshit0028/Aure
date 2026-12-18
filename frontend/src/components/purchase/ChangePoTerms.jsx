import { useState } from "react";
import { Modal } from "../primitives.jsx";
import { post } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";

export function SavedPoTerms({ po }) {
  if (!po.terms?.length) return <p>No saved clauses. Check the draft PDF for default terms.</p>;
  return <details style={{ overflowWrap: "anywhere" }}>
    <summary style={{ cursor: "pointer" }}>
      {po.termsTitle || "Saved terms"}{po.termsVersion ? " · v" + po.termsVersion : ""} · {po.terms.length} clauses
    </summary>
    <ol>{po.terms.map((clause, i) => <li key={i} style={{ whiteSpace: "pre-wrap" }}>
      {clause.heading && <strong>{clause.heading} </strong>}{clause.body}
    </li>)}</ol>
  </details>;
}

export default function ChangePoTerms({ po, onClose, onSaved }) {
  const kind = po.poType === "SERVICE" ? "SERVICE_PURCHASE_ORDER" : "PURCHASE_ORDER";
  const pending = po.status === "PENDING_APPROVAL";
  const { data, loading, error, reload } = useResource(`/settings/terms?module=${kind}`);
  const choices = (Array.isArray(data) ? data : []).filter(t =>
    t.isActive !== false && (t._id !== po.termsTemplate || t.version !== po.termsVersion));
  const [clearDays, setClearDays] = useState(false);
  if (clearDays && po.termsTemplate && po.termsVersion && po.terms?.length) {
    choices.unshift({_id:po.termsTemplate, version:po.termsVersion, title:"Keep current clauses", code:"",
      clauses:po.terms.map(t => ({heading:t.heading, text:t.body}))});
  }
  const [selection, select] = useState("");
  const [confirmed, confirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const template = choices.find(t => t._id + ":" + t.version === selection);
  async function save() {
    if (!template || !confirmed || saving) return;
    setSaving(true);
    setFailure("");
    try {
      await post(`/purchase/orders/${po._id}/terms`, {
        clearPaymentDays: clearDays, termsTemplate: template._id, termsVersion: template.version,
        expectedUpdatedAt: po.updatedAt, expectedRequest: po.approval?.requestId || null
      }, { silent: true });
      await onSaved();
    } catch (err) {
      setFailure(err.message || "Could not save the terms. Refresh the order and try again.");
      setSaving(false);
    }
  }
  return <Modal open title="Change T&C template" width={660} onClose={saving ? undefined : onClose}
    footer={<>
      <button className="btn" disabled={saving} onClick={onClose}>Cancel</button>
      <button className="btn btn-signal" disabled={saving || !template || !confirmed} onClick={save}>
        {saving ? "Saving…" : pending ? "Save and restart approval" : "Save terms"}
      </button>
    </>}>
    <div style={{display:"grid", gridTemplateColumns:"minmax(0, 1fr)", gap:14, overflowWrap:"anywhere"}}>
      <strong>Current terms on {po.number}</strong>
      <SavedPoTerms po={po} />
      {pending && <div style={{padding:12, borderRadius:12, background:"rgba(220,145,18,.12)"}}>
        Only the requester or an approval admin can replace pending terms. Saving cancels the current request and restarts approval at step one.
      </div>}
      {po.paymentTermDays != null && <label>
        <input type="checkbox" checked={clearDays} disabled={saving} onChange={e => {
          setClearDays(e.target.checked); select(""); confirm(false);
        }} /> Remove the separate payment period ({po.paymentTermDays} days) from this PO. Payment clauses in the template stay intact.
      </label>}
      {loading ? "Loading templates…" : error ? <div role="alert">Could not load templates. <button className="btn" onClick={() => reload()}>Retry</button></div>
        : !choices.length ? "No other active template or newer version is available."
        : <label style={{display:"grid", gap:6}}>Replacement template
          <select className="input" style={{width:"100%", minWidth:0}} disabled={saving} value={selection}
            onChange={e => { select(e.target.value); confirm(false); setFailure(""); }}>
            <option value="">Choose a template…</option>
            {choices.map(t => <option key={t._id} value={t._id + ":" + t.version}>{t.title} · {t.code} v{t.version}</option>)}
          </select>
        </label>}
      {template && <>
        <section style={{border:"1px solid var(--line, #ccd2dc)", borderRadius:14, padding:16, lineHeight:1.55}}>
          <strong>{template.title} · v{template.version}</strong>
          {(po.paymentTerms || (!clearDays && !!po.paymentTermDays) || po.deliveryTerms) && <p>
            <b>Also printed separately, unchanged</b><br />
            {(po.paymentTerms || (!clearDays && !!po.paymentTermDays)) && <>Payment · {po.paymentTerms} {!clearDays && po.paymentTermDays ? po.paymentTermDays + " days" : ""}<br /></>}
            {po.deliveryTerms && <>Delivery · {po.deliveryTerms}</>}
          </p>}
          <ol style={{paddingLeft:20, marginBottom:0}}>{template.clauses.map((c,i) =>
            <li key={i} style={{whiteSpace:"pre-wrap", marginTop:8}}>{c.heading && <strong>{c.heading} </strong>}{c.text}</li>)}</ol>
        </section>
        <label style={{display:"flex", gap:8, alignItems:"center"}}>
          <input type="checkbox" checked={confirmed} disabled={saving} onChange={e => confirm(e.target.checked)} />
          I reviewed the replacement clauses for this PO PDF.
        </label>
      </>}
      {failure && <div role="alert">{failure}</div>}
    </div>
  </Modal>;
}
