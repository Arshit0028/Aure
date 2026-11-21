import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, ClipboardCheck, Undo2 } from "lucide-react";
import { get } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { Field, Modal, Panel, StatusPill, TextArea, TextInput, fmtDate, fmtNum } from "../primitives.jsx";
import { P2P, errText, r3 } from "../../pages/purchase/p2p.js";
import "../../styles/procurement.css";

/**
 * Service PO › work completed.
 *
 * A service is not received at the gate and never goes into stock: when the supplier has done
 * the work, Purchase records how much of each line was completed, with the supplier's job sheet /
 * completion certificate number. That completion is what the vendor bill is built from (at the PO
 * rate), exactly like a goods receipt — so matching, GR/IR and payment work unchanged.
 *
 * A completion recorded by mistake can be reversed by a purchase approver while no bill uses it.
 */
const newKey = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `sc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const today = () => new Date().toISOString().slice(0, 10);

export function ServiceCompletionPanel({ po, onChanged }) {
  const { can } = useAuth();
  const toast = useToast();
  const mayRecord = can("purchase.create", "purchase.update");
  const mayReverse = can("purchase.approve", "admin.update");
  const open = ["APPROVED", "PARTIAL"].includes(po.status);
  const [rows, setRows] = useState(null);
  const [position, setPosition] = useState(null);
  const [err, setErr] = useState(null);
  const [form, setForm] = useState(null); // { qty: { lineId: string }, reference, completedOn, remarks }
  const [reversing, setReversing] = useState(null); // { grn, reason }
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState(null);
  const requestKey = useRef(newKey());

  const load = useCallback(async () => {
    try {
      const [c, p] = await Promise.all([P2P.serviceCompletions(po._id), get(`/procurement/purchase-orders/${po._id}/position`, undefined, { silent: true })]);
      setRows(c.data || []); setPosition(p.data || null); setErr(null);
    } catch (e) { setErr(errText(e)); setRows([]); }
  }, [po._id]);
  useEffect(() => { load(); }, [load, po.revision]);

  const pendingLines = (position?.lines || []).filter((l) => l.pending > 0);
  const start = () => {
    requestKey.current = newKey();
    setFormErr(null);
    setForm({ qty: Object.fromEntries(pendingLines.map((l) => [l._id, String(l.pending)])), reference: "", completedOn: today(), remarks: "" });
  };

  const lines = form ? pendingLines.map((l) => ({ line: l._id, quantity: r3(form.qty[l._id]) })).filter((l) => l.quantity > 0) : [];
  const over = form ? pendingLines.filter((l) => Number(form.qty[l._id] || 0) > l.pending + 1e-6 || Number(form.qty[l._id] || 0) < 0) : [];
  const formProblems = form ? [
    !lines.length && "Enter the completed quantity on at least one line.",
    over.length > 0 && "A quantity is more than is still pending on its line.",
    form.reference.trim().length < 2 && "Give the supplier's reference (job sheet / completion certificate).",
    !form.completedOn && "Give the completion date.",
    form.completedOn > today() && "The completion date is in the future.",
  ].filter(Boolean) : [];

  const record = async () => {
    setBusy(true); setFormErr(null);
    try {
      const r = await P2P.recordCompletion(po._id, { lines, reference: form.reference.trim(), completedOn: form.completedOn, remarks: form.remarks.trim() || undefined, requestKey: requestKey.current });
      toast.success(r.meta?.duplicate ? `${r.data.number} was already recorded.` : `${r.data.number} recorded — the work is ready to bill.`);
      setForm(null);
      await load(); onChanged?.();
    } catch (e) { setFormErr(errText(e)); requestKey.current = newKey(); }
    finally { setBusy(false); }
  };

  const reverse = async () => {
    setBusy(true); setFormErr(null);
    try {
      const r = await P2P.reverseCompletion(reversing.grn._id, reversing.reason.trim());
      toast.success(`${r.data.number} reversed.`);
      setReversing(null);
      await load(); onChanged?.();
    } catch (e) { setFormErr(errText(e)); }
    finally { setBusy(false); }
  };

  return (
    <Panel title={<span><ClipboardCheck size={15} style={{ verticalAlign: -2 }} /> Work completed</span>}
      actions={open && mayRecord && pendingLines.length > 0 ? <button className="btn btn-signal btn--sm" onClick={start}><ClipboardCheck size={14} /> Record completion</button> : null}>
      {err && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {err}</div>}
      {rows == null && !err && <p className="muted" style={{ margin: 0 }}>Loading…</p>}
      {rows && !rows.length && (
        <p className="muted" style={{ margin: 0 }}>
          {open ? "Nothing completed yet. When the supplier has done the work, record it here with their job sheet or completion certificate number — no gate entry, nothing goes into stock." : po.status === "DRAFT" || po.status === "PENDING_APPROVAL" ? "Work can be recorded once the service PO is approved." : "No work was recorded on this order."}
        </p>
      )}
      {rows && rows.length > 0 && (
        <div className="spo-done">
          {rows.map((g) => (
            <div key={g._id} className={`spo-done__row${g.status === "CANCELLED" ? " is-off" : ""}`}>
              <div className="spo-done__head">
                <span><b className="mono">{g.number}</b> · {fmtDate(g.completedOn || g.date)} · ref <b>{g.serviceReference || "—"}</b></span>
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <StatusPill value={g.status === "CANCELLED" ? "REVERSED" : "COMPLETED"} />
                  {g.status === "POSTED" && mayReverse && <button className="btn btn--ghost btn--sm" onClick={() => { setFormErr(null); setReversing({ grn: g, reason: "" }); }} aria-label={`Reverse ${g.number}`}><Undo2 size={13} /> Reverse</button>}
                </span>
              </div>
              <div className="muted">{(g.lines || []).map((l) => `${fmtNum(l.receivedQty)} × ${l.item?.sku || "service"}`).join(" · ")}{g.createdBy?.name ? ` — by ${g.createdBy.name}` : ""}</div>
              {g.remarks && <div className="muted cr-small">{g.remarks}</div>}
              {g.status === "CANCELLED" && g.cancelReason && <div className="muted cr-small">Reversed {fmtDate(g.cancelledAt)}: {g.cancelReason}</div>}
            </div>
          ))}
        </div>
      )}

      <Modal open={Boolean(form)} onClose={() => setForm(null)} title={`Record work completed on ${po.number}`}
        footer={<div className="pa-foot">
          <button className="btn" onClick={() => setForm(null)}>Cancel</button>
          <button className="btn btn-signal" disabled={busy || formProblems.length > 0} onClick={record}>{busy ? "Saving…" : "Record completion"}</button>
        </div>}>
        {form && (
          <>
            <div className="dsk-form-grid" style={{ marginTop: 0 }}>
              <Field label="Supplier's reference *" hint="Job sheet / completion certificate number"><TextInput aria-label="Supplier's reference" value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></Field>
              <Field label="Completed on *"><TextInput type="date" max={today()} value={form.completedOn} onChange={(e) => setForm({ ...form, completedOn: e.target.value })} /></Field>
            </div>
            <div className="table-wrap spo-lines">
              <table className="grid-table grid-table--stack">
                <thead><tr><th>Service</th><th className="right">Ordered</th><th className="right">Done before</th><th className="right">Pending</th><th className="right">Completed now</th></tr></thead>
                <tbody>
                  {pendingLines.map((l) => (
                    <tr key={l._id}>
                      <td data-label="Service">{l.description || l.sku}<div className="muted cr-small">{l.sku}</div></td>
                      <td data-label="Ordered" className="right cell-num">{fmtNum(l.ordered)}</td>
                      <td data-label="Done before" className="right cell-num">{fmtNum(l.accepted)}</td>
                      <td data-label="Pending" className="right cell-num">{fmtNum(l.pending)}</td>
                      <td data-label="Completed now" className="right">
                        <input className={`input num-input${over.includes(l) ? " is-invalid" : ""}`} type="number" min="0" step="any" max={l.pending} inputMode="decimal"
                          aria-label={`Completed quantity of ${l.sku}`} value={form.qty[l._id] ?? ""} onChange={(e) => setForm({ ...form, qty: { ...form.qty, [l._id]: e.target.value } })} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Field label="Remarks"><TextArea rows={2} value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} /></Field>
            {formProblems.length > 0 && <ul className="pc-issues">{formProblems.map((p) => <li key={p}>{p}</li>)}</ul>}
            {formErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {formErr}</div>}
          </>
        )}
      </Modal>

      <Modal open={Boolean(reversing)} onClose={() => setReversing(null)} title={reversing ? `Reverse ${reversing.grn.number}` : ""}
        footer={<div className="pa-foot">
          <button className="btn" onClick={() => setReversing(null)}>Back</button>
          <button className="btn btn-danger" disabled={busy || !reversing || reversing.reason.trim().length < 5} onClick={reverse}>{busy ? "Reversing…" : "Reverse completion"}</button>
        </div>}>
        {reversing && (
          <>
            <p className="muted" style={{ marginTop: 0 }}>The quantity goes back to pending on the PO. Allowed only while no vendor bill or invoice match uses this completion; once billed, correct it with a debit note on the bill.</p>
            <Field label="Why? *" hint="At least 5 characters — kept on the record and in the audit log."><TextArea rows={2} aria-label="Reason for reversal" value={reversing.reason} onChange={(e) => setReversing({ ...reversing, reason: e.target.value })} /></Field>
            {formErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {formErr}</div>}
          </>
        )}
      </Modal>
    </Panel>
  );
}

/** The Service PO terms copied onto this order when it was raised. */
export function ServiceTermsPanel({ po }) {
  const terms = [...(po.terms || [])].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  return (
    <Panel title="Service PO terms">
      {!terms.length ? (
        <p className="muted" style={{ margin: 0 }}>No Service PO terms were set up when this order was raised (Setup › Terms templates › Service purchase order).</p>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>{po.termsTitle || "Service PO terms"}{po.termsVersion ? ` · version ${po.termsVersion}` : ""} — as copied onto this order; printed on its PDF.</p>
          <ol className="spo-terms">{terms.map((t, i) => <li key={i}>{t.heading ? <b>{t.heading}. </b> : null}{t.body}</li>)}</ol>
        </>
      )}
    </Panel>
  );
}
