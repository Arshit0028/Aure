import { useEffect, useState } from "react";
import {
  Bell, Mail, CheckCircle2, ShieldCheck, RefreshCw, Database,
  Settings, AlertTriangle, Download, Upload, History,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { financeApi, fmtDate, fmtDateTime, errMsg, SEVERITY_META } from "./financeApi.js";

export default function FinanceGovernance() {
  const { can } = useAuth();
  const toast = useToast();

  const [tab, setTab] = useState("reminders");
  const [reminders, setReminders] = useState([]);
  const [reconcile, setReconcile] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [auditCheck, setAuditCheck] = useState(null);
  const [settings, setSettings] = useState(null);
  const [lookups, setLookups] = useState(null);
  const [syncResult, setSyncResult] = useState(null);
  const [snapshotCheck, setSnapshotCheck] = useState(null);
  const [busy, setBusy] = useState("");

  const loadAll = async () => {
    try {
      const [rem, rec, aud, setg, lk] = await Promise.all([
        financeApi.reminders(),
        financeApi.reconcile(),
        financeApi.audit({ limit: 80 }),
        financeApi.settings(),
        lookups ? Promise.resolve(lookups) : financeApi.lookups(),
      ]);
      setReminders(rem || []);
      setReconcile(rec);
      setAuditCheck(rec?.auditChain || null);
      setAuditLogs(aud || []);
      setSettings({
        ...setg,
        defaultReminderDaysText: (setg?.defaultReminderDays || [90, 60, 30, 15, 7, 3, 1]).join(","),
        claimReminderDaysText: (setg?.claimReminderDays || [30, 15, 7, 3, 1]).join(","),
        renewalReminderDaysText: (setg?.renewalReminderDays || [60, 30, 15, 7, 3, 1]).join(","),
      });
      if (!lookups) setLookups(lk);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  useEffect(() => { loadAll(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const runScan = async () => {
    setBusy("scan");
    try {
      const res = await financeApi.scanReminders();
      toast.success(`Scanned ${res.obligationsEvaluated} obligation(s) · ${res.remindersCreated} new reminder(s) · ${res.escalationsTriggered} escalation(s)`);
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleAck = async (id) => {
    const note = window.prompt("Acknowledgement note:");
    if (note === null) return;
    setBusy(id);
    try {
      await financeApi.acknowledgeReminder(id, note || "Acknowledged");
      toast.success("Reminder acknowledged");
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleSendMail = async (r) => {
    setBusy(`mail-${r._id}`);
    try {
      await financeApi.sendReminderEmail(r._id);
      toast.success("Reminder email dispatched via your connected Gmail");
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!settings) return;
    setBusy("settings");
    try {
      const parseCsv = (txt) => String(txt || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));
      await financeApi.saveSettings({
        defaultReminderDays: parseCsv(settings.defaultReminderDaysText),
        claimReminderDays: parseCsv(settings.claimReminderDaysText),
        renewalReminderDays: parseCsv(settings.renewalReminderDaysText),
        expiringSoonDays: Number(settings.expiringSoonDays) || 30,
        escalationThresholdDays: Number(settings.escalationThresholdDays) || 15,
        escalationAfterDays: Number(settings.escalationAfterDays) || 3,
        emailSenderUser: settings.emailSenderUser || null,
      });
      toast.success("Finance Portal schedule & escalation settings saved");
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleSync = async (dryRun) => {
    setBusy(dryRun ? "dry" : "sync");
    try {
      const res = await financeApi.sync(dryRun);
      setSyncResult(res);
      toast.success(dryRun ? `Dry-run complete: ${res.totalSynced} document(s) pending backfill` : `Backfilled ${res.totalSynced} document(s) idempotently`);
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleVerifyChain = async () => {
    setBusy("chain");
    try {
      const res = await financeApi.verifyAudit();
      setAuditCheck(res);
      if (res.valid) toast.success(`Audit chain verified intact (${res.checkedCount} hash-chained entries)`);
      else toast.error(res.reason || "Audit chain verification failed!");
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleSnapshotDownload = async () => {
    setBusy("snap");
    try {
      const snap = await financeApi.createSnapshot();
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `finance-portal-snapshot-${snap.plant?.code || "PLANT"}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 20_000);
      toast.success(`Checksummed snapshot downloaded (${snap.checksum.slice(0, 12)}…)`);
      await loadAll();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const handleVerifySnapshotFile = async (file) => {
    if (!file) return;
    setBusy("verify-snap");
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await financeApi.verifySnapshot(parsed);
      setSnapshotCheck(res);
      if (res.valid) toast.success("Snapshot checksum & hash chain verified 100% intact");
      else toast.error("Snapshot integrity verification reported issues");
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-indigo-600">Finance Portal · Governance</div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Reminders, Reconciliation, Audit &amp; Recovery</h1>
          <p className="mt-0.5 text-sm text-muted">
            Automated reminder logs &amp; escalations, configurable intervals, idempotent sync reconciliation, tamper-evident hash chain, and backup verification.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {can("finance.update") && (
            <button type="button" className="btn btn--primary btn--sm" disabled={Boolean(busy)} onClick={runScan}>
              <Bell size={14} /> {busy === "scan" ? "Scanning…" : "Run Reminder Scan Now"}
            </button>
          )}
        </div>
      </div>

      {/* Section Tabs */}
      <div className="flex flex-wrap gap-2">
        {[
          ["reminders", `Reminder Logs (${reminders.length})`, Bell],
          ["reconcile", "Sync & Reconciliation", Database],
          ["audit", "Tamper-Evident Audit & Backups", ShieldCheck],
          ["settings", "Schedule & Escalation Settings", Settings],
        ].map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`btn btn--sm ${tab === id ? "btn--primary" : ""}`}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {tab === "reminders" && (
        <div className="rounded-2xl border border-line surface shadow-xs overflow-hidden">
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Severity &amp; Track</th>
                  <th>Obligation / Guarantee</th>
                  <th>Target Date</th>
                  <th>In-App</th>
                  <th>Email Delivery</th>
                  <th>Escalation</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {!reminders.length ? (
                  <tr><td colSpan={8} className="py-10 text-center text-muted">No active reminders dispatched yet. Click <strong>Run Reminder Scan Now</strong> to evaluate all verified obligations.</td></tr>
                ) : (
                  reminders.map((r) => (
                    <tr key={r._id}>
                      <td>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${SEVERITY_META[r.severity] || SEVERITY_META.INFO}`}>{r.severity}</span>
                        <div className="mt-1 text-xs font-medium text-ink">{r.track} ({r.leadDays}d)</div>
                      </td>
                      <td>
                        <div className="text-xs font-semibold text-ink">{r.guaranteeNumber || r.obligationNumber}</div>
                        <div className="text-xs text-muted">{r.customerName} · {r.entityNumber}</div>
                      </td>
                      <td className="text-xs tabular-nums">{fmtDate(r.targetDate)}</td>
                      <td className="text-xs">{r.channels?.inApp?.status || "—"} ({r.channels?.inApp?.notificationCount || 0})</td>
                      <td className="text-xs">
                        <div>{r.channels?.email?.status || "—"}</div>
                        {r.channels?.email?.lastError && <div className="max-w-[200px] truncate text-[10px] text-muted" title={r.channels.email.lastError}>{r.channels.email.lastError}</div>}
                      </td>
                      <td className="text-xs">
                        {r.escalatedAt ? (
                          <span className="text-rose-700 font-medium">Escalated {fmtDate(r.escalatedAt)}</span>
                        ) : "—"}
                      </td>
                      <td className="text-xs">
                        {r.acknowledgedAt ? (
                          <span className="text-emerald-700 font-medium">Ack · {r.acknowledgedByName}</span>
                        ) : (
                          <span className="text-amber-700">Open</span>
                        )}
                      </td>
                      <td>
                        <div className="flex gap-1">
                          {!r.acknowledgedAt && can("finance.update") && (
                            <button type="button" className="btn btn--sm" disabled={busy === r._id} onClick={() => handleAck(r._id)}>Acknowledge</button>
                          )}
                          {r.channels?.email?.status !== "SENT" && can("finance.update") && (
                            <button type="button" className="btn btn--ghost btn--sm" disabled={busy === `mail-${r._id}`} onClick={() => handleSendMail(r)} title="Send via your connected Gmail">
                              <Mail size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "reconcile" && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-line surface p-5 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-ink">Source-to-Finance Reconciliation</h2>
                <p className="text-xs text-muted">Verifies Sales Order documents, National Project documents, SHA-256 integrity, folder counts, and exact Decimal exposure totals.</p>
              </div>
              {can("finance.update") && (
                <div className="flex gap-2">
                  <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => handleSync(true)}>Dry-Run Preview</button>
                  <button type="button" className="btn btn--primary btn--sm" disabled={Boolean(busy)} onClick={() => handleSync(false)}>
                    <RefreshCw size={13} /> Run Idempotent Backfill
                  </button>
                </div>
              )}
            </div>

            {reconcile && (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
                <div className="rounded-xl border border-line p-3.5">
                  <div className="text-muted">RECONCILIATION STATUS</div>
                  <div className={`mt-1 flex items-center gap-1.5 text-sm font-semibold ${reconcile.healthy ? "text-emerald-700" : "text-amber-700"}`}>
                    {reconcile.healthy ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                    {reconcile.healthy ? "100% Reconciled" : "Sync Needed"}
                  </div>
                </div>
                <div className="rounded-xl border border-line p-3.5">
                  <div className="text-muted">SALES ORDER DOCS</div>
                  <div className="mt-1 text-sm font-semibold tabular-nums">
                    {reconcile.documents.syncedSalesOrderBusinessDocs} / {reconcile.documents.sourceSalesOrderBusinessDocs} synced
                  </div>
                  <div className="text-[11px] text-muted">Gap: {reconcile.documents.salesOrderSyncGap}</div>
                </div>
                <div className="rounded-xl border border-line p-3.5">
                  <div className="text-muted">NATIONAL PROJECT DOCS</div>
                  <div className="mt-1 text-sm font-semibold tabular-nums">
                    {reconcile.documents.syncedNationalProjectDocs} / {reconcile.documents.sourceNationalProjectDocs} synced
                  </div>
                  <div className="text-[11px] text-muted">Gap: {reconcile.documents.nationalProjectSyncGap}</div>
                </div>
                <div className="rounded-xl border border-line p-3.5">
                  <div className="text-muted">CHECKSUM INTEGRITY</div>
                  <div className="mt-1 text-sm font-semibold tabular-nums">{reconcile.documents.totalFinanceDocuments} vault files</div>
                  <div className="text-[11px] text-muted">Missing SHA-256: {reconcile.documents.missingChecksum} · Zero-byte: {reconcile.documents.zeroByteFiles}</div>
                </div>
              </div>
            )}

            {syncResult && (
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3.5 text-xs">
                <strong>{syncResult.dryRun ? "Dry-Run Preview" : "Backfill Result"}:</strong> Scanned {syncResult.totalScanned} source record(s) · {syncResult.dryRun ? "Would sync" : "Synced"} {syncResult.totalSynced} · Already linked {syncResult.totalAlreadySynced} · Errors {syncResult.totalErrors}.
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "audit" && (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-line surface p-5 shadow-xs space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-ink">Tamper-Evident SHA-256 Audit Chain</h2>
                <button type="button" className="btn btn--sm" disabled={busy === "chain"} onClick={handleVerifyChain}>
                  <ShieldCheck size={14} /> Verify Chain Now
                </button>
              </div>
              {auditCheck && (
                <div className={`rounded-xl border p-3.5 text-xs ${auditCheck.valid ? "border-emerald-200 bg-emerald-50/60 text-emerald-900" : "border-rose-300 bg-rose-50 text-rose-900"}`}>
                  <div className="font-semibold">{auditCheck.valid ? "Hash chain verified intact — zero tampering detected" : `Integrity violation at sequence #${auditCheck.brokenAtSequence}`}</div>
                  <div className="mt-1">Entries verified: <strong>{auditCheck.checkedCount}</strong> · Head SHA-256: <span className="font-mono">{(auditCheck.headHash || "").slice(0, 24)}…</span></div>
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-line surface p-5 shadow-xs space-y-3">
              <h2 className="text-sm font-semibold text-ink">Checksummed Backup Snapshot &amp; Restore Integrity Test</h2>
              <p className="text-xs text-muted">Export a plant-isolated SHA-256 snapshot of all Finance folders, documents, obligations, reminders &amp; audit logs, or verify any snapshot non-destructively.</p>
              <div className="flex flex-wrap items-center gap-2">
                {can("finance.export") && can("admin.read") && (
                  <button type="button" className="btn btn--primary btn--sm" disabled={busy === "snap"} onClick={handleSnapshotDownload}>
                    <Download size={14} /> Export Backup Snapshot
                  </button>
                )}
                {can("finance.approve") && (
                  <label className="btn btn--sm" style={{ cursor: "pointer" }}>
                    <Upload size={14} /> Verify Snapshot File
                    <input type="file" accept=".json" className="hidden" onChange={(e) => handleVerifySnapshotFile(e.target.files?.[0])} />
                  </label>
                )}
              </div>
              {snapshotCheck && (
                <div className={`rounded-xl border p-3 text-xs ${snapshotCheck.valid ? "border-emerald-200 bg-emerald-50/60 text-emerald-900" : "border-rose-200 bg-rose-50 text-rose-900"}`}>
                  <strong>{snapshotCheck.valid ? "Snapshot Verified Valid" : "Snapshot Failed Verification"}</strong>
                  <div className="mt-0.5">Counts: {JSON.stringify(snapshotCheck.counts)}</div>
                  {(snapshotCheck.issues || []).length > 0 && <div className="mt-1 text-rose-700">{snapshotCheck.issues.join("; ")}</div>}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-line surface p-5 shadow-xs">
            <h2 className="text-sm font-semibold text-ink mb-3">Recent Hash-Chained Activity Ledger</h2>
            <div className="space-y-2 max-h-[420px] overflow-y-auto">
              {auditLogs.map((a) => (
                <div key={a._id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3.5 py-2.5 text-xs">
                  <div>
                    <span className="font-mono font-semibold text-indigo-600 mr-2">#{a.sequence}</span>
                    <strong>{a.action}</strong> · {a.entityType}{a.entityNumber ? ` (${a.entityNumber})` : ""}
                    <span className="text-muted"> — {a.actorName || "system"}{a.reason ? ` · ${a.reason}` : ""}</span>
                  </div>
                  <div className="text-right text-[11px] text-muted">
                    <div>{fmtDateTime(a.createdAt)}</div>
                    <div className="font-mono text-[10px]"><History size={10} className="inline mr-1" />{(a.entryHash || "").slice(0, 16)}…</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "settings" && settings && (
        <form onSubmit={handleSaveSettings} className="rounded-2xl border border-line surface p-6 shadow-xs space-y-4 max-w-2xl">
          <div>
            <h2 className="text-base font-semibold text-ink">Plant Reminder Schedule &amp; Escalation Policy</h2>
            <p className="text-xs text-muted">Configure automated lead-day schedules independently for expiry, claim deadline, and renewal tracking.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-medium text-muted">
              Default Expiry Reminder Days
              <input className="input mt-1 w-full font-mono" value={settings.defaultReminderDaysText} onChange={(e) => setSettings((s) => ({ ...s, defaultReminderDaysText: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted">
              Claim Deadline Reminder Days
              <input className="input mt-1 w-full font-mono" value={settings.claimReminderDaysText} onChange={(e) => setSettings((s) => ({ ...s, claimReminderDaysText: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted">
              Renewal Reminder Days
              <input className="input mt-1 w-full font-mono" value={settings.renewalReminderDaysText} onChange={(e) => setSettings((s) => ({ ...s, renewalReminderDaysText: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted">
              &ldquo;Expiring Soon&rdquo; Threshold (days)
              <input type="number" min={7} max={180} className="input mt-1 w-full" value={settings.expiringSoonDays} onChange={(e) => setSettings((s) => ({ ...s, expiringSoonDays: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted">
              Escalate Critical Reminders Within (days)
              <input type="number" min={1} max={90} className="input mt-1 w-full" value={settings.escalationThresholdDays} onChange={(e) => setSettings((s) => ({ ...s, escalationThresholdDays: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted">
              Escalate If Unacknowledged After (days)
              <input type="number" min={1} max={30} className="input mt-1 w-full" value={settings.escalationAfterDays} onChange={(e) => setSettings((s) => ({ ...s, escalationAfterDays: e.target.value }))} />
            </label>
            <label className="text-xs font-medium text-muted sm:col-span-2">
              Automated Background Gmail Sender (optional — must have connected Google Workspace Gmail)
              <select className="input mt-1 w-full" value={settings.emailSenderUser || ""} onChange={(e) => setSettings((s) => ({ ...s, emailSenderUser: e.target.value }))}>
                <option value="">Manual 1-click send / responsible user&apos;s Gmail</option>
                {(lookups?.users || []).map((u) => <option key={u._id} value={u._id}>{u.name} ({u.email})</option>)}
              </select>
            </label>
          </div>
          {can("finance.approve") && (
            <button type="submit" className="btn btn--primary btn--sm" disabled={busy === "settings"}>
              {busy === "settings" ? "Saving…" : "Save Finance Policy"}
            </button>
          )}
        </form>
      )}
    </div>
  );
}
