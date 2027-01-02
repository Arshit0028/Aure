import { useState } from "react";
import { Link } from "react-router-dom";
import { useResource } from "../api/hooks.js";
import { attachEngineering } from "../api/workflowApi.js";
import { useToast } from "../context/ToastContext.jsx";

export default function ApprovedBomPicker({ id, onChanged }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const toast = useToast();
  const { data, loading, error, reload } = useResource(open ? `/workflow/work-orders/${id}/approved-boms` : null);
  const bom = data?.choices?.find(b => b.id === selected);
  async function attach() {
    if (!bom || busy || saved) return;
    setBusy(true);
    try {
      await attachEngineering(id, { bomId: bom.id });
      setSaved(true);
      toast.success(`${bom.number} v${bom.version} attached`);
      onChanged();
    } catch (err) {
      toast.error(err.message || "Could not attach this BOM.");
      setSelected("");
      reload();
    } finally {
      setBusy(false);
    }
  }
  if (saved) return <p role="status">BOM attached. Refreshing requirements…</p>;
  return <div style={{ marginBottom: 12 }}>
    <button type="button" className="btn btn--sm" aria-expanded={open} disabled={busy}
      onClick={() => { setOpen(!open); setSelected(""); }}>Attach approved BOM</button>
    {open && (loading ? <p role="status">Checking approved versions…</p> :
      error ? <p role="alert">Could not load BOMs. <button type="button" onClick={reload}>Retry</button></p> :
      data?.locked ? <p>A BOM is already attached or pending approval.</p> :
      data?.product && <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
        <strong>{data.product.name} · {data.product.sku}</strong>
        {data.mismatch ? <p role="alert">The sales order requires 630 kVA, 11/0.800 kV inverter duty. Correct the linked product before creating or attaching a manufacturing BOM.</p> :
          data.choices.length ? <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <select className="input" style={{ width: "auto", maxWidth: "100%" }} aria-label="Approved BOM revision"
              value={selected} disabled={busy} onChange={e => setSelected(e.target.value)}>
              <option value="">Choose approved revision</option>
              {data.choices.map(b => <option key={b.id} value={b.id}>{b.number} · v{b.version} · {b.count} materials · {b.scope}</option>)}
            </select>
            {bom && <Link to={`/production/boms/${bom.id}`} target="_blank" rel="noopener noreferrer">Review materials</Link>}
            <button type="button" className="btn btn--primary btn--sm" disabled={!bom || busy} onClick={attach}>
              {busy ? "Attaching…" : "Attach to work order"}
            </button>
          </div> : <span>No eligible approved manufacturing BOM for this product.</span>}
        {data.draft?.error && <p role="alert">{data.draft.error}</p>}
        {data.draft?.components && <details>
          <summary>Design draft · {data.draft.components.length} Item Master candidates</summary>
          <p>{data.draft.notes}</p>
          <ul style={{ maxHeight: 220, overflow: "auto" }}>{data.draft.components.map(c =>
            <li key={c.item}>{c.sku} · {c.name} ({c.unit})</li>)}</ul>
        </details>}
        {!busy && !data.mismatch && !data.draft?.error && <Link to="/production/boms/new"
          state={{ product: data.product, workOrderTemplate: data.draft }}>Create BOM from Item Master</Link>}
      </div>)}
  </div>;
}
