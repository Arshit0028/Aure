import { useEffect, useState } from "react";
import { Mail, Link2, Unlink } from "lucide-react";
import { post } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { useToast } from "../context/ToastContext.jsx";
import { connectGmail, takeFromHash, GOOGLE_MESSAGES } from "../lib/googleSignIn.js";

/**
 * My profile › Gmail (rounds 119, 121). Every mail a person sends from the ERP — purchase orders,
 * quotations, invoices, with their attachments — leaves from their own Gmail and is in its Sent
 * folder; there is no company mailbox. Gmail can be connected only after an administrator has
 * verified the person's address. Hidden when the server has no Google sign-in with Gmail sending.
 */
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : null);
const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";

export default function GmailCard() {
  const toast = useToast();
  const { data: s, reload } = useResource("/auth/google/status");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const code = takeFromHash("google");
    if (!code) return;
    if (code === "CONNECTED") toast.success(GOOGLE_MESSAGES.CONNECTED);
    else toast.error(GOOGLE_MESSAGES[code] || GOOGLE_MESSAGES.FAILED);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!s?.gmailSend) return null;
  const connect = async () => { setBusy(true); try { await connectGmail("/profile"); } catch (e) { toast.error(errText(e)); setBusy(false); } };
  const disconnect = async () => {
    if (!window.confirm("Disconnect your Gmail? You will not be able to send mail from the ERP until you connect it again — there is no company mailbox.")) return;
    setBusy(true);
    try { await post("/auth/google/disconnect", undefined, { silent: true }); toast.success("Gmail disconnected"); reload(); } catch (e) { toast.error(errText(e)); } finally { setBusy(false); }
  };

  return (
    <section className="pf-card">
      <div className="pf-card__head">
        <h2><Mail size={16} /> Gmail</h2>
        {s.sendReady
          ? <button type="button" className="btn btn--sm" disabled={busy} onClick={disconnect}><Unlink size={13} /> Disconnect</button>
          : s.domainOk && s.verified && <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={connect}><Link2 size={13} /> {busy ? "Opening Google…" : "Connect Gmail"}</button>}
      </div>
      {s.sendReady ? (
        <p className="pf-small">
          Mail you send from the ERP — purchase orders, quotations and other documents with their attachments — leaves from <strong>{s.email}</strong> and is kept in your Gmail Sent folder.
          {s.lastSentAt && <span className="pf-muted"> Last sent {when(s.lastSentAt)}.</span>}
          {s.verifiedAt && <span className="pf-muted"> Address verified {when(s.verifiedAt)}{s.verifiedByName ? ` by ${s.verifiedByName}` : ""}.</span>}
        </p>
      ) : s.domainOk && s.verified ? (
        <p className="pf-small">
          Connect your work Gmail ({s.loginEmail}) to send mail from the ERP — it always leaves from your own mailbox; there is no company mailbox. Google asks you to allow <em>Send email on your behalf</em>; the ERP cannot read your mail.
        </p>
      ) : s.domainOk ? (
        <p className="pf-small" data-state="not-verified">
          Your address ({s.loginEmail}) has not been verified by the administrator yet. Once they verify it (Setup › Mail › Google addresses) you can sign in with Google and connect your Gmail. Until then you cannot send mail from the ERP.
        </p>
      ) : (
        <p className="pf-small pf-muted">
          Your sign-in address ({s.loginEmail}) is not a work Google account ({s.domains.map((d) => `@${d}`).join(", ")}). Ask your administrator to set your work e-mail on your login.
        </p>
      )}
      {s.lastError && <p className="pf-error pf-small" role="alert">{s.lastError}</p>}
    </section>
  );
}
