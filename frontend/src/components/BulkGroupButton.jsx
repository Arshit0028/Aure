import { useEffect, useState } from "react";
import { Layers, CircleAlert } from "lucide-react";
import { get, post } from "../api/client.js";
import { Modal, Field } from "./primitives.jsx";
import "../styles/procurement.css";

/**
 * Item master › "Set group": files many items into a material group in one go —
 * by default the ones with no group yet, optionally only those whose code,
 * description or category contains some text ("MCCB", "thimble"). The count is
 * shown before anything changes. Item codes stay as they are (they are already
 * on stock ledger rows and documents); nothing is deleted, products are never
 * touched, and the server audits the count and the scope.
 */
export default function BulkGroupButton({ from: fromTab, onDone }) {
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState([]);
  const [ungrouped, setUngrouped] = useState(0);
  const [f, setF] = useState({ group: "", from: "none", q: "" });
  const [count, setCount] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(null);

  useEffect(() => {
    if (!open) return;
    setErr(null); setDone(null); setCount(null);
    setF((x) => ({ ...x, from: fromTab && fromTab !== "" ? fromTab : "none", group: "" }));
    get("/masters/material-groups/summary", undefined, { silent: true })
      .then((r) => { setGroups(r.data?.groups || []); setUngrouped(r.data?.ungrouped || 0); })
      .catch(() => {});
  }, [open, fromTab]);

  /* How many would move — asked again as the choices change. */
  useEffect(() => {
    if (!open || !f.group || done) { setCount(null); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      post("/masters/items/bulk-group", { materialGroup: f.group, from: f.from, q: f.q || undefined }, { silent: true })
        .then((r) => { if (live) { setCount(r.data?.matched ?? 0); setErr(null); } })
        .catch((e) => { if (live) { setCount(null); setErr(e?.response?.data?.error?.message || e?.message); } });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [open, f.group, f.from, f.q, done]);

  const target = groups.find((x) => x._id === f.group);
  const apply = async () => {
    setBusy(true); setErr(null);
    try {
      const { data } = await post("/masters/items/bulk-group", { materialGroup: f.group, from: f.from, q: f.q || undefined, apply: true }, { silent: true });
      setDone(`${data.updated} item${data.updated === 1 ? "" : "s"} now in ${data.group.code} — ${data.group.name}. Their codes are unchanged.`);
      onDone?.();
    } catch (e) { setErr(e?.response?.data?.error?.message || e?.message || "That did not work."); } finally { setBusy(false); }
  };

  return (
    <>
      <button className="btn" onClick={() => setOpen(true)} title="Put many items into a material group at once"><Layers size={14} /> Set group</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Put items into a material group"
        footer={<>
          <button className="btn" onClick={() => setOpen(false)}>{done ? "Close" : "Cancel"}</button>
          {!done && <button className="btn btn-signal" disabled={busy || !f.group || !count} onClick={apply}>
            {busy ? "Applying…" : count ? `Move ${count} item${count === 1 ? "" : "s"}` : "Move"}
          </button>}
        </>}>
        <p className="muted" style={{ marginTop: 0 }}>Only the group changes. Item codes, stock and history stay as they are, and nothing is deleted.</p>
        <Field label="Which items">
          <select className="select" aria-label="Which items" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
            <option value="none">With no group ({ungrouped})</option>
            {groups.map((x) => <option key={x._id} value={x._id}>Now in {x.code} — {x.name} ({x.items})</option>)}
          </select>
        </Field>
        <Field label="Only those containing (optional)" hint="In the code, description or category — e.g. MCCB, thimble, Schneider. Leave empty for all of them.">
          <input className="input" aria-label="Only those containing" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
        </Field>
        <Field label="Put them in *">
          <select className="select" aria-label="Put them in" value={f.group} onChange={(e) => setF({ ...f, group: e.target.value })}>
            <option value="">Choose…</option>
            {groups.filter((x) => x._id !== f.from).map((x) => <option key={x._id} value={x._id}>{x.code} — {x.name}</option>)}
          </select>
        </Field>
        {target && count != null && !done && (
          <p className="muted cr-small" role="status">{count} item{count === 1 ? "" : "s"} would move to {target.code} — {target.name}.</p>
        )}
        {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
        {done && <div className="banner tone-ok" role="status">{done}</div>}
      </Modal>
    </>
  );
}
