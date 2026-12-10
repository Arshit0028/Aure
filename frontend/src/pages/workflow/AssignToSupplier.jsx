import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, UserPlus } from "lucide-react";
import { get, post } from "../../api/client.js";
import { Modal, Field } from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/**
 * Add Selected Items to Supplier (round 111) — the requisition's ticked items approved for a supplier
 * in one go, through the existing supplier-approval step (Purchase › Suppliers › Items: the same
 * permission, one audit line per item approved).
 *
 * Before anything is saved it says, per item, what will happen with the chosen supplier: an item
 * already approved for it keeps its approval exactly as it is (nothing re-approved, nothing added
 * twice); the others are approved. The server applies the same rule, atomically per item.
 */
const approvedFor = (l, supplierId) => {
  const it = l.item || {};
  return String(it.preferredSupplier || "") === String(supplierId) || (it.approvedSuppliers || []).some((a) => String(a.supplier?._id || a.supplier) === String(supplierId));
};

export default function AssignToSupplier({ open, requisition, lines = [], onClose, onDone }) {
  const toast = useToast();
  const [suppliers, setSuppliers] = useState(null);
  const [q, setQ] = useState("");
  const [supplier, setSupplier] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  useEffect(() => {
    if (!open) return;
    setSupplier(""); setQ(""); setErr(null);
    get("/masters/suppliers", { limit: 500, isActive: true }, { silent: true })
      .then((r) => setSuppliers((r.data || []).filter((s) => s.isActive !== false)))
      .catch(() => setSuppliers([]));
  }, [open]);

  /* One row per item: two lines of the same item are one approval. */
  const items = useMemo(() => {
    const m = new Map();
    for (const l of lines) {
      const id = String(l.item?._id || l.item || "");
      if (id && !m.has(id)) m.set(id, l);
    }
    return [...m.values()];
  }, [lines]);
  const list = (suppliers || []).filter((s) => !q || `${s.code} ${s.name}`.toLowerCase().includes(q.toLowerCase()));
  const already = supplier ? items.filter((l) => approvedFor(l, supplier)) : [];
  const toAdd = supplier ? items.filter((l) => !approvedFor(l, supplier)) : [];
  const chosen = (suppliers || []).find((s) => s._id === supplier);

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const { data } = await post(`/procurement/suppliers/${supplier}/items/bulk`, { items: items.map((l) => String(l.item?._id || l.item)), requisition: requisition?._id }, { silent: true });
      const a = data?.added?.length || 0;
      const k = data?.alreadyApproved?.length || 0;
      toast.success(`${chosen?.name || "Supplier"}: ${a} item mapping${a === 1 ? "" : "s"} approved${k ? `, ${k} already mapped` : ""}.${data?.supplier?.eligible===false ? " PO blocked: "+data.supplier.reason : " Ready for ordering."}`);
      onDone?.(data);
    } catch (e) {
      setErr(e?.response?.data?.error?.message || e.message || "That did not work.");
    } finally { setBusy(false); }
  };

  return (
    <Modal open={open} onClose={busy ? undefined : onClose} width={640} title="Add selected items to a supplier"
      footer={<>
        <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn btn-signal" disabled={busy || !supplier || !items.length} onClick={save}>
          <UserPlus size={14} /> {busy ? "Saving…" : toAdd.length ? `Approve ${toAdd.length} item${toAdd.length === 1 ? "" : "s"} for ${chosen?.name || "the supplier"}` : "Nothing new — confirm"}
        </button>
      </>}>
      <p className="muted" style={{ marginTop: 0 }}>
        The {items.length} ticked item{items.length === 1 ? "" : "s"} are approved for the supplier through the usual supplier approval
        (recorded per item). Items it is already approved for keep their approval as it is.
      </p>
      <Field label="Find the supplier">
        <input className="input" aria-label="Find the supplier" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Code or name" />
      </Field>
      <Field label="Supplier *">
        <select className="select" aria-label="Supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)}>
          <option value="">{suppliers ? "Choose…" : "Loading…"}</option>
          {list.map((s) => <option key={s._id} value={s._id}>{s.code} — {s.name}{s.registrationStatus && s.registrationStatus!=="APPROVED" ? ` · Registration ${s.registrationStatus}` : ""}</option>)}
        </select>
      </Field>
      {supplier && (
        <ul className="pr-assign-list" aria-label="What happens to each item">
          {toAdd.map((l) => (
            <li key={`a-${l._id}`}><span><b className="mono">{l.item?.sku}</b> {l.item?.name || l.description}</span><span className="s-chip s-chip--sm s-chip--warn">will be approved</span></li>
          ))}
          {already.map((l) => (
            <li key={`k-${l._id}`}><span><b className="mono">{l.item?.sku}</b> {l.item?.name || l.description}</span><span className="s-chip s-chip--sm s-chip--good"><CheckCircle2 size={11} /> already approved — kept</span></li>
          ))}
        </ul>
      )}
      {err && <div className="dsk-error" role="alert" style={{ marginTop: 10 }}><CircleAlert size={15} /> {err}</div>}
    </Modal>
  );
}
