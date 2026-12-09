import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, Paperclip, ShieldCheck, Mail, Send, FileText, Plus, Check, Info, History, AlertTriangle } from "lucide-react";
import { api, unwrap } from "../api/client.js";
import { connectGmail } from "../lib/googleSignIn.js";
import "../styles/mail.css";

/**
 * The one mail window, for every document the ERP mails (round 122: full size and readable).
 *
 * Left: who it goes to (To / Cc / Bcc as address chips, checked as you type, with the document's
 * suggested people one click away), the subject and a large message box. Right: what will be
 * sent — the attachments, the document's details the ERP adds below the message, a preview of the
 * mail as the recipient reads it, and earlier mails of this document.
 *
 * Round 121: mail leaves only from the signed-in person's own Gmail. Send stays off until the
 * server says this person can send: their address verified by an administrator and their Gmail
 * connected. Otherwise the window says which of the two is missing, and what to do about it.
 *
 * Props: title, subtitle, initial {to, cc, bcc, subject, body}, attachments [file names],
 * suggestions [{email, name, why}], details (HTML the server adds below the message — shown only
 * in the sandboxed preview), notes [text], history [earlier mails], blockedReason, picker (a
 * control above the recipients), extra (below the message), busy, onClose, onSend.
 */
const RX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const errText = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* The same rule the server uses (salesEmail.textToHtml): escaped, paragraphs, line breaks kept. */
const textToHtml = (t) => String(t ?? "").replace(/\r\n?/g, "\n").trim().split(/\n{2,}/).filter(Boolean)
  .map((p) => `<p style="margin:0 0 12px">${escHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

function AddressField({ label, value, onChange, placeholder, autoFocus, inputRef }) {
  const [text, setText] = useState("");
  const own = useRef(null);
  const ref = inputRef || own;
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
            {a}<button type="button" aria-label={`Remove ${a}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== a)); }}><X size={12} /></button>
          </span>
        ))}
        <input ref={ref} value={text} autoFocus={autoFocus} placeholder={value.length ? "" : placeholder} aria-label={label}
          onChange={(e) => { const v = e.target.value; if (/[,;\s]$/.test(v)) commit(v); else setText(v); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !(e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1)); }}
          onBlur={() => commit()} onPaste={(e) => { e.preventDefault(); commit(e.clipboardData.getData("text")); }} />
      </div>
    </div>
  );
}

function Suggestions({ list, to, cc, onAdd }) {
  if (!list?.length) return null;
  const has = (e) => to.includes(e) || cc.includes(e);
  return (
    <div className="ml-suggest" aria-label="Suggested recipients">
      <span className="ml-suggest__label">Suggested</span>
      {list.map((s) => (
        <button key={s.email} type="button" className={`ml-sugg${has(s.email) ? " is-in" : ""}`} disabled={has(s.email)} onClick={() => onAdd(s.email)}
          title={has(s.email) ? "Already added" : `Add ${s.email} to To`}>
          {has(s.email) ? <Check size={13} /> : <Plus size={13} />}
          <span className="ml-sugg__name">{s.name || s.email}</span>
          {s.name && <span className="ml-sugg__mail">{s.email}</span>}
          {s.why && <span className="ml-sugg__why">{s.why}</span>}
        </button>
      ))}
    </div>
  );
}

export default function EmailComposer({
  title = "Send by e-mail", subtitle = "", initial = {}, attachments = [], suggestions = [], details = "", notes = [], history = [],
  blockedReason = null, picker = null, extra = null, busy = false, onClose, onSend,
}) {
  const [to, setTo] = useState(initial.to || []);
  const [cc, setCc] = useState(initial.cc || []);
  const [bcc, setBcc] = useState(initial.bcc || []);
  const [showBcc, setShowBcc] = useState(Boolean(initial.bcc?.length));
  const [subject, setSubject] = useState(initial.subject || "");
  const [body, setBody] = useState(initial.body || "");
  const [me, setMe] = useState(null);
  const [meError, setMeError] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState("preview");
  const toRef = useRef(null);

  const loadMe = () => { setMeError(null); return api.get("/mail/me").then((r) => setMe(unwrap(r))).catch((e) => { setMe(null); setMeError(errText(e)); }); };
  useEffect(() => { loadMe(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTo(initial.to || []); }, [String(initial.to)]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Escape closes (not while sending); the page behind does not scroll. */
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose?.(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [busy, onClose]);

  const invalid = [...to, ...cc, ...bcc].filter((a) => !RX.test(a));
  const ready = Boolean(me?.ready);
  const canSend = !busy && ready && !blockedReason && to.length > 0 && invalid.length === 0 && subject.trim().length > 0;
  const submit = async () => {
    setError(null);
    if (blockedReason) return setError(blockedReason);
    if (!to.length) return setError("Add at least one recipient.");
    if (invalid.length) return setError(`Not e-mail addresses: ${invalid.join(", ")}`);
    if (!subject.trim()) return setError("Add a subject.");
    try { await onSend({ to, cc, bcc, subject: subject.trim(), body }); }
    catch (e) {
      setError(errText(e));
      /* The server refused because of the sender (not verified, Gmail not connected or withdrawn): show the current state. */
      if (/EMAIL_NOT_VERIFIED|GMAIL_NOT_CONNECTED|GMAIL_RECONNECT|MAIL_OFF|NO_SENDER/.test(String(e?.response?.data?.error?.code || ""))) loadMe();
    }
  };

  const previewDoc = useMemo(() => `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:18px 20px;font:14.5px/1.6 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0f172a;background:#fff}p{margin:0 0 12px}.ph{color:#94a3b8;font-style:italic}</style></head><body>${
    body.trim() ? textToHtml(body) : '<p class="ph">No message typed — the standard message for this document is used.</p>'}${details || ""}<p style="margin-top:18px;padding-top:10px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px">Sent by ${escHtml(me?.fromName || "you")}${me?.fromAddress ? ` (${escHtml(me.fromAddress)})` : ""} through the ERP · Mail history reference added on sending</p></body></html>`,
  [body, details, me]);

  const words = body.trim() ? body.trim().split(/\s+/).length : 0;

  /* A portal: opened from a drawer or a card, the window still covers the whole screen. */
  return createPortal(
    <div className="ml-backdrop" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="ml-panel" onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canSend) { e.preventDefault(); submit(); } }}>
        <header className="ml-top">
          <div className="ml-top__title">
            <span className="ml-top__icon"><Mail size={18} /></span>
            <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
          </div>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onClose} disabled={busy} aria-label="Close"><X size={18} /></button>
        </header>

        <div className="ml-sender">
          {!me && !meError && <span className="ml-muted">Checking your Gmail…</span>}
          {meError && <div className="ml-error" role="alert">Could not check who this mail would be sent from: {meError} <button type="button" className="ml-link" onClick={loadMe}>Try again</button></div>}
          {me && ready && (
            <div className="ml-sender__ok">
              <ShieldCheck size={16} />
              <div>
                Sends <strong>from your Gmail</strong>: {me.fromName} &lt;{me.fromAddress}&gt; — it will be in your Gmail Sent folder.
                {me.alwaysBcc?.length > 0 && <span className="ml-muted"> An archive copy goes to {me.alwaysBcc.join(", ")} (not shown to recipients).</span>}
              </div>
            </div>
          )}
          {me && !ready && (
            <div className="ml-verify" role="status" data-reason={me.reason}>
              <ShieldCheck size={18} />
              <div>
                {me.reason === "NOT_VERIFIED" && <><div><strong>Your address is not verified yet.</strong> Mail leaves only from your own Gmail, and only after the administrator verifies your address{me.email ? <> ({me.email})</> : null} in Setup › Mail › Google addresses.</div><div>Ask them to verify it, then open this again.</div></>}
                {me.reason === "NOT_CONNECTED" && <><div><strong>Connect your Gmail to send.</strong> Mail leaves only from your own Gmail ({me.email}), never from a company mailbox.</div>
                  <div><button type="button" className="btn btn--sm btn--primary" onClick={() => connectGmail(window.location.pathname).catch((e) => setError(errText(e)))}>Connect Gmail</button> <span className="ml-muted">Google opens and brings you back to this page; this draft is not kept.</span></div></>}
                {me.reason === "GOOGLE_OFF" && <div><strong>Mail cannot be sent yet.</strong> {me.message}</div>}
                {!["NOT_VERIFIED", "NOT_CONNECTED", "GOOGLE_OFF"].includes(me.reason) && <div>{me.message || "You cannot send mail yet."}</div>}
              </div>
            </div>
          )}
          {blockedReason && <div className="ml-blocked" role="status"><AlertTriangle size={16} /> <span>{blockedReason}</span></div>}
        </div>

        <div className="ml-body">
          <section className="ml-form" aria-label="Message">
            {picker}
            <div className="ml-recipients">
              <AddressField label="To" value={to} onChange={setTo} placeholder="name@company.com — type or paste, press Enter" autoFocus={!to.length} inputRef={toRef} />
              <AddressField label="Cc" value={cc} onChange={setCc} placeholder="People to copy" />
              {showBcc ? <AddressField label="Bcc" value={bcc} onChange={setBcc} placeholder="Hidden copies" /> : <button type="button" className="ml-link ml-link--pad" onClick={() => setShowBcc(true)}>+ Add Bcc</button>}
            </div>
            <Suggestions list={suggestions} to={to} cc={cc} onAdd={(e) => setTo((t) => [...new Set([...t, e])])} />
            <label className="ml-label">Subject
              <input className="ml-subject" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" />
            </label>
            <label className="ml-label ml-label--grow">Message
              <textarea className="ml-message" value={body} onChange={(e) => setBody(e.target.value)} placeholder="Type your message. Leave it empty to use the standard message for this document." />
            </label>
            <div className="ml-hint">{words} words · Line breaks are kept. {details ? "The document's details are added below your message by the ERP." : ""}</div>
            {extra}
          </section>

          <aside className="ml-side" aria-label="What will be sent">
            <div className="ml-card">
              <h3><Paperclip size={15} /> Attachments</h3>
              {attachments.length
                ? <ul className="ml-files">{attachments.map((a) => <li key={a}><FileText size={16} /><span>{a}</span><em>PDF · made when you press Send</em></li>)}</ul>
                : <p className="ml-muted">None — {details ? "the details are in the mail itself." : "the message only."}</p>}
            </div>
            {notes.length > 0 && (
              <div className="ml-card ml-card--note">{notes.map((n) => <p key={n}><Info size={14} /> {n}</p>)}</div>
            )}
            <div className="ml-card ml-card--grow">
              <div className="ml-tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === "preview"} className={tab === "preview" ? "is-on" : ""} onClick={() => setTab("preview")}>Preview</button>
                <button type="button" role="tab" aria-selected={tab === "history"} className={tab === "history" ? "is-on" : ""} onClick={() => setTab("history")}><History size={13} /> Sent before{history.length ? ` (${history.length})` : ""}</button>
              </div>
              {tab === "preview" && (
                <div className="ml-preview">
                  <div className="ml-preview__head"><div><b>Subject:</b> {subject || <span className="ml-muted">(none)</span>}</div><div><b>To:</b> {to.join(", ") || <span className="ml-muted">(nobody yet)</span>}{cc.length ? <> · <b>Cc:</b> {cc.join(", ")}</> : null}</div></div>
                  <iframe title="Mail preview" sandbox="" srcDoc={previewDoc} />
                </div>
              )}
              {tab === "history" && (history.length
                ? <ul className="ml-history">{history.map((h) => (
                  <li key={h._id}><span className={`ml-st ml-st--${String(h.status).toLowerCase()}`}>{h.status}</span>
                    <div><div>{h.subject}</div><div className="ml-muted">{when(h.at)} · {h.by} → {(h.to || []).join(", ")}</div>{h.error && <div className="ml-muted">{h.error}</div>}</div></li>))}</ul>
                : <p className="ml-muted">Not mailed before.</p>)}
            </div>
          </aside>
        </div>

        <footer className="ml-foot">
          {error ? <div className="ml-error" role="alert">{error}</div> : <span className="ml-muted ml-foot__count">To {to.length}{cc.length ? ` · Cc ${cc.length}` : ""}{bcc.length ? ` · Bcc ${bcc.length}` : ""} · Ctrl + Enter sends</span>}
          <div className="ml-foot__btns">
            <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn--primary ml-send" disabled={!canSend} onClick={submit}><Send size={15} /> {busy ? "Sending…" : "Send"}</button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
