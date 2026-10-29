import { api as __api } from "../../api/client.js";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BellRing, CalendarClock, History, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post, put } from "../../api/client.js";
import { PageHeader, Panel, Skeleton, Modal, Field, TextInput, TextArea, EmptyState, fmtDate, fmtNum, fmtMoney } from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useStoreAccess } from "./storeAccess.js";

/**
 * Overdue returns — every returnable gate pass still out, how late it is, what is pending, and
 * the reminders and escalations sent for it (services/gatePassReminders.js).
 *
 * The same screen on two paths so nobody is moved into another department's module: Store at
 * /inventory/overdue-returns (receives, moves dates), Finance at /accounts/overdue-returns.
 * Reminders go out on their own at the configured interval; "Remind now" sends one at once (at
 * most one an hour per pass). Settings: return days per reason and the reminder intervals.
 */

const VIEWS = [
  { key: "overdue", label: "Overdue", test: (r) => r.overdue },
  { key: "escalated", label: "Escalated", test: (r) => r.overdue && r.escalated },
  { key: "soon", label: "Due this week", test: (r) => r.dueSoon },
  { key: "all", label: "All out on RGP", test: () => true },
];
const REASON_LABEL = { JOB_WORK: "Job work", REPAIR: "Repair", CALIBRATION: "Calibration", PLATING: "Plating / coating", TRIAL: "Trial", EXHIBITION: "Exhibition", LOAN: "Loan", OTHER: "Other" };
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

function Tile({ label, value, hint, tone }) {
  return (
    <div className="panel" style={{ padding: "12px 14px", minWidth: 0 }}>
      <div className="muted" style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: ".06em" }}>{label}</div>
      <div className={tone === "risk" ? "tone-risk" : ""} style={{ fontSize: 22, fontWeight: 700, marginTop: 2 }}>{value}</div>
      {hint && <div className="muted" style={{ fontSize: 12 }}>{hint}</div>}
    </div>
  );
}

export default function OverdueReturns({ side = "store" }) {
  const toast = useToast();
  const access = useStoreAccess();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState("overdue");
  const [q, setQ] = useState("");
  const [historyOf, setHistoryOf] = useState(null);
  const [moving, setMoving] = useState(null);
  const [moveTo, setMoveTo] = useState({ date: "", reason: "" });
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, loading, reload } = useResource("/store/gate-passes/overdue-dashboard", { q: q || undefined });
  const { data: history, reload: reloadHistory } = useResource(historyOf ? `/store/gate-passes/${historyOf}/history` : null, undefined, { skip: !historyOf });
  const { data: settingsView, reload: reloadSettings } = useResource("/store/gate-passes/reminder-settings");
  const store = side === "store";

  /* A notification link opens the pass it is about. */
  useEffect(() => { const p = params.get("pass"); if (p) { setHistoryOf(p); setView("all"); } }, [params]);

  const rows = useMemo(() => (data?.rows || []).filter(VIEWS.find((v) => v.key === view).test), [data, view]);
  const sum = data?.summary || {};
  const s = settingsView?.settings;

  const run = async (fn, ok) => {
    setBusy(true);
    try { await fn(); if (ok) toast.success(ok); reload(); if (historyOf) reloadHistory(); }
    catch (err) { toast.error(err.message || "That did not work"); }
    finally { setBusy(false); }
  };
  const remind = (r) => run(async () => {
    const { data: out } = await post(`/store/gate-passes/${r._id}/remind`, {}, { silent: true });
    toast.success(`${out.escalated ? "Escalated" : "Reminder sent"} — ${out.recipients} told`);
  });
  const print = async (id) => {
    try {
      const res = await __api.get(`/print/gate-passes/${id}`, { responseType: "blob" });
      window.open(URL.createObjectURL(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" })), "_blank", "noopener");
    } catch (err) { toast.error(err?.message || "Could not open the PDF"); }
  };

  return (
    <>
      <PageHeader
        eyebrow={store ? "Store" : "Finance"}
        title="Overdue returns"
        subtitle="Returnable gate passes past their return date — what is still out, how late, and who has been told."
        actions={
          <>
            <button className="btn btn-ghost" onClick={reload} disabled={loading}><RefreshCw size={14} /> Refresh</button>
            <button className="btn btn-ghost" onClick={() => setEditing(s ? { ...s, defaultReturnDays: { ...s.defaultReturnDays }, reason: "" } : null)} disabled={!s}><Settings2 size={14} /> Settings</button>
            {store && <Link className="btn btn-ghost" to="/inventory/gate-passes">Gate passes</Link>}
          </>
        }
      />

      {loading && !data ? <Skeleton height={300} /> : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 14 }}>
            <Tile label="Overdue" value={fmtNum(sum.overdue || 0)} hint={`of ${fmtNum(sum.open || 0)} out on RGP`} tone={sum.overdue ? "risk" : undefined} />
            <Tile label="Escalated" value={fmtNum(sum.escalated || 0)} hint={s ? `after ${s.escalateAfterReminders} reminder(s)` : ""} tone={sum.escalated ? "risk" : undefined} />
            <Tile label="Due this week" value={fmtNum(sum.dueThisWeek || 0)} />
            <Tile label="Value overdue" value={fmtMoney(sum.overdueValue || 0)} hint="book value still out" />
            <Tile label="Oldest" value={`${fmtNum(sum.oldestDaysOverdue || 0)} d`} hint="days overdue" />
          </div>

          {s && (
            <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
              <BellRing size={12} style={{ verticalAlign: "-2px" }} /> {s.enabled ? `Store and Accounts are reminded ${s.firstReminderAfterDays ? `${s.firstReminderAfterDays} day(s) after` : "the day after"} the due date, then every ${s.repeatEveryDays} day(s); after ${s.escalateAfterReminders} reminder(s) the store and accounts managers and management are told too. Reminders stop when the material is back, the pass is written off or cancelled.` : "Automatic reminders are switched off (Settings)."}
            </div>
          )}

          <div className="row" style={{ gap: 10, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
            <div className="tabs">
              {VIEWS.map((v) => <button key={v.key} className={`tab${view === v.key ? " active" : ""}`} onClick={() => setView(v.key)}>{v.label}</button>)}
            </div>
            <input className="input" style={{ maxWidth: 260 }} placeholder="Pass, party or item" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search overdue returns" />
          </div>

          <Panel title={`${rows.length} pass(es)`} padded={false}>
            {!rows.length ? (
              <div style={{ padding: 24 }}><EmptyState title={view === "overdue" ? "Nothing overdue" : "Nothing here"} body={view === "overdue" ? "Every returnable pass is back or still within its date." : "Try another view."} /></div>
            ) : (
              <div className="table-wrap">
                <table className="grid-table">
                  <thead>
                    <tr><th>Pass</th><th>Party</th><th>Still out</th><th>Due back</th><th className="right">Overdue</th><th>Reminders</th><th className="right">Value out</th><th className="right">Action</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r._id}>
                        <td>
                          <div className="cell-key mono">{r.number}</div>
                          <div className="muted" style={{ fontSize: 12 }}>{fmtDate(r.date)} · {REASON_LABEL[r.reason] || r.reason}{r.deliveryChallanNumber ? ` · DC ${r.deliveryChallanNumber}` : ""}</div>
                          <button type="button" className="btn btn--ghost btn--sm" onClick={() => print(r._id)}>Print</button>
                        </td>
                        <td>{r.party}</td>
                        <td style={{ fontSize: 12 }}>
                          {r.pending.map((l) => <div key={l.line}>{l.sku} × <strong>{fmtNum(l.outstanding)}</strong>{l.uom ? ` ${l.uom}` : ""}{l.returned ? <span className="muted"> (of {fmtNum(l.quantity)})</span> : null}</div>)}
                        </td>
                        <td>{fmtDate(r.expectedReturnDate)}{r.returnDueSource === "DEFAULT" && <div className="muted" style={{ fontSize: 11 }}>default for reason</div>}</td>
                        <td className="right">
                          {r.overdue ? <span className="s-chip s-chip--sm s-chip--bad">{r.daysOverdue} d</span> : r.daysOverdue === 0 ? <span className="muted">due today</span> : <span className="muted">in {Math.abs(r.daysOverdue)} d</span>}
                        </td>
                        <td style={{ fontSize: 12 }}>
                          {r.reminders ? <>{r.reminders} sent{r.escalated && <span className="s-chip s-chip--sm s-chip--bad" style={{ marginLeft: 6 }}>escalated</span>}<div className="muted">last {when(r.lastReminderAt)}</div></> : <span className="muted">none yet</span>}
                          {r.overdue && r.nextReminderAt && <div className="muted">next {when(r.nextReminderAt)}</div>}
                        </td>
                        <td className="right cell-num">{fmtMoney(r.pendingValue)}</td>
                        <td className="right">
                          <div className="row" style={{ gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                            <button className="btn btn-sm btn-ghost" title="History" onClick={() => setHistoryOf(r._id)}><History size={12} /></button>
                            {r.overdue && access.mayRemind && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => remind(r)}><BellRing size={12} /> Remind now</button>}
                            {store && access.mayMoveReturnDate && <button className="btn btn-sm btn-ghost" onClick={() => { setMoving(r); setMoveTo({ date: "", reason: "" }); }}><CalendarClock size={12} /> Move date</button>}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 14, marginTop: 14 }}>
            <Panel title="Overdue by party">
              {(data?.byParty || []).length ? (
                <table className="grid-table"><tbody>
                  {data.byParty.map((p) => <tr key={p.party}><td>{p.party}</td><td className="right">{p.passes} pass(es)</td><td className="right">{fmtMoney(p.pendingValue)}</td><td className="right muted">oldest {p.oldestDays} d</td></tr>)}
                </tbody></table>
              ) : <div className="muted">Nobody is late.</div>}
            </Panel>
            <Panel title="Reminders and escalations (latest)">
              {(data?.history || []).length ? (
                <div className="stack" style={{ gap: 6, maxHeight: 460, overflowY: "auto" }}>
                  {data.history.map((h, i) => (
                    <div key={i} style={{ fontSize: 12 }}>
                      <strong className={h.escalated ? "tone-risk" : ""}>{h.escalated ? "Escalated" : h.daysOverdue ? "Reminder" : "Note"}</strong> · <button className="btn btn--ghost btn--sm" style={{ padding: 0 }} onClick={() => setHistoryOf(h.gatePass)}>{h.number}</button> · {h.party} · {when(h.at)}
                      <div className="muted">{h.daysOverdue ? `${h.daysOverdue} d overdue, ${fmtNum(h.pendingQty)} still out, ${h.recipients} told — ${h.byName || "Automatic"}` : h.note}</div>
                    </div>
                  ))}
                </div>
              ) : <div className="muted">No reminders sent yet.</div>}
            </Panel>
          </div>
        </>
      )}

      {/* History of one pass: what is out, returns, every reminder and escalation. */}
      <Modal open={Boolean(historyOf)} onClose={() => { setHistoryOf(null); if (params.get("pass")) setParams({}); }} title={`History — ${history?.number || ""}`}
        footer={<button className="btn" onClick={() => { setHistoryOf(null); if (params.get("pass")) setParams({}); }}>Close</button>}>
        {!history ? <Skeleton height={140} /> : (
          <div className="stack" style={{ gap: 12 }}>
            <div className="muted" style={{ fontSize: 13 }}>
              {history.party} · {String(history.status).toLowerCase()} · {String(history.returnStatus || "").toLowerCase()} · due back {fmtDate(history.expectedReturnDate)}{history.overdue ? ` — ${history.daysOverdue} d overdue` : ""}
            </div>
            {history.overdue && <div className="banner tone-risk"><TriangleAlert size={14} /> Still out after its return date. {history.reminder?.count ? `${history.reminder.count} reminder(s) so far.` : "No reminder yet."}</div>}
            <div>
              <div className="eyebrow">Still out</div>
              {history.pending?.length ? history.pending.map((l) => <div key={l.line} style={{ fontSize: 13 }}>{l.sku} — {l.name}: <strong>{fmtNum(l.outstanding)}</strong> of {fmtNum(l.quantity)} {l.uom} · {fmtMoney(l.value)}</div>) : <div className="muted" style={{ fontSize: 13 }}>Nothing.</div>}
            </div>
            <div>
              <div className="eyebrow">Returns</div>
              {history.returns?.length ? history.returns.map((r, i) => <div key={i} style={{ fontSize: 13 }}>{fmtDate(r.date)} · {r.lines.reduce((t, l) => t + Number(l.quantity || 0), 0)} received{r.documentNo ? ` · ${r.documentNo}` : ""}{r.receivedBy ? ` · ${r.receivedBy}` : ""}</div>) : <div className="muted" style={{ fontSize: 13 }}>None yet.</div>}
            </div>
            <div>
              <div className="eyebrow">Escalation history</div>
              {history.reminders?.length ? history.reminders.map((r, i) => (
                <div key={i} style={{ fontSize: 13, padding: "4px 0", borderBottom: "1px solid var(--line, #eee)" }}>
                  <strong className={r.escalated ? "tone-risk" : ""}>{r.escalated ? "Escalated" : r.daysOverdue ? `Reminder` : "Date moved"}</strong> · {when(r.at)} · {r.byName || "Automatic"}
                  <div className="muted">{r.daysOverdue ? `${r.daysOverdue} d overdue · ${fmtNum(r.pendingQty)} still out (${fmtMoney(r.pendingValue)}) · ${r.recipients} told` : ""}{r.note ? `${r.daysOverdue ? " · " : ""}${r.note}` : ""}</div>
                </div>
              )) : <div className="muted" style={{ fontSize: 13 }}>No reminders sent.</div>}
            </div>
          </div>
        )}
      </Modal>

      {/* Move the return date (Store), with a reason; reminders restart from it. */}
      <Modal open={Boolean(moving)} onClose={() => setMoving(null)} title={`New return date — ${moving?.number || ""}`}
        footer={<><button className="btn" onClick={() => setMoving(null)}>Cancel</button>
          <button className="btn btn-signal" disabled={busy || !moveTo.date || moveTo.reason.trim().length < 5} onClick={() => run(async () => { await post(`/store/gate-passes/${moving._id}/return-date`, { expectedReturnDate: moveTo.date, reason: moveTo.reason }, { silent: true }); setMoving(null); }, "Return date moved — reminders restart from it")}>Move date</button></>}>
        <p className="hint" style={{ marginTop: 0 }}>Due back {fmtDate(moving?.expectedReturnDate)}. A new date agreed with the party starts the reminders again; the history keeps the old date and why it moved.</p>
        <Field label="New return date"><TextInput type="date" value={moveTo.date} onChange={(e) => setMoveTo({ ...moveTo, date: e.target.value })} /></Field>
        <Field label="Reason (at least 5 characters)"><TextArea rows={2} value={moveTo.reason} onChange={(e) => setMoveTo({ ...moveTo, reason: e.target.value })} placeholder="Plating vendor confirmed a second coat; back by the 20th." /></Field>
      </Modal>

      {/* Settings: read by everyone here, changed by the store manager or Setup. */}
      <Modal open={Boolean(editing)} onClose={() => setEditing(null)} title="Return reminders — settings"
        footer={<><button className="btn" onClick={() => setEditing(null)}>Close</button>
          {access.mayEditReminderSettings && <button className="btn btn-signal" disabled={busy || String(editing?.reason || "").trim().length < 5} onClick={() => run(async () => {
            const { reason, ...settings } = editing;
            await put("/store/gate-passes/reminder-settings", { settings, reason }, { silent: true });
            setEditing(null); reloadSettings();
          }, "Settings saved")}>Save</button>}</>}>
        {editing && (
          <div className="stack" style={{ gap: 10 }}>
            {!access.mayEditReminderSettings && <div className="banner tone-info">Read-only — the store manager (inventory.approve) or Setup changes these.</div>}
            <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={editing.enabled} disabled={!access.mayEditReminderSettings} onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })} /> Send overdue reminders automatically</label>
            <div className="field-row">
              <Field label="First reminder, days after due"><TextInput type="number" min="0" max="60" value={editing.firstReminderAfterDays} disabled={!access.mayEditReminderSettings} onChange={(e) => setEditing({ ...editing, firstReminderAfterDays: e.target.value })} /></Field>
              <Field label="Then every (days)"><TextInput type="number" min="1" max="30" value={editing.repeatEveryDays} disabled={!access.mayEditReminderSettings} onChange={(e) => setEditing({ ...editing, repeatEveryDays: e.target.value })} /></Field>
              <Field label="Escalate after (reminders)"><TextInput type="number" min="1" max="20" value={editing.escalateAfterReminders} disabled={!access.mayEditReminderSettings} onChange={(e) => setEditing({ ...editing, escalateAfterReminders: e.target.value })} /></Field>
            </div>
            <div className="eyebrow">Return due — days from the pass date, when the store leaves the date blank</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 8 }}>
              {Object.keys(REASON_LABEL).map((k) => (
                <Field key={k} label={REASON_LABEL[k]}><TextInput type="number" min="1" max="365" value={editing.defaultReturnDays[k]} disabled={!access.mayEditReminderSettings} onChange={(e) => setEditing({ ...editing, defaultReturnDays: { ...editing.defaultReturnDays, [k]: e.target.value } })} /></Field>
              ))}
            </div>
            {access.mayEditReminderSettings && <Field label="Why the change (at least 5 characters)"><TextInput value={editing.reason} onChange={(e) => setEditing({ ...editing, reason: e.target.value })} /></Field>}
            {(settingsView?.history || []).length > 0 && (
              <div>
                <div className="eyebrow">Changes</div>
                {settingsView.history.map((h, i) => <div key={i} className="muted" style={{ fontSize: 12 }}>{when(h.at)} · {h.by || "—"} · {h.reason}</div>)}
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
