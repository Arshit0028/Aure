import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CircleAlert, Phone, Mail, HandCoins, CalendarClock, Landmark, Workflow } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, Drawer, Field, TextInput, TextArea, Skeleton, fmtDate, fmtDateTime, fmtMoney } from "../../components/primitives.jsx";
import { useRunner, words } from "../o2c/common.jsx";
import "../../styles/o2c.css";
import "../../styles/payment-followup.css";

/**
 * Sales › Payment follow-up.
 *
 * The receivables desk's invoices and follow-up log (Finance › Receivables follow-up), arranged
 * the way a salesperson chases: by customer. Who to ring today, what each customer owes and how
 * old it is, what was said last time, what was promised and whether it was kept. One call is
 * recorded once, against every invoice it covered. Nothing here books money or changes an
 * invoice — receipts are recorded on Receipts & advances, and formal reminders go from Accounts.
 * Server: /api/sales/payment-follow-ups (services/o2c/collections.js).
 */
const BUCKET_TONE = { NOT_DUE: "neutral", D1_30: "signal", D31_60: "warn", D61_90: "alert", D90_PLUS: "alert" };
const OUTCOME_LABEL = { PROMISED: "Promised to pay", PART_PAYMENT_PROMISED: "Part payment promised", DISPUTE: "Dispute", NO_RESPONSE: "No response", PAID_CLAIMED: "Says it is paid", ESCALATED: "Escalated", REMINDER_SENT: "Reminder sent", OTHER: "Other" };
const OUTCOME_TONE = { PROMISED: "ok", PART_PAYMENT_PROMISED: "ok", DISPUTE: "alert", ESCALATED: "alert", NO_RESPONSE: "warn" };
const VIEWS = [["today", "To chase today"], ["customers", "By customer"], ["invoices", "By invoice"], ["promises", "Promises"]];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const overPill = (days, bucket) => <StatusPill value={days ? `${days} days over` : "not due"} tone={BUCKET_TONE[bucket] || "neutral"} />;
const whenNext = (d) => (d == null ? "" : d < 0 ? `${-d} day${d === -1 ? "" : "s"} late` : d === 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`);

export default function PaymentFollowUps() {
  const [sp, setSp] = useSearchParams();
  const view = VIEWS.some(([k]) => k === sp.get("view")) ? sp.get("view") : "today";
  const mine = sp.get("mine") === "true";
  const search = sp.get("search") || "";
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); setShown(PAGE); };
  const typing = useRef(null);
  /*
   * The invoice list is the only view that reads the invoice rows, and it shows a page at a time.
   * The tiles and the customer list are worked out on the server from every open invoice, so they
   * are the same figures whichever page is on screen.
   */
  const PAGE = 50;
  const [shown, setShown] = useState(PAGE);
  const want = view === "invoices" ? shown : PAGE;
  const { data, meta, loading, error, reload } = useResource("/sales/payment-follow-ups", { search: search || undefined, mine: mine ? "true" : undefined, limit: want }, { live: ["SalesInvoice", "CustomerReceipt", "PaymentFollowUp"] });
  const [openCustomer, setOpenCustomer] = useState(sp.get("customer") || null);
  const s = meta?.summary || {};
  const customers = data?.customers || [];
  const rows = data?.rows || [];
  const promises = data?.promises || [];
  const today = customers.filter((c) => c.due);
  const list = view === "today" ? today : customers;
  const tiles = [
    { key: "today", label: "To chase today", value: s.chaseToday?.customers ?? 0, sub: `${fmtMoney(s.chaseToday?.amount || 0)} outstanding`, plain: true, alert: (s.chaseToday?.customers || 0) > 0 },
    { key: "customers", label: "Overdue", value: fmtMoney(s.overdue || 0), sub: `${s.overdueInvoices || 0} invoice(s)`, alert: (s.overdue || 0) > 0 },
    { key: "promises", label: "Promised this week", value: fmtMoney(s.promisedThisWeek?.amount || 0), sub: `${s.promisedThisWeek?.count || 0} promise(s)` },
    { key: "promises", label: "Promises missed", value: fmtMoney(s.missedPromises?.amount || 0), sub: `${s.missedPromises?.count || 0} missed`, alert: (s.missedPromises?.count || 0) > 0 },
    { key: "invoices", label: "Outstanding", value: fmtMoney(s.outstanding || 0), sub: `${s.invoices || 0} invoice(s) · ${s.customers || 0} customer(s)` },
  ];
  return (
    <>
      <PageHeader eyebrow="Sales" title="Payment follow-up"
        subtitle={`Who to ring about money, what they owe and what they promised${s.neverChased?.count ? ` — ${s.neverChased.count} overdue invoice(s) nobody has chased yet` : ""}`} />
      <div className="o2c-tiles pfu-tiles" role="group" aria-label="Collections">
        {tiles.map((t, i) => (
          <button key={i} type="button" className={`o2c-tile${view === t.key ? " is-on" : ""}${t.alert ? " is-alert" : ""}`} onClick={() => set("view", t.key === "today" ? "" : t.key)} aria-pressed={view === t.key}>
            <span className="o2c-tile__label">{t.label}</span>
            <span className="o2c-tile__value">{t.value}</span>
            <span className="o2c-tile__sub">{t.sub}</span>
          </button>
        ))}
      </div>
      <div className="o2c-toolbar">
        <input className="input" type="search" placeholder="Customer or invoice number…" defaultValue={search} aria-label="Search customers and invoices"
          onChange={(e) => { const v = e.target.value.trim(); clearTimeout(typing.current); typing.current = setTimeout(() => set("search", v), 300); }} />
        <div className="o2c-chips pfu-views" role="tablist" aria-label="View">
          {VIEWS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={view === k} className={`o2c-chip${view === k ? " is-on" : ""}`} onClick={() => set("view", k === "today" ? "" : k)}>{label}{k === "today" && today.length ? <b>{today.length}</b> : null}</button>)}
        </div>
        <label className="o2c-chip pfu-mine"><input type="checkbox" checked={mine} onChange={(e) => set("mine", e.target.checked ? "true" : "")} /> Mine only</label>
      </div>
      <Panel padded={false}>
        {error && !data ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Payment follow-up could not be loaded."}</div>
          : loading && !data ? <TableSkeleton rows={6} cols={6} />
            : view === "promises" ? <Promises list={promises} onOpen={setOpenCustomer} />
              : view === "invoices" ? <Invoices rows={rows} total={meta?.rowCount ?? rows.length} busy={Boolean(data) && loading} onMore={() => setShown((n) => n + PAGE)} onOpen={setOpenCustomer} />
                : !list.length ? <EmptyState title={view === "today" ? "Nobody to chase today" : "Nothing outstanding"} body={view === "today" ? (customers.length ? "No follow-up has fallen due and nothing is overdue. The other views show what is still open." : "Every posted invoice is paid.") : search || mine ? "No customer matches these filters." : "Every posted invoice is paid."} />
                  : <Customers list={list} onOpen={setOpenCustomer} />}
      </Panel>
      {openCustomer && <CustomerDrawer id={openCustomer} onClose={() => setOpenCustomer(null)} onChanged={reload} />}
    </>
  );
}

function Customers({ list, onOpen }) {
  return (
    <div className="table-wrap"><table className="grid-table o2c-table">
      <thead><tr><th>Customer</th><th className="num">Outstanding</th><th>Oldest</th><th>Last contact</th><th>Promise</th><th>Next</th></tr></thead>
      <tbody>{list.map((c) => (
        <tr key={c.customer?._id} className="o2c-row" tabIndex={0} onClick={() => onOpen(c.customer._id)} onKeyDown={(e) => { if (e.key === "Enter") onOpen(c.customer._id); }}>
          <td data-label="Customer"><b>{c.customer?.name || "—"}</b>
            <div className="o2c-muted o2c-small">{c.invoices} invoice(s){c.customer?.contactPerson ? ` · ${c.customer.contactPerson}` : ""}{c.customer?.phone ? ` · ${c.customer.phone}` : ""}</div>
            {c.owners?.length > 0 && <div className="o2c-muted o2c-small">{c.owners.join(", ")}</div>}</td>
          <td data-label="Outstanding" className="num"><b>{fmtMoney(c.outstanding)}</b>{c.overdue > 0 && <div className="pfu-over o2c-small">{fmtMoney(c.overdue)} overdue</div>}</td>
          <td data-label="Oldest">{overPill(c.oldestDays, c.bucket)}{c.neverChased > 0 && <div className="pfu-over o2c-small">{c.neverChased} never chased</div>}</td>
          <td data-label="Last contact" className="o2c-small">{c.lastFollowUp ? <>{words(c.lastFollowUp.kind)} · {OUTCOME_LABEL[c.lastFollowUp.outcome] || words(c.lastFollowUp.outcome)}<div className="o2c-muted">{fmtDate(c.lastFollowUp.at)} · {c.lastFollowUp.byName}</div></> : <span className="o2c-muted">not contacted yet</span>}</td>
          <td data-label="Promise" className="o2c-small">
            {c.missed && <div className="pfu-over">Missed: {fmtMoney(c.missed.amount)} by {fmtDate(c.missed.date)}</div>}
            {c.promise && <div>{fmtMoney(c.promise.amount)} by {fmtDate(c.promise.date)}</div>}
            {!c.missed && !c.promise && <span className="o2c-muted">—</span>}</td>
          <td data-label="Next" className="o2c-small">{c.nextFollowUpOn ? <>{fmtDate(c.nextFollowUpOn)}<div className={c.daysToNext < 0 ? "pfu-over" : "o2c-muted"}>{whenNext(c.daysToNext)}</div></> : "—"}{c.due && <div><StatusPill value="chase" tone="signal" /></div>}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function Invoices({ rows, total = rows.length, busy = false, onMore, onOpen }) {
  if (!rows.length) return <EmptyState title="Nothing outstanding" body="Every posted invoice is paid." />;
  const more = total > rows.length;
  return (
    <>
    <div className="table-wrap"><table className="grid-table o2c-table">
      <thead><tr><th>Invoice</th><th>Customer</th><th className="num">Outstanding</th><th>Due</th><th>Last follow-up</th><th>Next</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r._id} className="o2c-row" tabIndex={0} onClick={() => onOpen(r.customer?._id)} onKeyDown={(e) => { if (e.key === "Enter") onOpen(r.customer?._id); }}>
          <td data-label="Invoice"><b>{r.number}</b><div className="o2c-muted o2c-small">{fmtDate(r.date)}{r.salesOrder?.number ? ` · ${r.salesOrder.number}` : ""}</div></td>
          <td data-label="Customer">{r.customer?.name || "—"}{r.owner?.name && <div className="o2c-muted o2c-small">{r.owner.name}</div>}</td>
          <td data-label="Outstanding" className="num"><b>{fmtMoney(r.outstanding)}</b><div className="o2c-muted o2c-small">of {fmtMoney(r.grandTotal)}</div></td>
          <td data-label="Due">{fmtDate(r.dueDate)}<div>{overPill(r.daysOverdue, r.bucket)}</div></td>
          <td data-label="Last follow-up" className="o2c-small">{r.lastFollowUp ? <>{words(r.lastFollowUp.kind)} · {OUTCOME_LABEL[r.lastFollowUp.outcome] || words(r.lastFollowUp.outcome)}<div className="o2c-muted">{fmtDate(r.lastFollowUp.at)} · {r.lastFollowUp.byName}</div></> : <span className="o2c-muted">none yet</span>}
            {r.promise && <div className={r.promise.broken ? "pfu-over" : "o2c-muted"}>Promise {fmtMoney(r.promise.amount)} by {fmtDate(r.promise.date)}{r.promise.broken ? " — missed" : ""}</div>}</td>
          <td data-label="Next" className="o2c-small">{r.nextFollowUpOn ? fmtDate(r.nextFollowUpOn) : "—"}{r.due && <div><StatusPill value="chase" tone="signal" /></div>}</td>
        </tr>
      ))}</tbody>
    </table></div>
    {/* A plant can have thousands of open invoices; the list draws fifty at a time so the screen
        stays quick, and says plainly how many there are in all. */}
    {more && (
      <div className="o2c-more">
        <span className="o2c-muted o2c-small">Showing {rows.length} of {total} invoice(s)</span>
        <button type="button" className="btn btn--ghost" onClick={onMore} disabled={busy}>{busy ? "Loading…" : `Show ${Math.min(50, total - rows.length)} more`}</button>
      </div>
    )}
    </>
  );
}

function Promises({ list, onOpen }) {
  if (!list.length) return <EmptyState title="No promise on record" body="A promise is recorded with a follow-up: the date the customer gave and the amount." />;
  return (
    <div className="table-wrap"><table className="grid-table o2c-table">
      <thead><tr><th>Promised for</th><th>Customer</th><th>Invoice</th><th className="num">Promised</th><th className="num">Still outstanding</th><th>Status</th></tr></thead>
      <tbody>{list.map((p) => (
        <tr key={p.invoice._id} className="o2c-row" tabIndex={0} onClick={() => onOpen(p.customer?._id)} onKeyDown={(e) => { if (e.key === "Enter") onOpen(p.customer?._id); }}>
          <td data-label="Promised for"><b>{fmtDate(p.date)}</b><div className={p.broken ? "pfu-over o2c-small" : "o2c-muted o2c-small"}>{whenNext(p.daysToGo)}</div></td>
          <td data-label="Customer">{p.customer?.name || "—"}{p.owner?.name && <div className="o2c-muted o2c-small">{p.owner.name}</div>}</td>
          <td data-label="Invoice">{p.invoice.number}</td>
          <td data-label="Promised" className="num"><b>{fmtMoney(p.amount)}</b></td>
          <td data-label="Still outstanding" className="num">{fmtMoney(p.outstanding)}</td>
          <td data-label="Status"><StatusPill value={p.broken ? "missed" : p.daysToGo === 0 ? "due today" : "to come"} tone={p.broken ? "alert" : p.daysToGo === 0 ? "signal" : "neutral"} /></td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function CustomerDrawer({ id, onClose, onChanged }) {
  const { can } = useAuth();
  const { data: v, loading, error, reload } = useResource(`/sales/payment-follow-ups/customers/${id}`);
  const { busy, run } = useRunner(() => { reload(); onChanged(); });
  const [form, setForm] = useState(false);
  const c = v?.customer;
  const pos = v?.position || {};
  const mayRecord = can("sales.update", "accounts.update");
  const history = useMemo(() => groupHistory(v?.history || []), [v]);
  return (
    <Drawer open onClose={onClose} width={680} title={c ? c.name : "Customer"}
      subtitle={c ? `${fmtMoney(pos.outstanding || 0)} outstanding on ${pos.invoices || 0} invoice(s)${pos.overdue ? ` · ${fmtMoney(pos.overdue)} overdue, oldest ${pos.oldestDays} days` : ""}` : ""}>
      {error && !v ? <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This customer could not be loaded."}</div>
        : loading && !v ? <Skeleton height={220} /> : !v ? null : (
          <>
            <div className="pfu-contact">
              {c.contactPerson && <span><b>{c.contactPerson}</b></span>}
              {c.phone && <a href={`tel:${c.phone}`}><Phone size={13} aria-hidden="true" /> {c.phone}</a>}
              {c.email && <a href={`mailto:${c.email}`}><Mail size={13} aria-hidden="true" /> {c.email}</a>}
              <span className="o2c-muted">Terms {c.paymentTermDays ?? 30} days{c.creditLimit ? ` · limit ${fmtMoney(c.creditLimit)}` : ""}</span>
              {c.creditHold && <StatusPill value="credit hold" tone="alert" />}
              {c.salesOwner?.name && <span className="o2c-muted">Account: {c.salesOwner.name}</span>}
            </div>
            {v.unappliedTotal > 0 && (
              <div className="pfu-note"><Landmark size={14} aria-hidden="true" /> {fmtMoney(v.unappliedTotal)} received and not yet applied to an invoice ({v.unapplied.map((r) => r.number).join(", ")}) — Accounts applies it; the outstanding above does not count it yet.</div>
            )}
            <div className="dsk-actions" style={{ margin: "10px 0" }}>
              {mayRecord && v.invoices.length > 0 && <button className="btn btn--primary" disabled={busy} onClick={() => setForm(true)}><Phone size={14} /> Record a follow-up</button>}
              {can("sales.create", "accounts.create") && <Link className="btn" to={`/sales/receipts?customer=${c._id}`}><HandCoins size={14} /> Receipts &amp; advances</Link>}
            </div>
            {form && <ConversationForm v={v} busy={busy} onCancel={() => setForm(false)}
              onSubmit={(b) => run(() => post(`/sales/payment-follow-ups/customers/${id}/follow-ups`, b, { notify: "Follow-up recorded" }), { close: () => setForm(false) })} />}

            <h3 className="pfu-h">Open invoices</h3>
            {!v.invoices.length ? <p className="o2c-muted">Nothing outstanding.</p> : (
              <div className="table-wrap"><table className="grid-table o2c-table pfu-inv">
                <thead><tr><th>Invoice</th><th className="num">Outstanding</th><th>Due</th><th>Promise</th><th /></tr></thead>
                <tbody>{v.invoices.map((r) => (
                  <tr key={r._id}>
                    <td data-label="Invoice"><b>{r.number}</b><div className="o2c-muted o2c-small">{fmtDate(r.date)}{r.salesOrder?.number ? ` · ${r.salesOrder.number}` : ""}</div></td>
                    <td data-label="Outstanding" className="num"><b>{fmtMoney(r.outstanding)}</b><div className="o2c-muted o2c-small">of {fmtMoney(r.grandTotal)}</div></td>
                    <td data-label="Due">{fmtDate(r.dueDate)}<div>{overPill(r.daysOverdue, r.bucket)}</div></td>
                    <td data-label="Promise" className="o2c-small">{r.promise ? <span className={r.promise.broken ? "pfu-over" : ""}>{fmtMoney(r.promise.amount)} by {fmtDate(r.promise.date)}{r.promise.broken ? " — missed" : ""}</span> : <span className="o2c-muted">—</span>}
                      {r.reminders > 0 && <div className="o2c-muted">{r.reminders} reminder(s) sent</div>}</td>
                    <td>{r.salesOrder?._id && <Link className="btn btn--ghost btn--sm" to={`/o2c/orders/${r.salesOrder._id}`} title="Order workflow"><Workflow size={13} aria-label="Order workflow" /></Link>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}

            <h3 className="pfu-h">What was said</h3>
            {!history.length ? <p className="o2c-muted">No follow-up yet.</p> : (
              <ul className="o2c-list">{history.map((h) => (
                <li key={h.key}>
                  <div className="o2c-list__head"><b>{h.kind === "REMINDER" ? `${h.reminderNumber} · level ${h.reminderLevel}` : words(h.kind)}</b>
                    <StatusPill value={OUTCOME_LABEL[h.outcome] || words(h.outcome)} tone={OUTCOME_TONE[h.outcome] || "neutral"} /></div>
                  <div className="o2c-small" style={{ whiteSpace: "pre-wrap" }}>{h.remarks}</div>
                  {h.promised > 0 && <div className="o2c-small">Promised {fmtMoney(h.promised)} by {fmtDate(h.promisedDate)}</div>}
                  <div className="o2c-muted o2c-small">{fmtDateTime(h.at)} · {h.byName || "—"}{h.contactPerson ? ` · spoke to ${h.contactPerson}` : ""}{h.nextFollowUpOn ? ` · next ${fmtDate(h.nextFollowUpOn)}` : ""}</div>
                  <div className="o2c-muted o2c-small">{h.invoices.map((i) => `${i.number}${i.promised ? ` ${fmtMoney(i.promised)}` : ""}`).join(" · ")}</div>
                </li>
              ))}</ul>
            )}
            {v.lastReceipts?.length > 0 && <>
              <h3 className="pfu-h">Last receipts</h3>
              <p className="o2c-small o2c-muted" style={{ margin: 0 }}>{v.lastReceipts.map((r) => `${r.number} ${fmtMoney(r.amount)} on ${fmtDate(r.date)}`).join(" · ")}</p>
            </>}
          </>
        )}
    </Drawer>
  );
}

/** One entry per conversation: the rows a single call wrote share a key; an older row stands alone. */
function groupHistory(rows) {
  const out = []; const seen = new Map();
  for (const r of rows) {
    const key = r.conversation || r._id;
    if (!seen.has(key)) {
      const lead = { key, kind: r.kind, outcome: r.outcome, remarks: r.remarks, at: r.at, byName: r.byName, contactPerson: r.contactPerson, nextFollowUpOn: r.nextFollowUpOn, promisedDate: r.promisedDate, promised: 0, reminderNumber: r.reminderNumber, reminderLevel: r.reminderLevel, invoices: [] };
      seen.set(key, lead); out.push(lead);
    }
    const g = seen.get(key);
    g.invoices.push({ number: r.invoiceNumber, promised: r.promisedAmount || 0 });
    g.promised = r2(g.promised + Number(r.promisedAmount || 0));
    if (r.promisedDate && !g.promisedDate) g.promisedDate = r.promisedDate;
    /* The conversation reads as its strongest outcome: a promise, where one invoice carried it. */
    if (["PROMISED", "PART_PAYMENT_PROMISED"].includes(r.outcome) && g.outcome === "OTHER") { g.outcome = r.outcome; g.remarks = r.remarks; }
    if (g.outcome === "PROMISED" && r.outcome === "PART_PAYMENT_PROMISED") g.outcome = "PART_PAYMENT_PROMISED";
  }
  return out;
}

function ConversationForm({ v, busy, onCancel, onSubmit }) {
  const overdue = v.invoices.filter((r) => r.daysOverdue > 0).map((r) => r._id);
  const [picks, setPicks] = useState(() => new Set(overdue.length ? overdue : v.invoices.map((r) => r._id)));
  const [f, setF] = useState({ kind: "CALL", outcome: "PROMISED", contactPerson: v.customer?.contactPerson || "", promisedDate: "", promisedAmount: "", nextFollowUpOn: "", remarks: "" });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const promise = ["PROMISED", "PART_PAYMENT_PROMISED"].includes(f.outcome);
  const part = f.outcome === "PART_PAYMENT_PROMISED";
  const today = new Date().toISOString().slice(0, 10);
  const chosen = v.invoices.filter((r) => picks.has(r._id)).sort((a, b) => new Date(a.dueDate || 0) - new Date(b.dueDate || 0));
  const total = r2(chosen.reduce((t, r) => t + r.outstanding, 0));
  /* The same spread the server makes: oldest due first. Shown before saving, so nothing is a surprise. */
  const spread = useMemo(() => {
    if (!part) return null;
    let left = r2(f.promisedAmount);
    /* Nothing to spread until the amount is a part of what is owed. */
    if (!(left > 0) || left >= total - 0.005) return null;
    return chosen.map((r) => {
      if (left >= r.outstanding - 0.005) { left = r2(left - r.outstanding); return { number: r.number, amount: r.outstanding, cover: "in full" }; }
      if (left > 0.005) { const a = left; left = 0; return { number: r.number, amount: a, cover: "in part" }; }
      return { number: r.number, amount: 0, cover: "nothing promised" };
    });
  }, [part, f.promisedAmount, total, chosen.map((r) => r._id).join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const amountOk = !part || (Number(f.promisedAmount) > 0 && Number(f.promisedAmount) < total - 0.005);
  const ok = chosen.length > 0 && f.remarks.trim().length >= 5 && (!promise || f.promisedDate) && amountOk;
  const toggle = (id) => setPicks((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <div className="panel pfu-form">
      <fieldset className="pfu-picks">
        <legend>Which invoices was it about?</legend>
        {v.invoices.map((r) => (
          <label key={r._id} className="pfu-pick">
            <input type="checkbox" checked={picks.has(r._id)} onChange={() => toggle(r._id)} />
            <span><b>{r.number}</b> · {fmtMoney(r.outstanding)}</span>
            <span className="o2c-muted o2c-small">{r.daysOverdue ? `${r.daysOverdue} days over` : `due ${fmtDate(r.dueDate)}`}</span>
          </label>
        ))}
        <div className="o2c-small o2c-muted">{chosen.length} invoice(s) · {fmtMoney(total)}</div>
      </fieldset>
      <div className="o2c-form-grid">
        <Field label="How"><select className="select" value={f.kind} onChange={set("kind")}>{(v.kinds || []).map((k) => <option key={k} value={k}>{words(k)}</option>)}</select></Field>
        <Field label="What the customer said"><select className="select" value={f.outcome} onChange={set("outcome")}>{(v.outcomes || []).map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o] || words(o)}</option>)}</select></Field>
        <Field label="Spoke to"><TextInput value={f.contactPerson} onChange={set("contactPerson")} /></Field>
        {promise && <Field label="Pay by *"><TextInput type="date" min={today} value={f.promisedDate} onChange={set("promisedDate")} /></Field>}
        {part && <Field label="Amount promised (₹) *" hint={`Less than ${fmtMoney(total)}`}><TextInput numeric inputMode="decimal" value={f.promisedAmount} onChange={set("promisedAmount")} /></Field>}
        <Field label="Chase again on" hint={promise ? "Blank = the day after the promise" : undefined}><TextInput type="date" min={today} value={f.nextFollowUpOn} onChange={set("nextFollowUpOn")} /></Field>
      </div>
      {f.outcome === "PROMISED" && chosen.length > 0 && <p className="pfu-spread o2c-small"><CalendarClock size={13} aria-hidden="true" /> Recorded as {fmtMoney(total)} promised in full on {chosen.map((r) => r.number).join(", ")}.</p>}
      {spread && <p className="pfu-spread o2c-small"><CalendarClock size={13} aria-hidden="true" /> Oldest first: {spread.map((x) => `${x.number} ${x.amount ? `${fmtMoney(x.amount)} ${x.cover}` : x.cover}`).join(" · ")}.</p>}
      {part && Number(f.promisedAmount) >= total - 0.005 && total > 0 && <p className="pfu-over o2c-small">That is the whole outstanding on the invoices chosen — record it as “Promised to pay”.</p>}
      <Field label="Notes *" hint="At least 5 characters — the next person to chase reads it"><TextArea rows={2} value={f.remarks} onChange={set("remarks")} aria-required="true" /></Field>
      <div className="dsk-actions"><button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !ok} onClick={() => onSubmit({
          invoices: chosen.map((r) => r._id), kind: f.kind, outcome: f.outcome, remarks: f.remarks, contactPerson: f.contactPerson || undefined,
          promisedDate: promise ? f.promisedDate : undefined, promisedAmount: part ? Number(f.promisedAmount) : undefined, nextFollowUpOn: f.nextFollowUpOn || undefined,
        })}>Save follow-up</button></div>
    </div>
  );
}
