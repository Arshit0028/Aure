import { useEffect, useState } from "react";
import { UserCheck } from "lucide-react";
import { get, post } from "../../api/client.js";
import { Modal, Field, Select, TextArea } from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";

/**
 * Picks the purchase employee who works a requisition.
 *
 *   mode "submit"  the store sends its requisition to purchase, assigned to a buyer
 *   mode "assign"  the purchase manager (or the store, before purchase starts) assigns / reassigns
 *
 * The list is the server's: active purchase employees of the requisition's plant
 * (GET /workflow/requisitions/buyers). The server checks the choice again.
 */
export default function AssignBuyer({ mr, mode = "assign", open, onClose, onDone }) {
  const toast = useToast();
  const [buyers, setBuyers] = useState(null);
  const [userId, setUserId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !mr?._id) return;
    setUserId(mode === "assign" ? "" : String(mr.assignment?.to || ""));
    setNote("");
    get("/workflow/requisitions/buyers", { requisition: mr._id }, { silent: true })
      .then(({ data }) => setBuyers(data || []))
      .catch(() => setBuyers([]));
  }, [open, mr?._id, mode, mr?.assignment?.to]);

  const none = Array.isArray(buyers) && !buyers.length;
  const go = async () => {
    setBusy(true);
    try {
      if (mode === "submit") {
        await post(`/workflow/requisitions/${mr._id}/submit`, { assignTo: userId || undefined, note: note || undefined },
          { notify: `${mr.number} sent to purchase${userId ? ` — assigned to ${buyers.find((b) => String(b._id) === userId)?.name}` : ""}` });
      } else {
        await post(`/workflow/requisitions/${mr._id}/assign`, { userId, note: note || undefined },
          { notify: `${mr.number} assigned to ${buyers.find((b) => String(b._id) === userId)?.name}` });
      }
      onDone?.();
      onClose();
    } catch (err) {
      toast.error(err.message || "Could not assign the requisition");
    } finally {
      setBusy(false);
    }
  };

  const options = (buyers || []).map((b) => ({ value: String(b._id), label: `${b.name}${b.roles?.length ? ` — ${b.roles.join(", ")}` : ""}` }));
  const required = mode === "assign" || !none;
  return (
    <Modal open={open} onClose={onClose} title={mode === "submit" ? `Send ${mr?.number} to purchase` : `${mr?.assignment?.to ? "Reassign" : "Assign"} ${mr?.number}`} width={520}
      footer={(
        <>
          <button className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-signal" onClick={go} disabled={busy || (required && !userId) || buyers == null}>
            <UserCheck size={14} /> {mode === "submit" ? "Send to purchase" : "Assign"}
          </button>
        </>
      )}>
      {mr?.assignment?.toName && mode === "assign" && <p className="muted" style={{ marginTop: 0 }}>Now with <b>{mr.assignment.toName}</b>{mr.assignment.byName ? `, assigned by ${mr.assignment.byName}` : ""}.</p>}
      <Field label="Purchase employee" hint={none ? "No purchase employee is set up for this plant yet — it goes to the whole purchase desk, and the purchase manager can assign it later." : "They see it under My assigned requisitions and are told at once."}>
        <Select value={userId} onChange={(e) => setUserId(e.target.value)} options={options} placeholder={buyers == null ? "Loading…" : "Choose who will buy this…"} disabled={none} />
      </Field>
      <Field label="Note for the buyer (optional)">
        <TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Urgency, preferred vendor, anything they should know" maxLength={300} />
      </Field>
    </Modal>
  );
}
