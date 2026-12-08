import { useEffect, useRef, useState } from "react";
import { X, Paperclip, ShieldCheck, Mail, Send } from "lucide-react";
import { api, unwrap } from "../api/client.js";
import { connectGmail } from "../lib/googleSignIn.js";
import "../styles/mail.css";

/**
 * The one mail dialog: To / Cc / Bcc as address chips (checked as you type),
 * subject, message, attachments, and — before anything is sent — the Gmail it
 * leaves from, plus the archive copy.
 *
 * Round 121: mail leaves only from the signed-in person's own Gmail. Send stays
 * off until the server says this person can send: their address verified by an
 * administrator and their Gmail connected. Otherwise the dialog says which of
 * the two is missing, and what to do about it.
 */
const RX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";

function AddressField({ label, value, onChange, placeholder, autoFocus }) {
  const [text, setText] = useState("");
  const ref = useRef(null);
  const commit = (raw = text) => {
    const parts = raw.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return;
    onChange([...new Set([...value, ...parts])]);
    setText("");
  };
  return (
    <div className="ml-field" onClick={() => ref.current?.focus()}>
      <span className="ml-field__label">{label}</span>
      <div className="ml-chips">
        {value.map((a) => (
          <span key={a} className={`ml-chip${RX.test(a) ? "" : " ml-chip--bad"}`} title={RX.test(a) ? a : "Not an e-mail address"}>
            {a}<button type="button" aria-label={`Remove ${a}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== a)); }}><X size={11} /></button>
          </span>
        ))}
        <input ref={ref} value={text} autoFocus={autoFocus} placeholder={value.length ? "" : placeholder} aria-label={label}
          onChange={(e) => { const v = e.target.value; if (/[,;\s]$/.test(v)) commit(v); else setText(v); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1)); }}
          onBlur={() => commit()} onPaste={(e) => { e.preventDefault(); commit(e.clipboardData.getData("text")); }} />
      </div>
    </div>
  );
}

export default function EmailComposer({ title = "Send by e-mail", initial = {}, attachments = [], extra = null, busy = false, onClose, onSend }) {
  const [to, setTo] = useState(initial.to || []);
  const [cc, setCc] = useState(initial.cc || []);
  const [bcc, setBcc] = useState(initial.bcc || []);
  const [showBcc, setShowBcc] = useState(Boolean(initial.bcc?.length));
  const [subject, setSubject] = useState(initial.subject || "");
  const [body, setBody] = useState(initial.body || "");
  const [me, setMe] = useState(null);
  const [meError, setMeError] = useState(null);
  const [error, setError] = useState(null);

  const loadMe = () => { setMeError(null); return api.get("/mail/me").then((r) => setMe(unwrap(r))).catch((e) => { setMe(null); setMeError(errText(e)); }); };
  useEffect(() => { loadMe(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTo(initial.to || []); }, [String(initial.to)]); // eslint-disable-line react-hooks/exhaustive-deps

  const invalid = [...to, ...cc, ...bcc].filter((a) => !RX.test(a));
  const ready = Boolean(me?.ready);
  const submit = async () => {
    setError(null);
    if (!to.length) return setError("Add at least one recipient.");
    if (invalid.length) return setError(`Not e-mail addresses: ${invalid.join(", ")}`);
    if (!subject.trim()) return setError("Add a subject.");
    try { await onSend({ to, cc, bcc, subject: subject.trim(), body }); }
    catch (e) {
      setError(errText(e));
      /* The server refused because of the sender (not verified, Gmail not connected or withdrawn): show the current state. */
      if (/EMAIL_NOT_VERIFIED|GMAIL_NOT_CONNECTED|MAIL_OFF|NO_SENDER/.test(String(e?.response?.data?.error?.code || ""))) loadMe();
    }
  };

  return (
    <div className="ml-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="ml-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ml-head"><strong><Mail size={15} /> {title}</strong><button type="button" className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>

        {!me && !meError && <div className="ml-from ml-muted">Checking your Gmail…</div>}
        {meError && <div className="ml-error" role="alert">Could not check who this mail would be sent from: {meError} <button type="button" className="ml-link" onClick={loadMe}>Try again</button></div>}
        {me && ready && (
          <div className="ml-from">
            Sends <strong>from your Gmail</strong>: {me.fromName} &lt;{me.fromAddress}&gt; — it will be in your Gmail Sent folder.
            {me.alwaysBcc?.length > 0 && <div className="ml-muted">An archive copy goes to {me.alwaysBcc.join(", ")} (not shown to recipients).</div>}
            <div className="ml-muted">A line at the bottom, added by the ERP, says you sent it ({me.fromAddress}) and gives its Mail history reference.</div>
          </div>
        )}
        {me && !ready && (
          <div className="ml-verify" role="status" data-reason={me.reason}>
            <ShieldCheck size={16} />
            <div>
              {me.reason === "NOT_VERIFIED" && <><div><strong>Your address is not verified yet.</strong> Mail leaves only from your own Gmail, and only after the administrator verifies your address{me.email ? <> ({me.email})</> : null} in Setup › Mail › Google addresses.</div><div>Ask them to verify it, then open this again.</div></>}
              {me.reason === "NOT_CONNECTED" && <><div><strong>Connect your Gmail to send.</strong> Mail leaves only from your own Gmail ({me.email}), never from a company mailbox.</div>
                <div><button type="button" className="btn btn--sm btn--primary" onClick={() => connectGmail(window.location.pathname).catch((e) => setError(errText(e)))}>Connect Gmail</button> <span className="ml-muted">Google opens and brings you back to this page; this draft is not kept.</span></div></>}
              {me.reason === "GOOGLE_OFF" && <div><strong>Mail cannot be sent yet.</strong> {me.message}</div>}
              {!["NOT_VERIFIED", "NOT_CONNECTED", "GOOGLE_OFF"].includes(me.reason) && <div>{me.message || "You cannot send mail yet."}</div>}
            </div>
          </div>
        )}

        <AddressField label="To" value={to} onChange={setTo} placeholder="buyer@customer.com" autoFocus={!to.length} />
        <AddressField label="Cc" value={cc} onChange={setCc} placeholder="Add people to copy" />
        {showBcc ? <AddressField label="Bcc" value={bcc} onChange={setBcc} placeholder="Hidden copies" /> : <button type="button" className="ml-link" onClick={() => setShowBcc(true)}>Add Bcc</button>}
        <label className="ml-field ml-field--plain"><span className="ml-field__label">Subject</span><input className="input" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} /></label>
        <label className="ml-field ml-field--plain"><span className="ml-field__label">Message</span><textarea className="input" rows={7} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        {attachments.length > 0 && <div className="ml-attach"><Paperclip size={13} /> {attachments.join(" · ")}</div>}
        {extra}
        {error && <div className="ml-error" role="alert">{error}</div>}
        <div className="ml-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn--primary" disabled={busy || !ready || !to.length || invalid.length > 0} onClick={submit}><Send size={14} /> {busy ? "Sending…" : "Send"}</button>
        </div>
      </div>
    </div>
  );
}
