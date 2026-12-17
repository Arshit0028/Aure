import { Fragment, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Mail, ShieldCheck, Send } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Skeleton } from "../../components/primitives.jsx";
import "../../styles/mail.css";

/**
 * Setup › Mail (round 121).
 *
 * The ERP has no mailbox of its own: every mail leaves from the sender's own Gmail. A person can
 * sign in with Google and send mail only after an administrator verifies their address on the
 * "Google addresses" tab. Settings keep only the archive copy and the company name; History lists
 * every mail sent (administrators see all, others their own).
 */
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const TABS = ["settings", "google", "history"];

export default function MailCentre() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const admin = can("admin.read");
  const asked = params.get("tab");
  const tab = admin ? (TABS.includes(asked) ? asked : "settings") : "history";
  const go = (t) => setParams((p) => { const n = new URLSearchParams(p); n.set("tab", t); return n; }, { replace: true });
  return (
    <>
      <PageHeader eyebrow="Setup" title="Mail" subtitle="Mail leaves only from each person's own Gmail. Verify who may use Google sign-in, set the archive copy, and see every mail sent." />
      <div className="mc-tabs" role="tablist">
        {admin && <button role="tab" aria-selected={tab === "settings"} className={`mc-tab${tab === "settings" ? " is-on" : ""}`} onClick={() => go("settings")}>Settings</button>}
        {admin && <button role="tab" aria-selected={tab === "google"} className={`mc-tab${tab === "google" ? " is-on" : ""}`} onClick={() => go("google")}>Google addresses</button>}
        <button role="tab" aria-selected={tab === "history"} className={`mc-tab${tab === "history" ? " is-on" : ""}`} onClick={() => go("history")}>Mail history</button>
      </div>
      {tab === "settings" && <Settings />}
      {tab === "google" && <GoogleAddresses />}
      {tab === "history" && <History />}
    </>
  );
}

function GoogleState({ g }) {
  if (!g) return null;
  return (
    <div className="mc-detail" style={{ marginBottom: 12 }}>
      <div>Sending: <strong>from each person's own Gmail</strong> — the ERP has no company mailbox.</div>
      <div>Google sign-in: {g.enabled ? <span className="mc-badge mc-badge--ok">on</span> : <span className="mc-badge mc-badge--warn">not set up — set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_WORKSPACE_DOMAINS on the server</span>}
        {g.enabled && <> · Gmail sending: {g.gmailSend ? <span className="mc-badge mc-badge--ok">on</span> : <span className="mc-badge mc-badge--warn">off (GOOGLE_GMAIL_SEND=off) — nobody can send mail</span>}</>}</div>
      {g.enabled && <div>Work domains: {g.domains.map((d) => `@${d}`).join(", ")}</div>}
    </div>
  );
}

function Settings() {
  const toast = useToast();
  const { can } = useAuth();
  const { data, reload } = useResource("/mail/settings");
  const [f, setF] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data) setF({ alwaysBcc: (data.alwaysBcc || []).join(", "), companyName: data.companyName || "", autoDeliveryMail: data.autoDeliveryMail !== false }); }, [data]);
  if (!f) return <Skeleton height={200} />;
  const save = async () => {
    setBusy(true);
    try { await api.put("/mail/settings", { alwaysBcc: f.alwaysBcc, companyName: f.companyName, autoDeliveryMail: f.autoDeliveryMail }); toast.success("Saved"); reload(); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true);
    try { const r = unwrap(await api.post("/mail/settings/test")); toast.success(`Test mail sent from ${r.from} to yourself`); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  return (
    <Panel title={<><Mail size={15} /> Sending</>}>
      <GoogleState g={data.google} />
      {data.national&&<p className="text-sm text-secondary">National email settings are independent. Archive addresses must use @nationalgroupinc.com. Automatic email is disabled until a dedicated mailbox is authorized; in-app BG reminders stay active.</p>}
      <div className="mc-grid">
        <label className="mc-field"><span>Archive BCC on every mail</span><input className="input" value={f.alwaysBcc} onChange={(e) => setF({ ...f, alwaysBcc: e.target.value })} placeholder="mail-archive@yourcompany.com" /></label>
        <label className="mc-field"><span>Company name in the "Sent by" line</span><input className="input" readOnly={Boolean(data.national)} value={f.companyName} onChange={(e) => setF({ ...f, companyName: e.target.value })} placeholder="Your company name" /></label>
      </div>
      <label className="mc-check">
        <input type="checkbox" checked={f.autoDeliveryMail} disabled={!can("admin.update")||Boolean(data.national)} onChange={(e) => setF({ ...f, autoDeliveryMail: e.target.checked })} />
        <span><strong>Delivery mail</strong> — when Dispatch confirms a delivery, the customer is mailed that the goods arrived, from the Gmail of the person confirming it. They can untick it for one delivery; a mail that cannot go is noted on the shipment, with a button to send it.</span>
      </label>
      {can("admin.update") && <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
        <button className="btn btn--primary" disabled={busy} onClick={save}>Save</button>
        <button className="btn" disabled={busy} onClick={test}><Send size={13} /> Send me a test mail from my Gmail</button>
      </div>}
    </Panel>
  );
}

const FILTERS = [["all", "All"], ["waiting", "Waiting"], ["verified", "Verified"], ["not", "Not verified"]];

function GoogleAddresses() {
  const toast = useToast();
  const { can } = useAuth();
  const { data, reload } = useResource("/mail/users");
  const { data: settings } = useResource("/mail/settings");
  const [q, setQ] = useState("");
  const [show, setShow] = useState("all");
  const [ask, setAsk] = useState(null); // { id, kind: "verify" | "remove" }
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const all = data || [];
  const waiting = all.filter((u) => u.requestedAt).length;
  const rows = all
    .filter((u) => !q || `${u.name} ${u.email}`.toLowerCase().includes(q.toLowerCase()))
    .filter((u) => show === "all" || (show === "waiting" ? u.requestedAt : show === "verified" ? u.verified : !u.verified))
    .sort((a, b) => (Boolean(b.requestedAt) - Boolean(a.requestedAt)) || (a.requestedAt && b.requestedAt ? new Date(b.requestedAt) - new Date(a.requestedAt) : 0) || String(a.name).localeCompare(String(b.name)));
  const close = () => { setAsk(null); setReason(""); };
  const verify = async (u) => {
    setBusy(true);
    try { await api.post(`/mail/users/${u._id}/verify`, { email: u.email }); toast.success(`${u.email} verified — ${u.name} can now sign in with Google and connect Gmail`); close(); reload(); }
    catch (e) { toast.error(err(e)); reload(); } finally { setBusy(false); }
  };
  const remove = async (u) => {
    setBusy(true);
    try { const r = unwrap(await api.post(`/mail/users/${u._id}/unverify`, { reason })); toast.success(`Verification removed for ${u.email}${r.gmailDisconnected ? "; Gmail disconnected" : ""}; their sign-ins end within 15 minutes`); close(); reload(); }
    catch (e) { toast.error(err(e)); } finally { setBusy(false); }
  };
  const status = (u) => {
    if (u.verified) return <><span className="mc-badge mc-badge--ok">verified {when(u.verifiedAt)}{u.verifiedByName ? ` by ${u.verifiedByName}` : ""}</span> {u.gmail ? <span className="mc-badge mc-badge--ok" title="Mail this person sends leaves from their own Gmail">Gmail connected</span> : <span className="mc-badge" title="They connect it from My profile › Gmail">Gmail not connected</span>}</>;
    if (!u.deliverable) return <span className="mc-badge mc-badge--bad">not a real address</span>;
    if (!u.workAddress) return <span className="mc-badge mc-badge--bad">not a work address</span>;
    if (u.requestedAt) return <span className="mc-badge mc-badge--warn">waiting — tried Google sign-in {when(u.requestedAt)}</span>;
    return <span className="mc-badge mc-badge--warn">not verified</span>;
  };
  return (
    <Panel title={<><ShieldCheck size={15} /> Google addresses</>}>
      <GoogleState g={settings?.google} />
      <p className="ml-muted" style={{ marginTop: 0 }}>A person can sign in with Google, and send mail from their own Gmail, only after you verify their address here. Before you verify, check that the address is their own work mailbox. Changing a login's address in Setup › Users clears its verification. Removing a verification also disconnects their Gmail at once and ends their sign-ins on every device (within 15 minutes at most); they can sign in again with their password.</p>
      <div className="ml-row" style={{ margin: "8px 0" }}>
        <input className="input" style={{ maxWidth: 320 }} placeholder="Find a user" value={q} onChange={(e) => setQ(e.target.value)} />
        {FILTERS.map(([k, label]) => <button key={k} className={`btn btn--sm${show === k ? " btn--primary" : ""}`} onClick={() => setShow(k)}>{label}{k === "waiting" && waiting ? ` (${waiting})` : ""}</button>)}
      </div>
      {!data ? <Skeleton height={120} /> : (
        <table className="mc-table">
          <thead><tr><th>Name</th><th>E-mail</th><th>Status</th><th /></tr></thead>
          <tbody>{rows.map((u) => (
            <tr key={u._id} data-user={u.email}>
              <td>{u.name}{!u.active && <span className="ml-muted"> (inactive)</span>}</td><td>{u.email}</td>
              <td>{status(u)}</td>
              <td>{can("admin.update") && (
                ask?.id === u._id ? (ask.kind === "verify" ? (
                  <div className="ml-row">
                    <span>Verify <strong>{u.email}</strong> for {u.name}?</span>
                    <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => verify(u)}>Yes, verify</button>
                    <button className="btn btn--sm" disabled={busy} onClick={close}>Cancel</button>
                  </div>
                ) : (
                  <div className="ml-row">
                    <input className="input" style={{ minWidth: 200 }} autoFocus placeholder="Reason (kept in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} />
                    <button className="btn btn--sm btn--danger" disabled={busy || reason.trim().length < 5} onClick={() => remove(u)}>Remove verification</button>
                    <button className="btn btn--sm" disabled={busy} onClick={close}>Cancel</button>
                  </div>
                )) : u.verified ? (
                  <button className="btn btn--sm" onClick={() => { setReason(""); setAsk({ id: u._id, kind: "remove" }); }}>Remove</button>
                ) : u.deliverable && u.workAddress ? (
                  <button className="btn btn--sm btn--primary" onClick={() => setAsk({ id: u._id, kind: "verify" })}>Verify</button>
                ) : null
              )}</td>
            </tr>))}
            {!rows.length && <tr><td colSpan={4} className="ml-muted">No logins match.</td></tr>}
          </tbody>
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
        <select className="input" value={f.entityType} onChange={(e) => setF({ ...f, entityType: e.target.value, page: 1 })}><option value="">All documents</option>{["Quotation", "ProformaInvoice", "PurchaseOrder", "SalesInvoice", "User"].map((t) => <option key={t} value={t}>{t === "User" ? "Test mails" : t}</option>)}</select>
        <select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value, page: 1 })}><option value="">Any status</option><option value="SENT">Sent</option><option value="FAILED">Failed</option><option value="SENDING">Sending</option></select>
        <input className="input" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value, page: 1 })} /><input className="input" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value, page: 1 })} />
      </div>
      <table className="mc-table">
        <thead><tr><th>When</th><th>Document</th><th>From</th><th>To / Cc</th><th>Subject</th><th>Status</th></tr></thead>
        <tbody>{rows.map((m) => (
          <Fragment key={m._id}>
            <tr style={{ cursor: "pointer" }} onClick={() => setOpen(open === m._id ? null : m._id)}>
              <td>{when(m.sentAt || m.createdAt)}{m.number ? <div className="ml-muted">{m.number}</div> : null}</td><td>{m.entityType === "User" ? "test mail" : `${m.entityType} ${m.entityNumber || ""}`}</td>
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
                {detail.bodyHtml ? <iframe title="Mail body" sandbox="" srcDoc={detail.bodyHtml} style={{ width: "100%", height: 260, border: "1px solid #e5e7eb", borderRadius: 8, background: "#fff" }} /> : <div className="ml-muted">Body not kept for this mail.</div>}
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
