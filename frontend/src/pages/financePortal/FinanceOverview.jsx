import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import {
  ShieldCheck, Landmark, AlertTriangle, Clock, FileCheck2, FolderOpen,
  Download, FileSpreadsheet, RefreshCw, ArrowUpRight, CheckCircle2, Sparkles,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  financeApi, downloadFinanceReport, fmtMoney, fmtDate, errMsg,
  STATUS_META, SEVERITY_META, INSTRUMENT_LABELS,
} from "./financeApi.js";

const fadeUp = { initial: { opacity: 0, y: 10 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] } };

export default function FinanceOverview() {
  const { can } = useAuth();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      setData(await financeApi.dashboard());
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const runSync = async () => {
    setBusy("sync");
    try {
      const res = await financeApi.sync(false);
      toast.success(`Synced ${res.totalSynced} new document(s) (${res.totalAlreadySynced} already linked)`);
      await load();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const runExport = async (kind) => {
    setBusy(kind);
    try {
      await downloadFinanceReport(kind);
      toast.success(`Downloaded ${kind.toUpperCase()} exposure report`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const t = data?.totals || {};
  const exposures = Object.entries(t.activeExposureByCurrency || {});

  return (
    <div className="mx-auto max-w-[1440px] space-y-6 pb-10">
      {/* Apple-inspired Minimal Header */}
      <motion.div {...fadeUp} className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50/80 px-3 py-1 text-[11px] font-semibold tracking-wide text-indigo-700 uppercase">
            <ShieldCheck size={13} /> Enterprise Finance Portal · Independent Treasury Vault
          </div>
          <h1 className="mt-2.5 text-2xl font-semibold tracking-tight text-ink">Financial Exposure &amp; Obligation Control</h1>
          <p className="mt-1 text-sm text-muted">
            Centralised Bank Guarantees (ABG / PBG), immutable order &amp; project document vaults, automated reminders, and compliance oversight.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can("finance.update") && (
            <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={runSync}>
              <RefreshCw size={14} className={busy === "sync" ? "animate-spin" : ""} /> Sync Vault Docs
            </button>
          )}
          {can("finance.export") && (
            <>
              <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => runExport("xlsx")}>
                <FileSpreadsheet size={14} /> Excel Report
              </button>
              <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => runExport("pdf")}>
                <Download size={14} /> Protected PDF
              </button>
            </>
          )}
          {can("finance.create") && (
            <Link to="/finance-portal/obligations?new=1" className="btn btn--primary btn--sm">
              + Register Guarantee
            </Link>
          )}
        </div>
      </motion.div>

      {/* Primary KPI Strip */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <motion.div {...fadeUp} className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-muted">
            <span>ACTIVE VERIFIED EXPOSURE</span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600"><Landmark size={16} /></span>
          </div>
          <div className="mt-3 space-y-1">
            {loading ? (
              <div className="h-7 w-36 animate-pulse rounded-lg bg-slate-200/70" />
            ) : exposures.length ? (
              exposures.map(([cur, val]) => (
                <div key={cur} className="text-2xl font-semibold tracking-tight tabular-nums text-ink">
                  {fmtMoney(val.decimalString, cur)}
                </div>
              ))
            ) : (
              <div className="text-2xl font-semibold tracking-tight tabular-nums text-ink">₹0.00</div>
            )}
          </div>
          <div className="mt-3 flex items-center gap-2 text-xs text-muted">
            <span><strong>{t.openObligations || 0}</strong> open instruments</span>
            <span>·</span>
            <span><strong>{t.extendedCount || 0}</strong> extended</span>
          </div>
        </motion.div>

        <motion.div {...fadeUp} className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-muted">
            <span>UPCOMING &amp; OVERDUE EXPIRIES</span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-50 text-amber-600"><Clock size={16} /></span>
          </div>
          <div className="mt-3 flex items-baseline gap-3">
            <span className="text-2xl font-semibold tabular-nums text-ink">{(t.expiringSoonCount || 0) + (t.expiredCount || 0)}</span>
            {t.expiredCount > 0 && (
              <span className="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs font-semibold text-rose-700">
                {t.expiredCount} expired
              </span>
            )}
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-muted">
            <span>{t.expiringSoonCount || 0} expiring soon · {t.upcomingCount || 0} upcoming</span>
            <Link to="/finance-portal/calendar" className="inline-flex items-center gap-0.5 font-medium text-indigo-600 hover:underline">
              Timeline <ArrowUpRight size={12} />
            </Link>
          </div>
        </motion.div>

        <motion.div {...fadeUp} className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-muted">
            <span>CRITICAL ALERTS &amp; VERIFICATIONS</span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-rose-50 text-rose-600"><AlertTriangle size={16} /></span>
          </div>
          <div className="mt-3 flex items-baseline gap-3">
            <span className="text-2xl font-semibold tabular-nums text-ink">{t.criticalComplianceCount || 0}</span>
            <span className="text-xs text-muted">critical flags</span>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <Link to="/finance-portal/obligations?verificationStatus=UNVERIFIED_AI_DRAFT" className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 font-medium text-amber-800 hover:bg-amber-100">
              <Sparkles size={11} /> {t.pendingVerificationCount || 0} AI pending verify
            </Link>
            <span className="text-muted">{t.pendingAmendmentCount || 0} amendments</span>
          </div>
        </motion.div>

        <motion.div {...fadeUp} className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between text-xs font-medium text-muted">
            <span>FINANCE DOCUMENT VAULT</span>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600"><FolderOpen size={16} /></span>
          </div>
          <div className="mt-3 text-2xl font-semibold tabular-nums text-ink">{t.vaultDocumentCount || 0}</div>
          <div className="mt-3 flex items-center justify-between text-xs text-muted">
            <span>{t.unacknowledgedReminders || 0} open reminders</span>
            <Link to="/finance-portal/vault" className="inline-flex items-center gap-0.5 font-medium text-indigo-600 hover:underline">
              Explore folders <ArrowUpRight size={12} />
            </Link>
          </div>
        </motion.div>
      </div>

      {/* Exposure Breakdown + Bank Concentration */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">Exposure by Financial Instrument</h2>
            <Link to="/finance-portal/obligations" className="text-xs font-medium text-indigo-600 hover:underline">View register →</Link>
          </div>
          <div className="mt-4 space-y-3">
            {!(data?.exposureByInstrument || []).length ? (
              <p className="py-6 text-center text-sm text-muted">No verified active instruments yet. Register a Bank Guarantee or extract one from the Vault.</p>
            ) : (
              data.exposureByInstrument.map((row) => {
                const maxCount = Math.max(...data.exposureByInstrument.map((x) => x.count), 1);
                const pct = Math.max(8, Math.round((row.count / maxCount) * 100));
                const vals = Object.entries(row.totals || {});
                return (
                  <div key={row.instrumentType} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-ink">{INSTRUMENT_LABELS[row.instrumentType] || row.instrumentType}</span>
                      <span className="tabular-nums text-muted">
                        {row.count} · <strong className="text-ink">{vals.map(([c, v]) => fmtMoney(v.decimalString, c)).join(" + ")}</strong>
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div className="h-full rounded-full bg-indigo-500/90 transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">Bank-Wise Active Guarantee Exposure</h2>
            <span className="text-xs text-muted">Exact decimal totals</span>
          </div>
          <div className="mt-4 space-y-3">
            {!(data?.exposureByBank || []).length ? (
              <p className="py-6 text-center text-sm text-muted">Bank concentration will appear here once verified guarantees are active.</p>
            ) : (
              data.exposureByBank.map((b) => {
                const maxCount = Math.max(...data.exposureByBank.map((x) => x.count), 1);
                const pct = Math.max(10, Math.round((b.count / maxCount) * 100));
                const vals = Object.entries(b.totals || {});
                return (
                  <div key={b.bank} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-ink">{b.bank}</span>
                      <span className="tabular-nums text-muted">
                        {b.count} · <strong className="text-ink">{vals.map(([c, v]) => fmtMoney(v.decimalString, c)).join(" + ")}</strong>
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div className="h-full rounded-full bg-emerald-500/85 transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Upcoming Expiries & Critical Compliance Alerts */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">Upcoming &amp; Overdue Expiries (Next 90 Days)</h2>
            <Link to="/finance-portal/obligations?expiringWithinDays=90" className="text-xs font-medium text-indigo-600 hover:underline">See all →</Link>
          </div>
          <div className="mt-3 divide-y divide-line">
            {!(data?.upcomingExpiries || []).length ? (
              <div className="flex items-center gap-2 py-8 text-sm text-emerald-700 justify-center">
                <CheckCircle2 size={16} /> No guarantees expiring within the next 90 days.
              </div>
            ) : (
              data.upcomingExpiries.slice(0, 8).map((item) => {
                const sm = STATUS_META[item.effectiveStatus] || STATUS_META.ACTIVE;
                return (
                  <Link
                    key={item._id}
                    to={`/finance-portal/obligations?id=${item._id}`}
                    className="flex items-center justify-between gap-3 py-3 transition hover:opacity-80"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-ink">{item.guaranteeNumber || item.obligationNumber}</span>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${sm.cls}`}>{sm.label}</span>
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted">
                        {item.customerName} · {item.entityNumber} · {item.issuingBank || "Bank"}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-xs font-semibold tabular-nums text-ink">{fmtMoney(item.amountDisplay, item.currency)}</div>
                      <div className={`text-[11px] font-medium tabular-nums ${item.daysToExpiry <= 7 ? "text-rose-600" : "text-amber-700"}`}>
                        {item.daysToExpiry < 0 ? `Overdue ${Math.abs(item.daysToExpiry)}d` : `${item.daysToExpiry}d left`} · {fmtDate(item.expiryDate)}
                      </div>
                    </div>
                  </Link>
                );
              })
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-line surface p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">Compliance Monitoring &amp; Action Queue</h2>
            <Link to="/finance-portal/governance" className="text-xs font-medium text-indigo-600 hover:underline">Governance &amp; logs →</Link>
          </div>
          <div className="mt-3 space-y-2.5">
            {!(data?.criticalAlerts || []).length ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-emerald-700">
                <FileCheck2 size={16} /> All verified obligations are compliant with zero flagged violations.
              </div>
            ) : (
              data.criticalAlerts.slice(0, 8).map((a, idx) => (
                <Link
                  key={`${a.obligationId}-${a.code}-${idx}`}
                  to={`/finance-portal/obligations?id=${a.obligationId}`}
                  className="block rounded-xl border border-line p-3 transition hover:border-indigo-300"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${SEVERITY_META[a.severity] || SEVERITY_META.INFO}`}>
                      {a.severity}
                    </span>
                    <span className="font-mono text-[11px] text-muted">{a.obligationNumber} · {a.entityNumber}</span>
                  </div>
                  <div className="mt-1.5 text-xs font-semibold text-ink">{a.title}</div>
                  <div className="mt-0.5 text-xs text-muted">{a.detail}</div>
                </Link>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
