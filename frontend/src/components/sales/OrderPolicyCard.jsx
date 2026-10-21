import { useEffect, useState } from "react";
import { ordersApi } from "../../api/salesApi.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useCan, ErrorNote, dayTime } from "./primitives.jsx";

/**
 * The company's rules for confirming a sales order, said plainly on the order list. An order is
 * always saved without documents; these decide what has to be on it before it is confirmed.
 * An administrator (or the sales admin) can change them — with a reason, logged.
 */
export default function OrderPolicyCard() {
  const { can: canAdmin } = useAuth();
  const can = useCan();
  const mayChange = canAdmin("admin.update") || can("sales.admin");
  const [policy, setPolicy] = useState(null);
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => { ordersApi.policy().then((r) => setPolicy(r.data)).catch(() => {}); }, []);
  if (!policy) return null;

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { const r = await ordersApi.savePolicy(edit); setPolicy(r.data); setEdit(null); setError(null); }
    catch (err) { setError(err); } finally { setBusy(false); }
  };

  return (
    <div className="s-policy" role="note">
      <div className="s-policy__text">
        <strong>Confirming an order:</strong>{" "}
        {policy.requireCommitmentToConfirm ? "the customer's PO or LOI must be on file" : "no customer document needed"}
        {" · "}
        {policy.requireApprovalToConfirm ? "orders an approval policy covers must be approved first" : "no approval step before confirming"}.
        {" "}Orders are saved without documents and show “pending documents” until one is attached.
        {policy.overriddenByServer && <span className="s-muted"> (The PO rule is switched off on the server for now.)</span>}
        {policy.updatedBy && <span className="s-muted"> Last changed by {policy.updatedBy}, {dayTime(policy.updatedAt)}{policy.note ? ` — ${policy.note}` : ""}.</span>}
      </div>
      {mayChange && !edit && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEdit({ requireCommitmentToConfirm: policy.requireCommitmentToConfirm, requireApprovalToConfirm: policy.requireApprovalToConfirm, note: "" })}>Change</button>
      )}
      {edit && (
        <form className="s-policy__form" onSubmit={save}>
          <ErrorNote error={error} />
          <label className="s-check"><input type="checkbox" checked={edit.requireCommitmentToConfirm} onChange={(e) => setEdit({ ...edit, requireCommitmentToConfirm: e.target.checked })} /> Customer PO or LOI required to confirm</label>
          <label className="s-check"><input type="checkbox" checked={edit.requireApprovalToConfirm} onChange={(e) => setEdit({ ...edit, requireApprovalToConfirm: e.target.checked })} /> Approval required to confirm (for orders an approval policy covers)</label>
          <input className="s-input" value={edit.note} onChange={(e) => setEdit({ ...edit, note: e.target.value })} placeholder="Why it is changing (kept in the audit log)" required minLength={5} maxLength={300} />
          <div className="s-policy__actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setEdit(null); setError(null); }}>Cancel</button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={busy || edit.note.trim().length < 5}>{busy ? "Saving…" : "Save policy"}</button>
          </div>
        </form>
      )}
    </div>
  );
}
