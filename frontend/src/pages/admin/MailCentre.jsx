import { Fragment, useEffect, useState } from "react";
import { Mail, ShieldCheck, Send } from "lucide-react";
import { api } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton } from "../../components/primitives.jsx";
import "../../styles/mail.css";

/**
 * Setup › Mail: how the ERP sends mail, which logins have verified addresses,
 * and every mail that went out (admins see all; others their own).
 */
import { unwrap } from "../../api/client.js";
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

export default function MailCentre() {
  const { can } = useAuth();
  const [tab, setTab] = useState(can("admin.read") ? "settings" : "history");
  return (
    <>
      <PageHeader eyebrow="Setup" title="Mail" subtitle="Who mail goes out as, verified addresses, the archive copy and the history of every mail the ERP sent." />
      <div className="mc-tabs">
        {can("admin.read") && <button className={`mc-tab${tab === "settings" ? " is-on" : ""}`} onClick={() => setTab("settings")}>Settings</button>}
        {can("admin.read") && <button className={`mc-tab${tab === "users" ? " is-on" : ""}`} onClick={() => setTab("users")}>E-mail verification</button>}
        <button className={`mc-tab${tab === "history" ? " is-on" : ""}`} onClick={() => setTab("history")}>Mail history</button>
      </div>
      {tab === "settings" && <Settings />}
      {tab === "users" && <Users />}
      {tab === "history" && <History />}
    </>
  );
}

function Settings() {
  const toast = useToast();
  const { can } = useAuth();
  const { data, reload } = useResource("/mail/settings");
  const [f, setF] = useState(null);
  useEffect(() => { if (data) setF({ ...data, senderDomains: data.senderDomains.join(", "), alwaysBcc: data.alwaysBcc.join(", ") }); }, [data]);
  if (!f) return <Skeleton height={200} />;
  const save = async () => {
    try { await api.put("/mail/settings", { sendAs: f.sendAs, senderDomains: f.senderDomains, alwaysBcc: f.alwaysBcc, requireVerifiedSender: f.requireVerifiedSender, companyName: f.companyName }); toast.success("Saved"); reload(); }
    catch (e) { toast.error(err(e)); }
  };
  const test = async () => { try { const r = unwrap(await api.post("/mail/settings/test")); toast.success(`Test mail sent from ${r.from}${r.transport === "console" ? " (console mode — not delivered)" : ""}`); } catch (e) { toast.error(err(e)); } };
  return (
    <Panel title={<><Mail size={15} /> Sending</>}>
      <div className={`mc-detail`} style={{ marginBottom: 12 }}>
        <div>Mail server: {data.smtp.configured ? <><span className="mc-badge mc-badge--ok">connected</span> {data.smtp.host} · company mailbox {data.smtp.from}</> : <span className="mc-badge mc-badge--warn">not configured — mail is logged, not delivered (set SMTP_* in backend/.env)</span>}</div>
      </div>
      <div className="mc-grid">
        <label className="mc-field"><span>Send documents as</span>
          <select className="input" value={f.sendAs} onChange={(e) => setF({ ...f, sendAs: e.target.value })}>
            <option value="COMPANY">Company mailbox, on the user's behalf (replies go to the user)</option>
            <option value="USER">The user's own verified address (needs Google Workspace SMTP relay)</option>
          </select></label>
        <label className="mc-field"><span>Domains users may send as</span><input className="input" value={f.senderDomains} onChange={(e) => setF({ ...f, senderDomains: e.target.value })} placeholder="nemr.in" /></label>
        <label className="mc-field"><span>Archive BCC on every document mail</span><input className="input" value={f.alwaysBcc} onChange={(e) => setF({ ...f, alwaysBcc: e.target.value })} placeholder="mail-archive@nemr.in" /></label>
        <label className="mc-field"><span>Company name in the sender</span><input className="input" value={f.companyName} onChange={(e) => setF({ ...f, companyName: e.target.value })} placeholder="NEMR Industries" /></label>
        <label className="mc-field"><span>Only verified addresses may send</span>
          <select className="input" value={f.requireVerifiedSender ? "yes" : "no"} onChange={(e) => setF({ ...f, requireVerifiedSender: e.target.value === "yes" })}><option value="yes">Yes (recommended)</option><option value="no">No</option></select></label>
      </div>
      {can("admin.update") && <div style={{ display: "flex", gap: 8, marginTop: 14 }}><button className="btn btn--primary" onClick={save}>Save</button><button className="btn" onClick={test}><Send size={13} /> Send me a test mail</button></div>}
    </Panel>
  );
}

function Users() {
  const toast = useToast();
  const { can } = useAuth();
  const { data, reload } = useResource("/mail/users");
  const [codes, setCodes] = useState({});
  const [sent, setSent] = useState({});
  const [q, setQ] = useState("");
  const rows = (data || []).filter((u) => !q || `${u.name} ${u.email}`.toLowerCase().includes(q.toLowerCase()));
  const send = async (u) => { try { await api.post(`/mail/users/${u._id}/verify/send`); setSent({ ...sent, [u._id]: true }); toast.success(`Code sent to ${u.email} — ask them for it`); } catch (e) { toast.error(err(e)); } };
  const confirm = async (u) => { try { await api.post(`/mail/users/${u._id}/verify/confirm`, { code: codes[u._id] }); toast.success(`${u.email} verified`); reload(); } catch (e) { toast.error(err(e)); } };
  return (
    <Panel title={<><ShieldCheck size={15} /> E-mail verification</>}>
      <p className="ml-muted" style={{ marginTop: 0 }}>When you set up a login, send a code to its address and enter the code the person reads out — or they verify it themselves the first time they send a mail. A login whose address is changed must verify again.</p>
      <input className="input" style={{ maxWidth: 320, margin: "8px 0" }} placeholder="Find a user" value={q} onChange={(e) => setQ(e.target.value)} />
      {!data ? <Skeleton height={120} /> : (
        <table className="mc-table">
          <thead><tr><th>Name</th><th>E-mail</th><th>Status</th><th /></tr></thead>
          <tbody>{rows.map((u) => (
            <tr key={u._id}>
              <td>{u.name}{!u.active && <span className="ml-muted"> (inactive)</span>}</td><td>{u.email}</td>
              <td>{u.gmail && <span className="mc-badge mc-badge--ok" title="Mail this person sends from the ERP leaves from their own Gmail">Gmail</span>} {u.verified ? <span className="mc-badge mc-badge--ok">verified {when(u.verifiedAt)}</span> : !u.deliverable ? <span className="mc-badge mc-badge--bad">not a real address</span> : <span className="mc-badge mc-badge--warn">not verified</span>}</td>
              <td>{!u.verified && u.deliverable && can("admin.update") && (
                <div className="ml-row">
                  <button className="btn btn--sm" onClick={() => send(u)}>{sent[u._id] ? "Send again" : "Send code"}</button>
                  {sent[u._id] && <><input className="input ml-code" inputMode="numeric" maxLength={6} value={codes[u._id] || ""} onChange={(e) => setCodes({ ...codes, [u._id]: e.target.value.replace(/\D/g, "") })} placeholder="code" />
                    <button className="btn btn--sm btn--primary" disabled={(codes[u._id] || "").length !== 6} onClick={() => confirm(u)}>Verify</button></>}
                </div>)}</td>
            </tr>))}</tbody>
        </table>
      )}
    </Panel>
  );
}

function History() {
  const [f, setF] = useState({ q: "", status: "", entityType: "", from: "", to: "", page: 1 });
  const { data } = useResource("/mail/history", { ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) });
  const [open, setOpen] = useState(null);
  const [detail, setDetail] = useState(null);
  useEffect(() => { if (open) api.get(`/mail/history/${open}`).then((r) => setDetail(unwrap(r))).catch(() => setDetail(null)); else setDetail(null); }, [open]);
  const rows = data?.rows || [];
  return (
    <Panel title="Mail history">
      <div className="ml-row" style={{ marginBottom: 10 }}>
        <input className="input" placeholder="Subject, recipient, document or Ref" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value, page: 1 })} />
        <select className="input" value={f.entityType} onChange={(e) => setF({ ...f, entityType: e.target.value, page: 1 })}><option value="">All documents</option>{["Quotation", "ProformaInvoice", "PurchaseOrder", "SalesInvoice", "User"].map((t) => <option key={t} value={t}>{t === "User" ? "Verification / test" : t}</option>)}</select>
        <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value, page: 1 })}><option value="">Any status</option><option value="SENT">Sent</option><option value="FAILED">Failed</option><option value="SENDING">Sending</option></select>
        <input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value, page: 1 })} /><input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value, page: 1 })} />
      </div>
      <table className="mc-table">
        <thead><tr><th>When</th><th>Document</th><th>From</th><th>To / Cc</th><th>Subject</th><th>Status</th></tr></thead>
        <tbody>{rows.map((m) => (
          <Fragment key={m._id}>
            <tr style={{ cursor: "pointer" }} onClick={() => setOpen(open === m._id ? null : m._id)}>
              <td>{when(m.sentAt || m.createdAt)}{m.number ? <div className="ml-muted">{m.number}</div> : null}</td><td>{m.entityType === "User" ? "verification / test" : `${m.entityType} ${m.entityNumber || ""}`}</td>
              <td>{m.fromName}<div className="ml-muted">{m.fromAddress}{m.sentBy ? ` · by ${m.sentBy.name}` : ""}</div></td>
              <td>{(m.to || []).join(", ")}{m.cc?.length ? <div className="ml-muted">cc {m.cc.join(", ")}</div> : null}</td>
              <td>{m.subject}{m.attachments?.length ? <div className="ml-muted">📎 {m.attachments.map((a) => a.filename).join(", ")}</div> : null}</td>
              <td><span className={`mc-badge${m.status === "SENT" ? " mc-badge--ok" : m.status === "FAILED" ? " mc-badge--bad" : ""}`}>{m.status.toLowerCase()}</span>{m.openCount ? <div className="ml-muted">opened {m.openCount}×</div> : null}</td>
            </tr>
            {open === m._id && detail && (
              <tr><td colSpan={6}><div className="mc-detail">
                <div><strong>{detail.number}</strong> · {detail.providerMessageId || "no message id"}</div>
                <div>Bcc: {(detail.bcc || []).join(", ") || "—"} · Reply-To: {detail.replyTo || "—"}</div>
                {detail.error && <div style={{ color: "#9f1239" }}>Error: {detail.error}</div>}
                {detail.bodyHtml ? <iframe title="Mail body" sandbox="" srcDoc={detail.bodyHtml} style={{ width: "100%", height: 260, border: "1px solid #e5e7eb", borderRadius: 8, background: "#fff" }} /> : <div className="ml-muted">Body not kept for this mail (verification codes are never stored).</div>}
              </div></td></tr>
            )}
          </Fragment>
        ))}</tbody>
      </table>
      {data && <div className="ml-row" style={{ marginTop: 10 }}><span className="ml-muted">{data.total} mail(s)</span>
        <button className="btn btn--sm" disabled={f.page <= 1} onClick={() => setF({ ...f, page: f.page - 1 })}>Previous</button>
        <button className="btn btn--sm" disabled={f.page * data.limit >= data.total} onClick={() => setF({ ...f, page: f.page + 1 })}>Next</button></div>}
    </Panel>
  );
}
