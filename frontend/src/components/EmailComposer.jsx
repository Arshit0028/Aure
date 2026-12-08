import { useEffect, useRef, useState } from "react";
import { X, Paperclip, ShieldCheck, Mail, Send } from "lucide-react";
import { api } from "../api/client.js";
import { connectGmail } from "../lib/googleSignIn.js";
import "../styles/mail.css";

/**
 * The one mail dialog: To / Cc / Bcc as address chips (checked as you type),
 * subject, message, attachments, and — before anything is sent — who it goes
 * out as ("from you" or "from the company mailbox on your behalf"), plus the
 * archive copy. If your address is not verified yet, it verifies it here with
 * a code sent to your mailbox, then sends.
 */
const RX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
import { unwrap } from "../api/client.js";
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
  const [code, setCode] = useState("");
  const [verify, setVerify] = useState({ step: "idle", msg: null });
  const [error, setError] = useState(null);

  const loadMe = () => api.get("/mail/me").then((r) => setMe(unwrap(r))).catch(() => setMe(null));
  useEffect(() => { loadMe(); }, []);
  useEffect(() => { setTo(initial.to || []); }, [String(initial.to)]); // eslint-disable-line react-hooks/exhaustive-deps

  const invalid = [...to, ...cc, ...bcc].filter((a) => !RX.test(a));
  const needsVerify = me && me.requireVerifiedSender && !me.verified;
  const sendCode = async () => {
    setVerify({ step: "sending", msg: null });
    try { const r = unwrap(await api.post("/mail/me/verify/send")); setVerify({ step: "sent", msg: `A 6-digit code went to ${r.email}. It expires in ${r.expiresInMinutes} minutes.` }); }
    catch (e) { setVerify({ step: "idle", msg: errText(e) }); }
  };
  const confirm = async () => {
    try { await api.post("/mail/me/verify/confirm", { code }); setVerify({ step: "done", msg: "Verified." }); setCode(""); await loadMe(); }
    catch (e) { setVerify((v) => ({ ...v, msg: errText(e) })); }
  };
  const submit = async () => {
    setError(null);
    if (!to.length) return setError("Add at least one recipient.");
    if (invalid.length) return setError(`Not e-mail addresses: ${invalid.join(", ")}`);
    if (!subject.trim()) return setError("Add a subject.");
    try { await onSend({ to, cc, bcc, subject: subject.trim(), body }); } catch (e) { setError(errText(e)); }
  };

  return (
    <div className="ml-backdrop" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="ml-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ml-head"><strong><Mail size={15} /> {title}</strong><button type="button" className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close"><X size={14} /></button></div>

        {me && (
          <div className={`ml-from${needsVerify ? " ml-from--warn" : ""}`}>
            {me.mode === "GMAIL"
              ? <>Sends <strong>from your Gmail</strong>: {me.fromName} &lt;{me.fromAddress}&gt; — it will be in your Gmail Sent folder.</>
              : me.mode === "AS_USER"
              ? <>Sends <strong>from you</strong>: {me.fromName} &lt;{me.fromAddress}&gt;</>
              : <>Sends from <strong>{me.fromAddress}</strong> as "{me.fromName}"{me.replyTo ? <> · replies come to {me.replyTo}</> : null}</>}
            {me.google?.available && !me.google.connected && (
              <div className="ml-muted">To send from your own Gmail instead, <button type="button" className="ml-link" onClick={() => connectGmail(window.location.pathname).catch((e) => setError(errText(e)))}>connect Gmail</button> first — Google opens and brings you back to this page; this draft is not kept.</div>
            )}
            {me.alwaysBcc?.length > 0 && <div className="ml-muted">An archive copy goes to {me.alwaysBcc.join(", ")} (not shown to recipients).</div>}
            <div className="ml-muted">A line at the bottom, added by the ERP, says you sent it{me.email ? <> ({me.email})</> : null} and gives its Mail history reference.</div>
            {!me.smtpConfigured && <div className="ml-muted">Mail server not configured — the mail will be logged, not delivered.</div>}
          </div>
        )}

        {needsVerify && (
          <div className="ml-verify">
            <ShieldCheck size={16} />
            <div>
              <div><strong>Verify your e-mail first.</strong> Mail is only sent from addresses that have proved they are real — {me.email}.</div>
              {verify.step !== "sent" ? (
                <button type="button" className="btn btn--sm btn--primary" disabled={verify.step === "sending"} onClick={sendCode}>{verify.step === "sending" ? "Sending…" : "Send me a code"}</button>
              ) : (
                <div className="ml-row">
                  <input className="input ml-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="6-digit code" aria-label="Verification code" />
                  <button type="button" className="btn btn--sm btn--primary" disabled={code.length !== 6} onClick={confirm}>Verify</button>
                  <button type="button" className="btn btn--sm" onClick={sendCode}>Send again</button>
                </div>
              )}
              {verify.msg && <div className="ml-muted">{verify.msg}</div>}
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
          <button type="button" className="btn btn--primary" disabled={busy || needsVerify || !to.length || invalid.length > 0} onClick={submit}><Send size={14} /> {busy ? "Sending…" : "Send"}</button>
        </div>
      </div>
    </div>
  );
}
