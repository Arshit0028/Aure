import { useEffect, useState } from "react";
import { ArrowRight, CircleAlert, Ruler } from "lucide-react";
import { get, post } from "../api/client.js";
import { Modal, Field, TextArea, fmtNum } from "./primitives.jsx";
import "../styles/unit-change.css";

/**
 * Change an item's unit everywhere it is used (round 112).
 *
 * Opened by the Item Master and Product Master forms when the unit is changed on an item. Shows
 * where the item is used — requisitions, enquiries, orders, stock, BOMs, sales documents … — then
 * changes the item and every one of those lines in one go. Quantities stay as they are: this
 * corrects the unit's name, it does not convert (12 NOS becomes 12 KG).
 */
export default function UnitChangeDialog({ open, itemId, toUom, onCancel, onDone }) {
  const [pv, setPv] = useState(null);
  const [err, setErr] = useState(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !itemId || !toUom) return;
    setPv(null); setErr(null); setNote("");
    get(`/masters/items/${itemId}/unit-change`, { to: toUom }, { silent: true })
      .then((r) => setPv(r.data))
      .catch((e) => setErr(e?.response?.data?.error?.message || e.message || "Could not read where the item is used."));
  }, [open, itemId, toUom]);

  const apply = async () => {
    setBusy(true); setErr(null);
    try {
      const { data } = await post(`/masters/items/${itemId}/unit-change`, { uom: toUom, note }, { silent: true });
      onDone?.(data);
    } catch (e) {
      setErr(e?.response?.data?.error?.message || e.message || "The unit was not changed.");
    } finally { setBusy(false); }
  };

  const from = pv?.from?.code || "—";
  const to = pv?.to?.code || "—";
  const used = (pv?.usage || []).filter((u) => u.lines > 0);
  return (
    <div className="uc-layer">
      <Modal open={open} onClose={busy ? undefined : onCancel} width={720} title={pv ? `Change the unit of ${pv.item.sku}` : "Change the unit"}
        footer={<>
          <button className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn btn-signal" onClick={apply} disabled={busy || !pv || Boolean(pv.blocked)}>
            <Ruler size={14} /> {busy ? "Changing…" : used.length ? `Change to ${to} everywhere` : `Change to ${to}`}
          </button>
        </>}>
        {!pv && !err && <p className="muted">Looking up where the item is used…</p>}
        {pv && (
          <>
            <div className="uc-head">
              <span className="uc-unit">{from}</span><ArrowRight size={16} aria-hidden /><span className="uc-unit uc-unit--to">{to}</span>
              <span className="muted">{pv.item.name}</span>
            </div>
            <p className="uc-intro">
              {used.length
                ? <>Every line of this item in <b>{from}</b> becomes <b>{to}</b> — on {pv.totals.documents} document{pv.totals.documents === 1 ? "" : "s"}, {pv.totals.lines} line{pv.totals.lines === 1 ? "" : "s"}, and on the item itself. </>
                : <>The item is not on any document yet — only the item changes. </>}
                Quantities stay exactly as they are: this corrects the unit, it does not convert (e.g. 12 {from} becomes 12 {to}).
            </p>
            {used.length > 0 && (
              <div className="table-wrap">
                <table className="grid-table uc-table" aria-label="Where the item is used">
                  <thead><tr><th>Document</th><th className="right">Documents</th><th className="right">Lines</th><th>For example</th></tr></thead>
                  <tbody>
                    {used.map((u) => (
                      <tr key={u.key}>
                        <td>{u.label}</td>
                        <td className="right cell-num">{u.documents}</td>
                        <td className="right cell-num">{u.lines}</td>
                        <td className="mono uc-nums">{u.numbers.join(", ")}{u.more ? ` +${u.more} more` : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted uc-stock">Stock on hand: <b>{fmtNum(pv.stockOnHand)} {to}</b> after the change (the quantity is not converted).</p>
            {(pv.warnings || []).map((w) => <div key={w} className="banner warn uc-note"><CircleAlert size={14} /> {w}</div>)}
            {pv.blocked && <div className="banner alert uc-note" role="alert"><CircleAlert size={14} /> {pv.blocked}</div>}
            {!pv.blocked && (
              <Field label="Why (kept with the change in the audit trail)">
                <TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. created in NOS by mistake — bought and stocked by weight" />
              </Field>
            )}
          </>
        )}
        {err && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {err}</div>}
      </Modal>
    </div>
  );
}
