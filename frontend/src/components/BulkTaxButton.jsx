import { useEffect, useState } from "react";
import { Percent, CircleAlert } from "lucide-react";
import { get, post } from "../api/client.js";
import { Modal, Field } from "./primitives.jsx";
import "../styles/procurement.css";

/**
 * Item master › "Set GST": applies one Tax master (GST rate) to the items of a
 * material group — by default only those with no GST yet, so a rate set by
 * hand on one item is kept. Optionally sets the HSN code too. The server
 * records the change, the count and the scope in the audit log.
 *
 * Purchase orders take GST from the Item Master, so items without it cannot
 * be ordered; this is how a whole group is put right in one step.
 */
export default function BulkTaxButton({ group, onDone }) {
  const [open, setOpen] = useState(false);
  const [taxes, setTaxes] = useState([]);
  const [groups, setGroups] = useState([]);
  const [f, setF] = useState({ tax: "", group: "", onlyUnset: true, hsnSac: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);

  useEffect(() => {
    if (!open) return;
    setErr(null); setDone(null);
    setF((x) => ({ ...x, group: group || x.group }));
    get("/masters/taxes", { limit: 200 }, { silent: true }).then((r) => setTaxes(r.data || [])).catch(() => {});
    get("/masters/material-groups/summary", undefined, { silent: true }).then((r) => setGroups(r.data?.groups || [])).catch(() => {});
  }, [open, group]);

  const g = groups.find((x) => x._id === f.group);
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const { data } = await post("/masters/items/bulk-tax", { tax: f.tax, materialGroup: f.group, onlyUnset: f.onlyUnset, hsnSac: f.hsnSac || undefined }, { silent: true });
      setDone(`${data.updated} item${data.updated === 1 ? "" : "s"} now carry ${data.tax.name || data.tax.code} (${data.tax.rate}%).`);
      onDone?.();
    } catch (e) { setErr(e?.response?.data?.error?.message || e?.message || "That did not work."); } finally { setBusy(false); }
  };

  return (
    <>
      <button className="btn" onClick={() => setOpen(true)} title="Set the GST rate on a whole material group"><Percent size={14} /> Set GST</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Set GST on a material group"
        footer={<>
          <button className="btn" onClick={() => setOpen(false)}>{done ? "Close" : "Cancel"}</button>
          {!done && <button className="btn btn-signal" disabled={busy || !f.tax || !f.group} onClick={save}>{busy ? "Applying…" : "Apply"}</button>}
        </>}>
        <p className="muted" style={{ marginTop: 0 }}>Purchase orders take GST from the Item Master. Items without it cannot be ordered.</p>
        <Field label="Material group *">
          <select className="select" aria-label="Material group" value={f.group} onChange={(e) => setF({ ...f, group: e.target.value })}>
            <option value="">Choose…</option>
            {groups.map((x) => <option key={x._id} value={x._id}>{x.code} — {x.name} ({x.items} items)</option>)}
          </select>
        </Field>
        <Field label="GST rate (Tax master) *" hint={taxes.length ? undefined : "No tax masters yet — create them under Admin › Taxes."}>
          <select className="select" aria-label="GST rate" value={f.tax} onChange={(e) => setF({ ...f, tax: e.target.value })}>
            <option value="">Choose…</option>
            {taxes.map((t) => <option key={t._id} value={t._id}>{t.name || t.code} — {t.rate}%</option>)}
          </select>
        </Field>
        <Field label="HSN code (optional)" hint="Set on the same items, when the whole group shares one HSN.">
          <input className="input" value={f.hsnSac} onChange={(e) => setF({ ...f, hsnSac: e.target.value })} />
        </Field>
        <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 36 }}>
          <input type="checkbox" checked={f.onlyUnset} onChange={(e) => setF({ ...f, onlyUnset: e.target.checked })} />
          Only items with no GST yet (keep rates already set)
        </label>
        {g && <p className="muted cr-small">{g.code} — {g.name}: {g.items} items in the group.</p>}
        {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
        {done && <div className="banner tone-ok" role="status">{done}</div>}
      </Modal>
    </>
  );
}
