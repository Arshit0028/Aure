import { useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, Info, Layers, Trash2 } from "lucide-react";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import { Modal, Skeleton } from "./primitives.jsx";

/**
 * Delete a sales order with its work orders (round 121) — for an order punched by mistake or twice.
 *
 * First the preview (GET /panel-orders/orders/:id/removal): the work orders, purchase and store
 * requisitions it cancels, the BOMs it keeps (and which other orders are built to them), and
 * everything that stops it — material issued, panels made, a PO raised, a challan, an invoice —
 * each named for whoever settles it. Then the reason and the order number, typed, to delete.
 * Nothing is hard-deleted: the order is cancelled and archived, the rest cancelled; all of it audited.
 */
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";

export default function OrderRemovalModal({ open, onClose, orderId, onDone }) {
  const toast = useToast();
  const [plan, setPlan] = useState(null);
  const [err, setErr] = useState(null);
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPlan(null); setErr(null); setReason(""); setTyped("");
    api.get(`/panel-orders/orders/${orderId}/removal`, { timeout: 120000 })
      .then((res) => setPlan(res.data?.data ?? res.data))
      .catch((e) => setErr(e?.response?.status === 403 ? "Deleting an order needs both Sales (cancel orders) and Production (cancel work orders) rights." : msg(e)));
  }, [open, orderId]);

  const ready = plan?.canDelete && reason.trim().length >= 10 && typed.trim().toUpperCase() === plan.order.number.toUpperCase();
  const remove = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/panel-orders/orders/${orderId}/remove`, { confirm: typed.trim(), reason: reason.trim() }, { timeout: 600000 });
      const out = res.data?.data ?? res.data;
      toast.success(`${out.order} deleted — ${out.done.workOrders.length} work order(s), ${out.done.requisitions.length} purchase requisition(s) cancelled; ${out.kept.boms.length} BOM(s) kept.`);
      onDone?.(out);
    } catch (e) { toast.error(msg(e)); setErr(msg(e)); }
    finally { setBusy(false); }
  };

  const s = plan?.summary;
  return (
    <Modal open={open} onClose={onClose} width={640} title={plan ? `Delete ${plan.order.number}?` : "Delete the order?"}
      footer={<>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Keep the order</button>
        <button type="button" className="btn btn-danger" disabled={!ready || busy} onClick={remove}><Trash2 size={14} /> {busy ? "Deleting…" : "Delete order and work orders"}</button>
      </>}>
      {!plan && !err && <Skeleton height={140} />}
      {err && <div className="banner danger" role="alert"><CircleAlert size={14} /> {err}</div>}
      {plan && (
        <div className="orm">
          <p className="orm-lead">{plan.order.customer ? `${plan.order.customer} · ` : ""}{plan.order.lines} line(s). This cannot be undone from the screen: the order is cancelled and archived, and the rest below is cancelled. Everything stays in the audit trail.</p>
          <ul className="orm-list">
            <li><CheckCircle2 size={15} aria-hidden="true" /><span><b>{s.workOrders}</b> work order(s) cancelled{plan.workOrders.length ? ` (${plan.workOrders.filter((w) => !w.cancelled).slice(0, 1).map((w) => w.number)[0] || ""}${s.workOrders > 1 ? ` … ${plan.workOrders.filter((w) => !w.cancelled).slice(-1)[0]?.number}` : ""})` : ""}, their stock reservations released{s.workOrdersAlreadyCancelled ? `; ${s.workOrdersAlreadyCancelled} already cancelled` : ""}.</span></li>
            <li><CheckCircle2 size={15} aria-hidden="true" /><span><b>{s.requisitions}</b> purchase requisition(s) and <b>{s.storeRequisitions}</b> store requisition(s) cancelled.</span></li>
            <li className="orm-keep"><Layers size={15} aria-hidden="true" /><span><b>{s.boms}</b> BOM(s) kept — a BOM belongs to the panel, not the order.{s.bomsUsedElsewhere ? ` ${s.bomsUsedElsewhere} of them are used by ${[...new Set(plan.boms.flatMap((b) => b.usedBy))].join(", ")}.` : ""}</span></li>
            <li><Info size={15} aria-hidden="true" /><span>The quotation, proforma and any receipts against the order are let go, as when an order is cancelled.</span></li>
          </ul>
          {!plan.canDelete ? (
            <div className="banner danger orm-block" role="alert"><CircleAlert size={14} />
              <div><b>It cannot be deleted yet — {plan.blockers.length} thing(s) to settle first:</b>
                <ul>{plan.blockers.slice(0, 20).map((b, i) => <li key={i}>{b}</li>)}{plan.blockers.length > 20 && <li>… and {plan.blockers.length - 20} more</li>}</ul>
              </div>
            </div>
          ) : (
            <div className="orm-form">
              <label className="field"><span>Why it is deleted (kept in the audit trail)</span>
                <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={`e.g. Punched twice by mistake`} />
              </label>
              <label className="field"><span>Type <b>{plan.order.number}</b> to confirm</span>
                <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
              </label>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
