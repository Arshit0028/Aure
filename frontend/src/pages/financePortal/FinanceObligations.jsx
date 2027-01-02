import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Plus, Search, ShieldCheck, AlertTriangle, CheckCircle2, FileEdit,
  Download, X, Sparkles, Clock, History, Archive, Lock,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  financeApi, downloadFinanceDocument, fmtMoney, fmtDate, fmtDateTime, errMsg,
  STATUS_META, VERIFICATION_META, SEVERITY_META, INSTRUMENT_LABELS,
} from "./financeApi.js";

const EMPTY_FORM = {
  instrumentType: "PBG",
  guaranteeNumber: "",
  issuingBank: "",
  issuingBranch: "",
  issuingBankIfsc: "",
  beneficiary: "",
  entityType: "SalesOrder",
  entityId: "",
  amount: "",
  currency: "INR",
  marginAmount: "",
  issueDate: "",
  effectiveDate: "",
  expiryDate: "",
  claimExpiryDate: "",
  renewalDueDate: "",
  contractualDeadline: "",
  renewalRequired: false,
  renewalRequirements: "",
  contractualTerms: "",
  obligationsSummary: "",
  sensitiveNotes: "",
  responsibleUser: "",
  escalationAuthority: "",
  reminderScheduleDays: "90,60,30,15,7,3,1",
};

const toYmd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

export default function FinanceObligations() {
  const { can } = useAuth();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [lookups, setLookups] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({
    q: "",
    status: "",
    instrumentType: "",
    verificationStatus: searchParams.get("verificationStatus") || "",
    expiringWithinDays: searchParams.get("expiringWithinDays") || "",
  });

  const [createOpen, setCreateOpen] = useState(searchParams.get("new") === "1");
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const [detail, setDetail] = useState(null);
  const [detailTab, setDetailTab] = useState("overview");
  const [verifyDraft, setVerifyDraft] = useState(null);
  const [amendOpen, setAmendOpen] = useState(false);
  const [amendForm, setAmendForm] = useState({ kind: "EXTENSION", expiryDate: "", claimExpiryDate: "", amount: "", releaseReference: "", reason: "" });

  const loadList = async () => {
    setLoading(true);
    try {
      const [lk, list] = await Promise.all([
        lookups ? Promise.resolve(lookups) : financeApi.lookups(),
        financeApi.obligations({
          q: filters.q || undefined,
          status: filters.status || undefined,
          instrumentType: filters.instrumentType || undefined,
          verificationStatus: filters.verificationStatus || undefined,
          expiringWithinDays: filters.expiringWithinDays || undefined,
        }),
      ]);
      if (!lookups) setLookups(lk);
      setRows(list || []);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  const openDetail = async (id) => {
    try {
      const d = await financeApi.obligation(id);
      setDetail(d);
      setDetailTab("overview");
      setVerifyDraft(d.verificationStatus === "UNVERIFIED_AI_DRAFT" ? {
        instrumentType: d.instrumentType || "PBG",
        guaranteeNumber: d.guaranteeNumber || "",
        issuingBank: d.issuingBank || "",
        issuingBranch: d.issuingBranch || "",
        issuingBankIfsc: d.issuingBankIfsc || "",
        beneficiary: d.beneficiary || "",
        amount: d.amountDisplay || "",
        currency: d.currency || "INR",
        issueDate: toYmd(d.issueDate),
        effectiveDate: toYmd(d.effectiveDate),
        expiryDate: toYmd(d.expiryDate),
        claimExpiryDate: toYmd(d.claimExpiryDate),
        renewalDueDate: toYmd(d.renewalDueDate),
        verificationNotes: "",
      } : null);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  useEffect(() => {
    const t = setTimeout(loadList, 180);
    return () => clearTimeout(t);
  }, [filters]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const id = searchParams.get("id");
    if (id) openDetail(id);
  }, [searchParams]); // eslint-disable-line react-hooks/exhaustive-deps

  const entityChoices = useMemo(() => {
    if (!lookups) return [];
    return form.entityType === "NationalProject" ? (lookups.projects || []) : (lookups.salesOrders || []);
  }, [lookups, form.entityType]);

  const handleCreate = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const days = String(form.reminderScheduleDays || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));
      const created = await financeApi.createObligation({ ...form, reminderScheduleDays: days });
      toast.success(`Registered ${created.obligationNumber}`);
      setCreateOpen(false);
      setForm(EMPTY_FORM);
      await loadList();
      await openDetail(created._id);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleVerify = async (e) => {
    e.preventDefault();
    if (!detail || !verifyDraft) return;
    setSaving(true);
    try {
      await financeApi.verifyObligation(detail._id, verifyDraft);
      toast.success("Financial record verified and promoted to authoritative status");
      await loadList();
      await openDetail(detail._id);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRequestAmendment = async (e) => {
    e.preventDefault();
    if (!detail) return;
    setSaving(true);
    try {
      const changes = {};
      if (amendForm.expiryDate) changes.expiryDate = amendForm.expiryDate;
      if (amendForm.claimExpiryDate) changes.claimExpiryDate = amendForm.claimExpiryDate;
      if (amendForm.amount) changes.amount = amendForm.amount;
      if (amendForm.releaseReference) changes.releaseReference = amendForm.releaseReference;
      await financeApi.requestAmendment(detail._id, {
        kind: amendForm.kind,
        reason: amendForm.reason,
        changes,
      });
      toast.success("Amendment request submitted for approval");
      setAmendOpen(false);
      setAmendForm({ kind: "EXTENSION", expiryDate: "", claimExpiryDate: "", amount: "", releaseReference: "", reason: "" });
      await loadList();
      await openDetail(detail._id);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDecideAmendment = async (amendmentId, decision) => {
    const notes = window.prompt(`${decision === "APPROVED" ? "Approve" : "Reject"} this amendment?\nDecision notes:`);
    if (notes === null) return;
    setSaving(true);
    try {
      await financeApi.decideAmendment(detail._id, amendmentId, { decision, decisionNotes: notes });
      toast.success(decision === "APPROVED" ? "Amendment approved · reminders recalculated automatically" : "Amendment rejected");
      await loadList();
      await openDetail(detail._id);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    if (!detail) return;
    const reason = window.prompt(`Archive ${detail.obligationNumber}? Financial obligations are never permanently deleted.\n\nReason (min 5 chars):`);
    if (!reason || reason.trim().length < 5) return;
    try {
      await financeApi.archiveObligation(detail._id, reason.trim());
      toast.success("Obligation archived");
      setDetail(null);
      await loadList();
    } catch (err) {
      toast.error(errMsg(err));
    }
  };

  return (
    <div className="mx-auto max-w-[1480px] space-y-5 pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-indigo-600">Finance Portal · Obligations</div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Bank Guarantees &amp; Financial Obligations</h1>
          <p className="mt-0.5 text-sm text-muted">
            Structured ABG, PBG, EMD, Retention BG, LC &amp; contractual obligations · Mandatory human verification · Approval-controlled amendments.
          </p>
        </div>
        {can("finance.create") && (
          <button type="button" className="btn btn--primary btn--sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} /> Register Guarantee / Obligation
          </button>
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-line surface p-4 shadow-xs">
        <div className="relative min-w-[220px] flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            className="input w-full pl-8"
            placeholder="Search BG no., bank, beneficiary, customer, order/project…"
            value={filters.q}
            onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
          />
        </div>
        <select className="input" style={{ width: 155 }} value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
          <option value="">All Statuses</option>
          {(lookups?.statuses || Object.keys(STATUS_META)).map((s) => <option key={s} value={s}>{STATUS_META[s]?.label || s}</option>)}
        </select>
        <select className="input" style={{ width: 195 }} value={filters.instrumentType} onChange={(e) => setFilters((f) => ({ ...f, instrumentType: e.target.value }))}>
          <option value="">All Instrument Types</option>
          {(lookups?.instrumentTypes || Object.keys(INSTRUMENT_LABELS)).map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select className="input" style={{ width: 185 }} value={filters.verificationStatus} onChange={(e) => setFilters((f) => ({ ...f, verificationStatus: e.target.value }))}>
          <option value="">All Verification</option>
          <option value="VERIFIED">Verified Authoritative</option>
          <option value="UNVERIFIED_AI_DRAFT">Pending AI Verification</option>
          <option value="PENDING_AMENDMENT">Pending Amendment</option>
        </select>
        <select className="input" style={{ width: 150 }} value={filters.expiringWithinDays} onChange={(e) => setFilters((f) => ({ ...f, expiringWithinDays: e.target.value }))}>
          <option value="">Any Expiry</option>
          <option value="30">Expiring ≤ 30d</option>
          <option value="60">Expiring ≤ 60d</option>
          <option value="90">Expiring ≤ 90d</option>
        </select>
      </div>

      {/* Register Table */}
      <div className="rounded-2xl border border-line surface shadow-xs overflow-hidden">
        <div className="table-wrap">
          <table className="grid-table">
            <thead>
              <tr>
                <th>Guarantee / Ref</th>
                <th>Type &amp; Bank</th>
                <th>Customer &amp; Linked Record</th>
                <th>Amount</th>
                <th>Expiry &amp; Claim</th>
                <th>Status</th>
                <th>Verification</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={8} className="py-8 text-center text-muted">Loading financial obligations…</td></tr>
              ) : !rows.length ? (
                <tr><td colSpan={8} className="py-10 text-center text-muted">No guarantees or financial obligations matched.</td></tr>
              ) : (
                rows.map((r) => {
                  const sm = STATUS_META[r.effectiveStatus] || STATUS_META.ACTIVE;
                  const vm = VERIFICATION_META[r.verificationStatus] || VERIFICATION_META.VERIFIED;
                  const flagCount = (r.complianceFlags || []).length;
                  return (
                    <tr
                      key={r._id}
                      onClick={() => openDetail(r._id)}
                      style={{ cursor: "pointer" }}
                      className="transition hover:bg-slate-50/80 dark:hover:bg-slate-900/40"
                    >
                      <td>
                        <div className="font-mono text-xs font-semibold text-ink">{r.guaranteeNumber || "Pending BG No."}</div>
                        <div className="text-[11px] text-muted">{r.obligationNumber}</div>
                      </td>
                      <td>
                        <div className="text-xs font-semibold text-ink">{r.instrumentType}</div>
                        <div className="text-xs text-muted">{r.issuingBank || "—"}</div>
                      </td>
                      <td>
                        <div className="text-xs font-medium text-ink">{r.customerName}</div>
                        <div className="font-mono text-[11px] text-muted">{r.entityType === "NationalProject" ? "Project" : "SO"} · {r.entityNumber}</div>
                      </td>
                      <td className="tabular-nums font-semibold text-xs text-ink">
                        {fmtMoney(r.amountDisplay, r.currency)}
                      </td>
                      <td className="text-xs tabular-nums">
                        <div className={r.daysToExpiry !== null && r.daysToExpiry <= 7 ? "font-semibold text-rose-600" : "text-ink"}>
                          {fmtDate(r.expiryDate)}
                          {r.daysToExpiry !== null && !["RELEASED", "INVOKED"].includes(r.effectiveStatus) && (
                            <span className="ml-1 text-[11px] text-muted">
                              ({r.daysToExpiry < 0 ? `${Math.abs(r.daysToExpiry)}d overdue` : `${r.daysToExpiry}d`})
                            </span>
                          )}
                        </div>
                        {r.claimExpiryDate && <div className="text-[11px] text-muted">Claim: {fmtDate(r.claimExpiryDate)}</div>}
                      </td>
                      <td>
                        <span className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${sm.cls}`}>{sm.label}</span>
                      </td>
                      <td>
                        <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold ${vm.cls}`}>{vm.label}</span>
                      </td>
                      <td>
                        {flagCount > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                            <AlertTriangle size={11} /> {flagCount}
                          </span>
                        ) : (
                          <span className="text-xs text-emerald-600">OK</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create New Obligation Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
          <form onSubmit={handleCreate} className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-line surface p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <div>
                <h3 className="text-base font-semibold text-ink">Register Bank Guarantee / Financial Obligation</h3>
                <p className="text-xs text-muted">Exact decimal storage (Decimal128), automated reminder schedules, and tamper-evident audit logging.</p>
              </div>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCreateOpen(false)}><X size={16} /></button>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="text-xs font-medium text-muted">
                Instrument Type *
                <select className="input mt-1 w-full" value={form.instrumentType} onChange={(e) => setForm((f) => ({ ...f, instrumentType: e.target.value }))}>
                  {Object.entries(INSTRUMENT_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
              <label className="text-xs font-medium text-muted">
                Guarantee / Instrument No. *
                <input className="input mt-1 w-full" required value={form.guaranteeNumber} onChange={(e) => setForm((f) => ({ ...f, guaranteeNumber: e.target.value }))} placeholder="e.g. SBI/BG/2027/0041" />
              </label>
              <label className="text-xs font-medium text-muted">
                Currency *
                <select className="input mt-1 w-full" value={form.currency} onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value }))}>
                  {["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>

              <label className="text-xs font-medium text-muted">
                Linked Record Type *
                <select className="input mt-1 w-full" value={form.entityType} onChange={(e) => setForm((f) => ({ ...f, entityType: e.target.value, entityId: "" }))}>
                  <option value="SalesOrder">Sales Order</option>
                  <option value="NationalProject">National Project</option>
                </select>
              </label>
              <label className="text-xs font-medium text-muted sm:col-span-2">
                {form.entityType === "NationalProject" ? "National Project *" : "Sales Order *"}
                <select className="input mt-1 w-full" required value={form.entityId} onChange={(e) => setForm((f) => ({ ...f, entityId: e.target.value }))}>
                  <option value="">Select…</option>
                  {entityChoices.map((x) => <option key={x._id} value={x._id}>{x.number} — {x.customerName}</option>)}
                </select>
              </label>

              <label className="text-xs font-medium text-muted">
                Issuing Bank *
                <input className="input mt-1 w-full" required value={form.issuingBank} onChange={(e) => setForm((f) => ({ ...f, issuingBank: e.target.value }))} placeholder="e.g. State Bank of India" />
              </label>
              <label className="text-xs font-medium text-muted">
                Branch
                <input className="input mt-1 w-full" value={form.issuingBranch} onChange={(e) => setForm((f) => ({ ...f, issuingBranch: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                IFSC Code
                <input className="input mt-1 w-full" value={form.issuingBankIfsc} onChange={(e) => setForm((f) => ({ ...f, issuingBankIfsc: e.target.value.toUpperCase() }))} />
              </label>

              <label className="text-xs font-medium text-muted sm:col-span-2">
                Beneficiary *
                <input className="input mt-1 w-full" required value={form.beneficiary} onChange={(e) => setForm((f) => ({ ...f, beneficiary: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                Exact Amount *
                <input className="input mt-1 w-full tabular-nums" required value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} placeholder="e.g. 2500000.00" />
              </label>

              <label className="text-xs font-medium text-muted">
                Issue Date
                <input type="date" className="input mt-1 w-full" value={form.issueDate} onChange={(e) => setForm((f) => ({ ...f, issueDate: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                Effective Date
                <input type="date" className="input mt-1 w-full" value={form.effectiveDate} onChange={(e) => setForm((f) => ({ ...f, effectiveDate: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                Expiry Date *
                <input type="date" required className="input mt-1 w-full" value={form.expiryDate} onChange={(e) => setForm((f) => ({ ...f, expiryDate: e.target.value }))} />
              </label>

              <label className="text-xs font-medium text-muted">
                Claim Expiry Date
                <input type="date" className="input mt-1 w-full" value={form.claimExpiryDate} onChange={(e) => setForm((f) => ({ ...f, claimExpiryDate: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                Renewal Due Date
                <input type="date" className="input mt-1 w-full" value={form.renewalDueDate} onChange={(e) => setForm((f) => ({ ...f, renewalDueDate: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted">
                Contractual Deadline
                <input type="date" className="input mt-1 w-full" value={form.contractualDeadline} onChange={(e) => setForm((f) => ({ ...f, contractualDeadline: e.target.value }))} />
              </label>

              <label className="text-xs font-medium text-muted">
                Responsible Employee
                <select className="input mt-1 w-full" value={form.responsibleUser} onChange={(e) => setForm((f) => ({ ...f, responsibleUser: e.target.value }))}>
                  <option value="">Default (Me)</option>
                  {(lookups?.users || []).map((u) => <option key={u._id} value={u._id}>{u.name} ({u.email})</option>)}
                </select>
              </label>
              <label className="text-xs font-medium text-muted">
                Escalation Authority
                <select className="input mt-1 w-full" value={form.escalationAuthority} onChange={(e) => setForm((f) => ({ ...f, escalationAuthority: e.target.value }))}>
                  <option value="">Select management authority…</option>
                  {(lookups?.users || []).map((u) => <option key={u._id} value={u._id}>{u.name} ({u.email})</option>)}
                </select>
              </label>
              <label className="text-xs font-medium text-muted">
                Reminder Days (comma-separated)
                <input className="input mt-1 w-full font-mono" value={form.reminderScheduleDays} onChange={(e) => setForm((f) => ({ ...f, reminderScheduleDays: e.target.value }))} />
              </label>

              <label className="flex items-center gap-2 text-xs font-medium text-ink sm:col-span-3">
                <input type="checkbox" checked={form.renewalRequired} onChange={(e) => setForm((f) => ({ ...f, renewalRequired: e.target.checked }))} />
                Contract requires renewal before expiry (enables overdue renewal compliance monitoring)
              </label>

              <label className="text-xs font-medium text-muted sm:col-span-3">
                Contractual Terms &amp; Obligations Summary
                <textarea className="input mt-1 w-full" rows={2} value={form.contractualTerms} onChange={(e) => setForm((f) => ({ ...f, contractualTerms: e.target.value }))} />
              </label>
              <label className="text-xs font-medium text-muted sm:col-span-3">
                Confidential Bank / Margin Notes (AES-256-GCM Encrypted at Rest)
                <textarea className="input mt-1 w-full" rows={2} value={form.sensitiveNotes} onChange={(e) => setForm((f) => ({ ...f, sensitiveNotes: e.target.value }))} />
              </label>
            </div>

            <div className="flex justify-end gap-2 border-t border-line pt-3">
              <button type="button" className="btn btn--sm" onClick={() => setCreateOpen(false)}>Cancel</button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={saving}>
                {saving ? "Saving…" : "Save Authoritative Record"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Detail Slide-Over Drawer */}
      {detail && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-xs">
          <div className="flex h-full w-full max-w-3xl flex-col border-l border-line surface shadow-2xl">
            <div className="flex items-start justify-between border-b border-line px-6 py-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-indigo-600">{detail.obligationNumber}</span>
                  <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${(STATUS_META[detail.effectiveStatus] || STATUS_META.ACTIVE).cls}`}>
                    {(STATUS_META[detail.effectiveStatus] || STATUS_META.ACTIVE).label}
                  </span>
                  <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${(VERIFICATION_META[detail.verificationStatus] || VERIFICATION_META.VERIFIED).cls}`}>
                    {(VERIFICATION_META[detail.verificationStatus] || VERIFICATION_META.VERIFIED).label}
                  </span>
                </div>
                <h2 className="mt-1 text-lg font-semibold text-ink">
                  {detail.instrumentType} · {detail.guaranteeNumber || "Awaiting Verification"}
                </h2>
                <p className="text-xs text-muted">{detail.customerName} · {detail.entityType} {detail.entityNumber} · {detail.issuingBank || "Bank unverified"}</p>
              </div>
              <div className="flex items-center gap-1.5">
                {can("finance.update") && detail.verificationStatus !== "UNVERIFIED_AI_DRAFT" && (
                  <button type="button" className="btn btn--sm" onClick={() => setAmendOpen(true)}>
                    <FileEdit size={13} /> Request Amendment
                  </button>
                )}
                {can("finance.approve") && (
                  <button type="button" className="btn btn--ghost btn--sm text-rose-600" onClick={handleArchive} title="Soft-archive (never deleted)">
                    <Archive size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => { setDetail(null); if (searchParams.get("id")) { searchParams.delete("id"); setSearchParams(searchParams, { replace: true }); } }}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex gap-1 border-b border-line px-6 pt-2 text-xs">
              {[
                ["overview", "Overview & Terms"],
                ["amendments", `Amendments & Extensions (${(detail.amendments || []).length})`],
                ["compliance", `Compliance & Reminders (${(detail.complianceFlags || []).length})`],
                ["audit", `Hash-Chained Audit (${(detail.auditTrail || []).length})`],
              ].map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setDetailTab(id)}
                  className={`border-b-2 px-3 py-2 font-medium transition ${detailTab === id ? "border-indigo-600 text-indigo-700" : "border-transparent text-muted hover:text-ink"}`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-5">
              {/* Mandatory Human Verification Gate for AI Drafts */}
              {detail.verificationStatus === "UNVERIFIED_AI_DRAFT" && verifyDraft && (
                <form onSubmit={handleVerify} className="rounded-2xl border border-amber-300 bg-amber-50/70 p-4 space-y-3 dark:bg-amber-950/25">
                  <div className="flex items-start gap-2.5">
                    <Sparkles size={16} className="mt-0.5 shrink-0 text-amber-700" />
                    <div className="text-xs">
                      <strong className="text-amber-900">Mandatory Human Verification Required</strong>
                      <p className="mt-0.5 text-amber-800">
                        AI extracted values from the attached document ({detail.aiExtraction?.provider || "parser"} · confidence {Math.round((detail.aiExtraction?.confidence || 0) * 100)}%). Missing fields were never assumed and remain blank below. Confirm every value before making this record authoritative.
                      </p>
                      {(detail.aiExtraction?.missingFields || []).length > 0 && (
                        <div className="mt-1.5 font-semibold text-rose-700">
                          Missing fields to complete: {detail.aiExtraction.missingFields.join(", ")}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {[
                      ["guaranteeNumber", "Guarantee No. *"],
                      ["issuingBank", "Issuing Bank *"],
                      ["beneficiary", "Beneficiary *"],
                      ["amount", "Exact Amount *"],
                      ["currency", "Currency *"],
                      ["issueDate", "Issue Date", "date"],
                      ["expiryDate", "Expiry Date *", "date"],
                      ["claimExpiryDate", "Claim Expiry Date", "date"],
                    ].map(([k, label, type = "text"]) => (
                      <label key={k} className="text-xs font-medium text-ink">
                        {label}
                        <input
                          type={type}
                          className="input mt-1 w-full bg-white dark:bg-slate-900"
                          value={verifyDraft[k] || ""}
                          onChange={(e) => setVerifyDraft((v) => ({ ...v, [k]: e.target.value }))}
                        />
                        {detail.aiExtraction?.evidenceQuotes?.[k] && (
                          <div className="mt-0.5 truncate text-[10px] text-muted" title={detail.aiExtraction.evidenceQuotes[k]}>
                            Quote: “{detail.aiExtraction.evidenceQuotes[k]}”
                          </div>
                        )}
                      </label>
                    ))}
                  </div>
                  <input
                    className="input w-full bg-white dark:bg-slate-900"
                    placeholder="Verification notes (logged in tamper-evident audit ledger)"
                    value={verifyDraft.verificationNotes}
                    onChange={(e) => setVerifyDraft((v) => ({ ...v, verificationNotes: e.target.value }))}
                  />
                  {can("finance.approve") ? (
                    <button type="submit" className="btn btn--primary btn--sm" disabled={saving}>
                      <CheckCircle2 size={14} /> {saving ? "Verifying…" : "Verify & Make Authoritative"}
                    </button>
                  ) : (
                    <p className="text-xs font-medium text-amber-900">Requires Finance Portal Approver (`finance.approve`) or Admin to verify and promote.</p>
                  )}
                </form>
              )}

              {detailTab === "overview" && (
                <div className="space-y-4">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-xl border border-line p-3.5">
                      <div className="text-[11px] text-muted">EXACT EXPOSURE</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-ink">{fmtMoney(detail.amountDisplay, detail.currency)}</div>
                      <div className="text-[11px] text-muted">{detail.currency} · Decimal128 precision</div>
                    </div>
                    <div className="rounded-xl border border-line p-3.5">
                      <div className="text-[11px] text-muted">EXPIRY DATE</div>
                      <div className="mt-1 text-sm font-semibold text-ink">{fmtDate(detail.expiryDate)}</div>
                      <div className="text-[11px] text-muted">Claim deadline: {fmtDate(detail.claimExpiryDate)}</div>
                    </div>
                    <div className="rounded-xl border border-line p-3.5">
                      <div className="text-[11px] text-muted">OWNERSHIP &amp; ESCALATION</div>
                      <div className="mt-1 text-xs font-semibold text-ink">{detail.responsibleUserName || "Unassigned"}</div>
                      <div className="text-[11px] text-muted">Escalates to: {detail.escalationAuthorityName || "Plant Default"}</div>
                    </div>
                  </div>

                  <div className="rounded-xl border border-line p-4 text-xs space-y-2">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div><span className="text-muted">Issuing Bank:</span> <strong>{detail.issuingBank || "—"}</strong> {detail.issuingBranch ? `(${detail.issuingBranch})` : ""}</div>
                      <div><span className="text-muted">IFSC:</span> <strong className="font-mono">{detail.issuingBankIfsc || "—"}</strong></div>
                      <div><span className="text-muted">Beneficiary:</span> <strong>{detail.beneficiary || "—"}</strong></div>
                      <div><span className="text-muted">Issue / Effective:</span> <strong>{fmtDate(detail.issueDate)} / {fmtDate(detail.effectiveDate)}</strong></div>
                      <div><span className="text-muted">Renewal Due:</span> <strong>{fmtDate(detail.renewalDueDate)}</strong> ({detail.renewalRequired ? "Renewal required" : "No auto-renewal"})</div>
                      <div><span className="text-muted">Reminder Schedule:</span> <strong className="font-mono">{(detail.reminderScheduleDays || []).join(", ")}d</strong> (v{detail.scheduleVersion || 1})</div>
                    </div>
                    {detail.contractualTerms && (
                      <div className="border-t border-line pt-2">
                        <div className="font-semibold text-ink">Contractual Terms</div>
                        <p className="mt-0.5 whitespace-pre-wrap text-muted">{detail.contractualTerms}</p>
                      </div>
                    )}
                    {detail.sensitiveNotes && (
                      <div className="border-t border-line pt-2">
                        <div className="inline-flex items-center gap-1 font-semibold text-indigo-700"><Lock size={12} /> Encrypted Confidential Notes</div>
                        <p className="mt-0.5 whitespace-pre-wrap text-muted">{detail.sensitiveNotes}</p>
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-line p-4">
                    <div className="text-xs font-semibold text-ink">Linked Vault Documents</div>
                    {!(detail.documents || []).length ? (
                      <p className="mt-2 text-xs text-muted">No documents attached yet.</p>
                    ) : (
                      <div className="mt-2 space-y-2">
                        {detail.documents.map((doc) => (
                          <div key={doc._id} className="flex items-center justify-between rounded-lg border border-line px-3 py-2 text-xs">
                            <div>
                              <strong>{doc.title}</strong>
                              <span className="ml-2 font-mono text-[10px] text-muted">v{doc.version} · SHA-256 {(doc.file?.sha256 || "").slice(0, 10)}…</span>
                            </div>
                            <button type="button" className="btn btn--ghost btn--sm" onClick={() => downloadFinanceDocument(doc._id, doc.file?.name || doc.title)}>
                              <Download size={13} /> Download
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {detailTab === "amendments" && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-line p-4">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Approval-Controlled Amendments</h3>
                      {can("finance.update") && detail.verificationStatus !== "UNVERIFIED_AI_DRAFT" && (
                        <button type="button" className="btn btn--primary btn--sm" onClick={() => setAmendOpen(true)}>+ New Amendment</button>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted">Verified financial fields cannot be overwritten directly. Every extension, amount change, release or invocation requires Maker-Checker approval.</p>
                    <div className="mt-3 space-y-2.5">
                      {!(detail.amendments || []).length ? (
                        <p className="py-4 text-center text-xs text-muted">No amendments requested yet.</p>
                      ) : (
                        [...detail.amendments].reverse().map((a) => (
                          <div key={a._id} className="rounded-xl border border-line p-3.5 text-xs space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-ink">Amendment #{a.amendmentNo} · {a.kind}</span>
                              <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${a.status === "APPROVED" ? "bg-emerald-50 text-emerald-700 border-emerald-200" : a.status === "REJECTED" ? "bg-rose-50 text-rose-700 border-rose-200" : "bg-amber-50 text-amber-800 border-amber-200"}`}>
                                {a.status}
                              </span>
                            </div>
                            <div className="text-muted">Requested by <strong>{a.requestedByName}</strong> on {fmtDateTime(a.requestedAt)} — {a.reason}</div>
                            <pre className="overflow-x-auto rounded-lg bg-slate-50 p-2 font-mono text-[11px] dark:bg-slate-900">{JSON.stringify(a.changes, null, 2)}</pre>
                            {a.decidedAt && (
                              <div className="text-muted">Decided by <strong>{a.decidedByName}</strong> on {fmtDateTime(a.decidedAt)} {a.decisionNotes ? `— ${a.decisionNotes}` : ""}</div>
                            )}
                            {a.status === "PENDING_APPROVAL" && can("finance.approve") && (
                              <div className="flex gap-2 pt-1">
                                <button type="button" className="btn btn--primary btn--sm" disabled={saving} onClick={() => handleDecideAmendment(a._id, "APPROVED")}>Approve &amp; Recalculate</button>
                                <button type="button" className="btn btn--sm text-rose-600" disabled={saving} onClick={() => handleDecideAmendment(a._id, "REJECTED")}>Reject</button>
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {(detail.extensions || []).length > 0 && (
                    <div className="rounded-xl border border-line p-4">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Approved Extension History</h3>
                      <div className="mt-2 space-y-2 text-xs">
                        {detail.extensions.map((ex, i) => (
                          <div key={ex._id || i} className="rounded-lg border border-line p-2.5">
                            <strong>Amendment #{ex.amendmentNo}</strong>: Expiry {fmtDate(ex.previousExpiryDate)} → <strong>{fmtDate(ex.newExpiryDate)}</strong>
                            {ex.newClaimExpiryDate && <> · Claim → <strong>{fmtDate(ex.newClaimExpiryDate)}</strong></>}
                            <div className="text-[11px] text-muted">Approved by {ex.approvedByName} on {fmtDateTime(ex.approvedAt)}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {detailTab === "compliance" && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-line p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Active Compliance Flags</h3>
                    {!(detail.complianceFlags || []).length ? (
                      <div className="mt-3 flex items-center gap-2 text-xs text-emerald-700"><CheckCircle2 size={14} /> Zero compliance violations flagged.</div>
                    ) : (
                      <div className="mt-2 space-y-2">
                        {detail.complianceFlags.map((f, i) => (
                          <div key={f._id || i} className="rounded-xl border border-line p-3 text-xs">
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${SEVERITY_META[f.severity] || SEVERITY_META.INFO}`}>{f.severity}</span>
                            <div className="mt-1 font-semibold text-ink">{f.title}</div>
                            <div className="text-muted">{f.detail}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-line p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Reminder Delivery Trail</h3>
                    {!(detail.reminders || []).length ? (
                      <p className="mt-2 text-xs text-muted">No reminders dispatched for this obligation yet.</p>
                    ) : (
                      <div className="mt-2 space-y-2 text-xs">
                        {detail.reminders.map((r) => (
                          <div key={r._id} className="rounded-lg border border-line p-2.5">
                            <div className="flex items-center justify-between">
                              <strong><Clock size={12} className="inline mr-1" /> {r.track} · {r.leadDays}d band</strong>
                              <span className="text-[11px] text-muted">{fmtDateTime(r.createdAt)}</span>
                            </div>
                            <div className="mt-0.5 text-muted">In-App: {r.channels?.inApp?.status} · Email: {r.channels?.email?.status} · {r.acknowledgedAt ? `Ack by ${r.acknowledgedByName}` : "Unacknowledged"}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {detailTab === "audit" && (
                <div className="space-y-2">
                  {(detail.auditTrail || []).map((a) => (
                    <div key={a._id} className="rounded-xl border border-line p-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                          <History size={12} className="text-indigo-600" /> #{a.sequence} · {a.action}
                        </span>
                        <span className="text-[11px] text-muted">{fmtDateTime(a.createdAt)}</span>
                      </div>
                      <div className="mt-0.5 text-muted">{a.actorName || "system"}{a.reason ? ` — ${a.reason}` : ""}</div>
                      <div className="mt-1 font-mono text-[10px] text-muted">
                        <ShieldCheck size={10} className="inline text-emerald-600 mr-1" /> Hash: {a.entryHash}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Request Amendment Modal */}
      {amendOpen && detail && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <form onSubmit={handleRequestAmendment} className="w-full max-w-lg rounded-2xl border border-line surface p-6 shadow-2xl space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-ink">Request Approval-Controlled Amendment</h3>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAmendOpen(false)}><X size={16} /></button>
            </div>
            <label className="block text-xs font-medium text-muted">
              Amendment Kind
              <select className="input mt-1 w-full" value={amendForm.kind} onChange={(e) => setAmendForm((f) => ({ ...f, kind: e.target.value }))}>
                <option value="EXTENSION">Extension (New Expiry / Claim Date)</option>
                <option value="AMOUNT_CHANGE">Amount Revision</option>
                <option value="TERMS_UPDATE">Contractual Terms Update</option>
                <option value="RELEASE">Release Guarantee</option>
                <option value="INVOCATION">Record Invocation</option>
                <option value="CORRECTION">Verified Field Correction</option>
              </select>
            </label>
            {["EXTENSION", "CORRECTION"].includes(amendForm.kind) && (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-medium text-muted">
                  New Expiry Date {amendForm.kind === "EXTENSION" ? "*" : ""}
                  <input type="date" required={amendForm.kind === "EXTENSION"} className="input mt-1 w-full" value={amendForm.expiryDate} onChange={(e) => setAmendForm((f) => ({ ...f, expiryDate: e.target.value }))} />
                </label>
                <label className="text-xs font-medium text-muted">
                  New Claim Expiry Date
                  <input type="date" className="input mt-1 w-full" value={amendForm.claimExpiryDate} onChange={(e) => setAmendForm((f) => ({ ...f, claimExpiryDate: e.target.value }))} />
                </label>
              </div>
            )}
            {["AMOUNT_CHANGE", "CORRECTION"].includes(amendForm.kind) && (
              <label className="block text-xs font-medium text-muted">
                Revised Exact Amount ({detail.currency})
                <input className="input mt-1 w-full tabular-nums" value={amendForm.amount} onChange={(e) => setAmendForm((f) => ({ ...f, amount: e.target.value }))} placeholder="e.g. 3000000.00" />
              </label>
            )}
            {["RELEASE", "INVOCATION"].includes(amendForm.kind) && (
              <label className="block text-xs font-medium text-muted">
                Bank Release / Invocation Letter Ref
                <input className="input mt-1 w-full" value={amendForm.releaseReference} onChange={(e) => setAmendForm((f) => ({ ...f, releaseReference: e.target.value }))} />
              </label>
            )}
            <label className="block text-xs font-medium text-muted">
              Audit Reason (min 5 characters) *
              <textarea required minLength={5} className="input mt-1 w-full" rows={3} value={amendForm.reason} onChange={(e) => setAmendForm((f) => ({ ...f, reason: e.target.value }))} />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn btn--sm" onClick={() => setAmendOpen(false)}>Cancel</button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={saving}>{saving ? "Submitting…" : "Submit for Approval"}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
