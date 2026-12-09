import { useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Phone, Send } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, Drawer, Field, TextInput, TextArea, Skeleton, fmtDate, fmtDateTime, fmtMoney } from "../../components/primitives.jsx";
import { useRunner, words } from "./common.jsx";

/**
 * Payment follow-up and ageing — O2C-703 … 705.
 * Every posted invoice with money outstanding, aged by its due date, with what the customer last
 * said and when to chase next. A follow-up records the contact and the promise; a reminder is the
 * formal letter (three levels), emailed through the mail centre when the customer has an address.
 */
const BUCKET_TONE = { NOT_DUE: "neutral", D1_30: "signal", D31_60: "warn", D61_90: "alert", D90_PLUS: "alert" };
const OUTCOME_LABEL = { PROMISED: "Promised to pay", PART_PAYMENT_PROMISED: "Part payment promised", DISPUTE: "Dispute", NO_RESPONSE: "No response", PAID_CLAIMED: "Says it is paid", ESCALATED: "Escalated", REMINDER_SENT: "Reminder sent", OTHER: "Other" };

export default function Receivables() {
  const [sp, setSp] = useSearchParams();
  const bucket = sp.get("bucket") || "";
  const due = sp.get("due") === "true";
  const search = sp.get("search") || "";
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  const { data, meta, loading, error, reload } = useResource("/accounts/receivables", { bucket: bucket || undefined, due: due ? "true" : undefined, search: search || undefined }, { live: ["SalesInvoice", "CustomerReceipt"] });
  const [openId, setOpenId] = useState(null);
  const rows = data || [];
  const totals = meta?.totals || {};
  return (
    <>
      <PageHeader eyebrow="Finance" title="Receivables follow-up" subtitle={`Payment follow-up, reminders and ageing — ${fmtMoney(meta?.outstanding || 0)} outstanding${meta?.dueToday ? ` · ${meta.dueToday} to chase today` : ""}`} />
      <div className="o2c-tiles" role="group" aria-label="Ageing">
        {(meta?.buckets || []).map((b) => (
          <button key={b.key} type="button" className={`o2c-tile${bucket === b.key ? " is-on" : ""}${["D61_90", "D90_PLUS"].includes(b.key) && totals[b.key]?.count ? " is-alert" : ""}`} onClick={() => set("bucket", bucket === b.key ? "" : b.key)} aria-pressed={bucket === b.key}>
            <span className="o2c-tile__label">{b.label}</span>
            <span className="o2c-tile__value">{fmtMoney(totals[b.key]?.outstanding || 0)}</span>
            <span className="o2c-tile__sub">{totals[b.key]?.count || 0} invoice(s)</span>
          </button>
        ))}
      </div>
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Invoice number or customer…" defaultValue={search} aria-label="Search invoices"
          onChange={(e) => { const v = e.target.value.trim(); clearTimeout(typing.current); typing.current = setTimeout(() => set("search", v), 300); }} />
        <label className="o2c-chip" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" checked={due} onChange={(e) => set("due", e.target.checked ? "true" : "")} /> To chase today</label>
      </div>
      <Panel padded={false}>
        {error && !rows.length ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Receivables could not be loaded."}</div>
          : loading && !rows.length ? <TableSkeleton rows={6} cols={6} />
            : !rows.length ? <EmptyState title="Nothing outstanding here" body={bucket || due || search ? "No invoice matches these filters." : "Every posted invoice is paid."} /> : (
              <div className="table-wrap"><table className="grid-table o2c-table">
                <thead><tr><th>Invoice</th><th>Customer</th><th className="num">Outstanding</th><th>Due</th><th>Last follow-up</th><th>Next</th></tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r._id} className="o2c-row" tabIndex={0} onClick={() => setOpenId(r._id)} onKeyDown={(e) => { if (e.key === "Enter") setOpenId(r._id); }}>
                    <td data-label="Invoice"><b>{r.number}</b><div className="o2c-muted o2c-small">{fmtDate(r.date)}{r.salesOrder?.number ? ` · ${r.salesOrder.number}` : ""}</div></td>
                    <td data-label="Customer">{r.customer?.name || "—"}</td>
                    <td data-label="Outstanding" className="num"><b>{fmtMoney(r.outstanding)}</b><div className="o2c-muted o2c-small">of {fmtMoney(r.grandTotal)}</div></td>
                    <td data-label="Due">{fmtDate(r.dueDate)}<div><StatusPill value={r.daysOverdue ? `${r.daysOverdue} days over` : "not due"} tone={BUCKET_TONE[r.bucket]} /></div></td>
                    <td data-label="Last follow-up" className="o2c-small">{r.lastFollowUp ? <>{words(r.lastFollowUp.kind)} · {OUTCOME_LABEL[r.lastFollowUp.outcome] || words(r.lastFollowUp.outcome)}<div className="o2c-muted">{fmtDate(r.lastFollowUp.at)} · {r.lastFollowUp.byName}</div></> : <span className="o2c-muted">none yet</span>}
                      {r.promise && <div className={r.promise.broken ? "" : "o2c-muted"} style={r.promise.broken ? { color: "var(--alert, #b91c1c)" } : undefined}>Promise {fmtMoney(r.promise.amount)} by {fmtDate(r.promise.date)}{r.promise.broken ? " — missed" : ""}</div>}
                      {r.reminders > 0 && <div className="o2c-muted">{r.reminders} reminder(s){r.lastReminder ? `, last ${r.lastReminder.number}` : ""}</div>}</td>
                    <td data-label="Next" className="o2c-small">{r.nextFollowUpOn ? fmtDate(r.nextFollowUpOn) : "—"}{r.due && <div><StatusPill value="chase" tone="signal" /></div>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
      </Panel>
      {openId && <InvoiceDrawer id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

function InvoiceDrawer({ id, onClose, onChanged }) {
  const { can } = useAuth();
  const { data: v, loading, reload } = useResource(`/accounts/receivables/invoices/${id}`);
  const { busy, run } = useRunner(() => { reload(); onChanged(); });
  const [mode, setMode] = useState(null);
  const inv = v?.invoice;
  const overdue = (v?.ageing?.daysOverdue || 0) > 0;
  return (
    <Drawer open onClose={onClose} width={620} title={inv ? `${inv.number} — ${inv.customer?.name || ""}` : "Invoice"}
      subtitle={inv ? `${fmtMoney(inv.outstanding)} outstanding of ${fmtMoney(inv.grandTotal)} · due ${fmtDate(v.ageing?.dueDate)}${overdue ? ` · ${v.ageing.daysOverdue} days over` : ""}` : ""}>
      {loading && !v ? <Skeleton height={200} /> : !v ? null : (
        <>
          <div className="dsk-actions" style={{ marginBottom: 10 }}>
            {can("accounts.update", "sales.update") && <button className="btn btn--primary" disabled={busy} onClick={() => setMode("follow")}><Phone size={14} /> Record a follow-up</button>}
            {can("accounts.update") && <button className="btn" disabled={busy || !overdue} title={overdue ? "" : "Not overdue yet"} onClick={() => setMode("remind")}><Send size={14} /> Send a reminder</button>}
            {inv.salesOrderNumber && <Link className="btn btn--ghost" to={`/o2c/orders/${inv.salesOrder}`}>Order workflow</Link>}
          </div>
          {mode === "follow" && <FollowUpForm v={v} busy={busy} onCancel={() => setMode(null)} onSubmit={(b) => run(() => post(`/accounts/receivables/invoices/${id}/follow-ups`, b, { notify: "Follow-up recorded" }), { close: () => setMode(null) })} />}
          {mode === "remind" && <ReminderForm inv={inv} busy={busy} onCancel={() => setMode(null)} onSubmit={(b) => run(() => post(`/accounts/receivables/invoices/${id}/reminder`, b, { notify: "Reminder recorded" }), { close: () => setMode(null) })} />}
          <h3 style={{ margin: "12px 0 6px" }}>History</h3>
          {!v.history.length ? <p className="o2c-muted">No follow-up yet.</p> : (
            <ul className="o2c-list">{v.history.map((h) => (
              <li key={h._id}>
                <div className="o2c-list__head"><b>{h.kind === "REMINDER" ? `${h.reminderNumber} · level ${h.reminderLevel}` : words(h.kind)}</b><StatusPill value={OUTCOME_LABEL[h.outcome] || words(h.outcome)} tone={h.outcome === "DISPUTE" || h.outcome === "ESCALATED" ? "alert" : h.outcome === "PROMISED" || h.outcome === "PART_PAYMENT_PROMISED" ? "ok" : "neutral"} /></div>
                <div className="o2c-small" style={{ whiteSpace: "pre-wrap" }}>{h.remarks}</div>
                {h.promisedDate && <div className="o2c-small">Promised {fmtMoney(h.promisedAmount)} by {fmtDate(h.promisedDate)}</div>}
                {h.kind === "REMINDER" && h.emailStatus && <div className="o2c-small o2c-muted">Email: {words(h.emailStatus)}{h.emailError ? ` — ${h.emailError}` : ""}</div>}
                {h.letter && <details className="o2c-small"><summary>Letter</summary><pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit" }}>{h.letter}</pre></details>}
                <div className="o2c-muted o2c-small">{fmtDateTime(h.at)} · {h.byName || "—"}{h.contactPerson ? ` · spoke to ${h.contactPerson}` : ""}{h.nextFollowUpOn ? ` · next ${fmtDate(h.nextFollowUpOn)}` : ""} · {h.daysOverdue ? `${h.daysOverdue} days over` : "not due"} then, {fmtMoney(h.outstanding)} outstanding</div>
              </li>
            ))}</ul>
          )}
        </>
      )}
    </Drawer>
  );
}

function FollowUpForm({ v, busy, onCancel, onSubmit }) {
  const [f, setF] = useState({ kind: "CALL", outcome: "PROMISED", contactPerson: v.invoice.customer?.contactPerson || "", promisedDate: "", promisedAmount: "", nextFollowUpOn: "", remarks: "" });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const promise = ["PROMISED", "PART_PAYMENT_PROMISED"].includes(f.outcome);
  const today = new Date().toISOString().slice(0, 10);
  const ok = f.remarks.trim().length >= 5 && (!promise || (f.promisedDate && (f.outcome === "PROMISED" || Number(f.promisedAmount) > 0)));
  return (
    <div className="panel" style={{ padding: 12, marginBottom: 10 }}>
      <div className="o2c-form-grid">
        <Field label="How"><select className="select" value={f.kind} onChange={set("kind")}>{(v.kinds || []).map((k) => <option key={k} value={k}>{words(k)}</option>)}</select></Field>
        <Field label="What the customer said"><select className="select" value={f.outcome} onChange={set("outcome")}>{(v.outcomes || []).map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o] || words(o)}</option>)}</select></Field>
        <Field label="Spoke to"><TextInput value={f.contactPerson} onChange={set("contactPerson")} /></Field>
        {promise && <Field label="Pay by *"><TextInput type="date" min={today} value={f.promisedDate} onChange={set("promisedDate")} /></Field>}
        {promise && <Field label={`Amount (₹)${f.outcome === "PART_PAYMENT_PROMISED" ? " *" : ""}`} hint={f.outcome === "PROMISED" ? "Blank = the full outstanding" : undefined}><TextInput numeric inputMode="decimal" value={f.promisedAmount} onChange={set("promisedAmount")} /></Field>}
        <Field label="Chase again on" hint={promise ? "Blank = the day after the promise" : undefined}><TextInput type="date" min={today} value={f.nextFollowUpOn} onChange={set("nextFollowUpOn")} /></Field>
      </div>
      <Field label="Notes *" hint="At least 5 characters"><TextArea rows={2} value={f.remarks} onChange={set("remarks")} aria-required="true" /></Field>
      <div className="dsk-actions"><button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !ok} onClick={() => onSubmit({ ...f, promisedDate: promise ? f.promisedDate : undefined, promisedAmount: promise && f.promisedAmount !== "" ? Number(f.promisedAmount) : undefined, nextFollowUpOn: f.nextFollowUpOn || undefined, contactPerson: f.contactPerson || undefined })}>Save follow-up</button></div>
    </div>
  );
}

function ReminderForm({ inv, busy, onCancel, onSubmit }) {
  const [email, setEmail] = useState(Boolean(inv.customer?.email));
  const [to, setTo] = useState(inv.customer?.email || "");
  /* Round 121: the mail leaves from the sender's own Gmail — say which, or why it cannot go yet. */
  const { data: me } = useResource("/mail/me");
  const blocked = email && me && !me.ready;
  return (
    <div className="panel" style={{ padding: 12, marginBottom: 10 }}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>The reminder is numbered and written for its level (reminder, second reminder, final notice). The final notice is escalated to management.</p>
      <label className="o2c-small"><input type="checkbox" checked={email} onChange={(e) => setEmail(e.target.checked)} /> Email it to the customer</label>
      {email && <Field label="To"><TextInput type="email" value={to} onChange={(e) => setTo(e.target.value)} /></Field>}
      {email && me && (me.ready
        ? <div className="o2c-small o2c-muted">Sent from your Gmail: {me.fromAddress}</div>
        : <div className="o2c-small" role="alert" style={{ color: "#9a3412" }}>{me.message} Untick “Email it to the customer” to record the reminder without a mail.</div>)}
      <div className="dsk-actions"><button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || (email && !to.trim()) || blocked} onClick={() => onSubmit({ email, to: email ? [to.trim()] : undefined })}>Send reminder</button></div>
    </div>
  );
}
