import { useState } from "react";
import { Mail } from "lucide-react";
import EmailComposer from "./EmailComposer.jsx";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";

/**
 * "Send mail" for a document (round 122). Asks the server to draft the mail — recipients, subject,
 * message, attachments and the document's details, all from the record — and opens the full-size
 * mail window with it. Sending posts to the same path.
 *
 *   path      the document's mail endpoint, e.g. `/sales/orders/<id>/mail/shopfloor`
 *   label     button text; `icon` replaces the mail icon; `className` the button's classes
 *   onSent    called with the server's answer once the mail has gone (reload the page)
 *
 * An RFQ is mailed one supplier at a time: the draft lists its suppliers and the window shows a
 * chooser; changing it drafts the mail for that supplier.
 */
const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
/* The payload, whichever envelope answers: most of the API sends { data, meta, error }, the sales module
   { success, data }. (unwrap() knows only the first, so a sales order's draft opened empty.) */
const payload = (r) => { const b = r?.data; return b && typeof b === "object" && "data" in b && ("error" in b || "success" in b) ? b.data : b; };

export default function DocumentMailButton({ path, label = "Send mail", icon = null, className = "btn", title, disabled = false, onSent }) {
  const toast = useToast();
  const [draft, setDraft] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async (params = {}) => {
    setLoading(true);
    try { setDraft(payload(await api.get(path, { params }))); }
    catch (e) { toast.error(errText(e)); }
    finally { setLoading(false); }
  };

  const send = async (msg) => {
    setBusy(true);
    try {
      const r = payload(await api.post(path, { ...msg, ...(draft?.supplier ? { supplier: draft.supplier._id } : {}) }));
      toast.success(`Mail sent to ${(r?.to || msg.to).join(", ")}${r?.log?.number ? ` — ${r.log.number}` : ""}`);
      setDraft(null);
      onSent?.(r);
    } finally { setBusy(false); }
  };

  const picker = draft?.suppliers?.length ? (
    <label className="ml-pick">Supplier — one mail per supplier, so no supplier sees another
      <select value={draft.supplier?._id || ""} disabled={loading || busy} onChange={(e) => load({ supplier: e.target.value })}>
        {draft.suppliers.map((s) => <option key={s._id} value={s._id}>{s.name}{s.email ? ` — ${s.email}` : " — no e-mail in the master"}{s.sent ? " · sent before" : ""}</option>)}
      </select>
    </label>
  ) : null;

  return (
    <>
      <button type="button" className={className} disabled={disabled || loading} title={title} onClick={() => load()}>
        {icon || <Mail size={14} />} {loading && !draft ? "Opening…" : label}
      </button>
      {draft && (
        <EmailComposer
          key={`${path}:${draft.supplier?._id || ""}`}
          title={draft.title}
          subtitle={draft.number ? `${draft.number}${draft.supplier ? ` · ${draft.supplier.name}` : ""}` : ""}
          initial={{ to: draft.to || [], cc: draft.cc || [], subject: draft.subject || "", body: draft.body || "" }}
          attachments={draft.attachments || []}
          suggestions={draft.suggestions || []}
          details={draft.details || ""}
          notes={draft.notes || []}
          history={draft.history || []}
          blockedReason={draft.sendable === false ? draft.blockedReason || "This document cannot be mailed now." : null}
          picker={picker}
          busy={busy}
          onClose={() => !busy && setDraft(null)}
          onSend={send}
        />
      )}
    </>
  );
}
