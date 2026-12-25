import { useEffect, useMemo, useState } from "react";
import { CircleAlert, Plus, Trash2 } from "lucide-react";
import { Modal, Field, TextInput, fmtMoney } from "../primitives.jsx";
import ItemPicker from "../ItemPicker.jsx";
import { P2P, errText, idOf } from "../../pages/purchase/p2p.js";

const mkRow = () => ({
  key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  item: null,
  quantity: "",
  rate: "",
  discountPct: "",
  description: "",
  catalogueNo: "",
});

/**
 * Adds one or more supplier-approved items to a Purchase Order while in DRAFT state.
 * Tax is computed from the Item Master via the server preview and enforced again on save.
 */
export default function AddDraftPoLinesModal({ po, onClose, onSaved }) {
  const [rows, setRows] = useState([mkRow()]);
  const [preview, setPreview] = useState(null);
  const [previewErr, setPreviewErr] = useState("");
  const [saveErr, setSaveErr] = useState("");
  const [busy, setBusy] = useState(false);

  const service = po?.poType === "SERVICE";
  const supplierObj = po?.supplier?._id ? po.supplier : (po?.supplier ? { _id: po.supplier, name: "Supplier" } : null);
  const existingItemIds = useMemo(() => (po?.lines || []).map((l) => idOf(l.item)).filter(Boolean), [po]);

  const setRow = (key, patch) => setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const removeRow = (key) => setRows((list) => (list.length > 1 ? list.filter((r) => r.key !== key) : [mkRow()]));

  const readyLines = useMemo(() => rows
    .filter((r) => r.item && Number(r.quantity) > 0 && Number(r.rate) > 0)
    .map((r) => ({
      item: r.item._id,
      quantity: Number(r.quantity),
      rate: Number(r.rate),
      discountPct: Number(r.discountPct || 0),
      description: r.description?.trim() || r.item.name,
      catalogueNo: r.catalogueNo?.trim() || r.item.catalogueNo || undefined,
    })), [rows]);

  useEffect(() => {
    if (!readyLines.length || !supplierObj?._id) {
      setPreview(null);
      setPreviewErr("");
      return undefined;
    }
    let active = true;
    const t = setTimeout(() => {
      P2P.taxPreview({
        supplier: supplierObj._id,
        warehouse: idOf(po?.warehouse) || undefined,
        lines: readyLines,
      })
        .then((r) => { if (active) { setPreview(r.data); setPreviewErr(""); } })
        .catch((e) => { if (active) { setPreview(null); setPreviewErr(errText(e)); } });
    }, 250);
    return () => { active = false; clearTimeout(t); };
  }, [readyLines, supplierObj?._id, po?.warehouse]);

  const incomplete = rows.some((r) => r.item && (!(Number(r.quantity) > 0) || !(Number(r.rate) > 0)));
  const canSave = !busy && readyLines.length > 0 && !incomplete && !previewErr;

  const save = async () => {
    setBusy(true);
    setSaveErr("");
    try {
      await P2P.addDraftPoLines(po._id, { lines: readyLines });
      await onSaved?.(readyLines.length);
    } catch (e) {
      setSaveErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Add items to draft ${po.number}`}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn btn-signal" disabled={!canSave} onClick={save}>
            {busy ? "Adding…" : `Add ${readyLines.length || ""} item${readyLines.length === 1 ? "" : "s"} to draft PO`}
          </button>
        </>
      }
    >
      <p className="hint" style={{ marginTop: 0 }}>
        Only items approved for <strong>{supplierObj?.name || "this supplier"}</strong> can be added. GST and order totals are recalculated automatically from the Item Master.
      </p>

      <div className="stack" style={{ gap: 12 }}>
        {rows.map((r, idx) => {
          const pickedIds = rows.filter((x) => x.key !== r.key && x.item).map((x) => x.item._id);
          const exclude = [...existingItemIds, ...pickedIds];
          const netLine = (Number(r.quantity) || 0) * (Number(r.rate) || 0) * (1 - (Number(r.discountPct) || 0) / 100);
          return (
            <div key={r.key} style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 12, background: "var(--surface-2, #fafafa)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <strong style={{ fontSize: 12 }}>New item #{idx + 1}</strong>
                {rows.length > 1 && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => removeRow(r.key)} title="Remove row">
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              <Field label={service ? "Service item *" : "Item *"}>
                <ItemPicker
                  value={r.item}
                  supplier={supplierObj}
                  itemType={service ? "SERVICE" : null}
                  exclude={exclude}
                  autoFocus={idx === rows.length - 1}
                  onChange={(item) => setRow(r.key, {
                    item,
                    rate: item?.mapping?.lastRate ?? item?.lastPurchaseRate ?? r.rate,
                    description: item?.name || "",
                    catalogueNo: item?.catalogueNo || "",
                  })}
                />
              </Field>
              <div className="field-row" style={{ marginTop: 8 }}>
                <Field label={`Quantity${r.item?.uom?.code ? ` (${r.item.uom.code})` : ""} *`}>
                  <TextInput
                    type="number"
                    min="0"
                    step="any"
                    value={r.quantity}
                    onChange={(e) => setRow(r.key, { quantity: e.target.value })}
                    placeholder="0"
                  />
                </Field>
                <Field label="Rate (₹) *">
                  <TextInput
                    type="number"
                    min="0"
                    step="any"
                    value={r.rate}
                    onChange={(e) => setRow(r.key, { rate: e.target.value })}
                    placeholder="0.00"
                  />
                </Field>
                <Field label="Discount %">
                  <TextInput
                    type="number"
                    min="0"
                    max="100"
                    step="any"
                    value={r.discountPct}
                    onChange={(e) => setRow(r.key, { discountPct: e.target.value })}
                    placeholder="0"
                  />
                </Field>
              </div>
              <div className="field-row" style={{ marginTop: 8 }}>
                <Field label="CAT No. (optional)">
                  <TextInput value={r.catalogueNo} onChange={(e) => setRow(r.key, { catalogueNo: e.target.value })} placeholder="Catalogue reference" />
                </Field>
                <Field label="Line net (excl. GST)">
                  <div className="cell-num" style={{ padding: "8px 0", fontWeight: 600 }}>{fmtMoney(netLine)}</div>
                </Field>
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ marginTop: 10 }}>
        <button type="button" className="btn btn-sm" onClick={() => setRows((list) => [...list, mkRow()])}>
          <Plus size={13} /> Add another item
        </button>
      </div>

      {preview && (
        <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: "var(--surface-2, #f8fafc)", border: "1px solid var(--line)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
            <span className="muted">Added taxable + GST ({preview.supplyType === "INTRA" ? "CGST+SGST" : "IGST"})</span>
            <strong className="cell-num">{fmtMoney(preview.subTotal)} + {fmtMoney(preview.taxTotal)} = {fmtMoney(preview.subTotal + preview.taxTotal)}</strong>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginTop: 4 }}>
            <span className="muted">Estimated new PO total</span>
            <strong className="cell-num">{fmtMoney(Number(po.grandTotal || 0) + Number(preview.subTotal || 0) + Number(preview.taxTotal || 0))}</strong>
          </div>
        </div>
      )}

      {previewErr && <div className="pc-inline-err" role="alert" style={{ marginTop: 10 }}><CircleAlert size={15} /> {previewErr}</div>}
      {saveErr && <div className="pc-inline-err" role="alert" style={{ marginTop: 10 }}><CircleAlert size={15} /> {saveErr}</div>}
    </Modal>
  );
}
