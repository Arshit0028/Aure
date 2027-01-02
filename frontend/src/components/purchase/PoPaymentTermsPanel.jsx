import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  CalendarClock,
  CircleAlert,
  FileCheck2,
  Mail,
  Paperclip,
  Plus,
  Send,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  Field,
  Modal,
  Panel,
  StatusPill,
  TableSkeleton,
  TextArea,
  TextInput,
  fmtDate,
  fmtMoney,
} from "../primitives.jsx";
import { P2P, errText, idOf, r2 } from "../../pages/purchase/p2p.js";

const TRIGGER_LABEL = {
  ADVANCE: "Advance",
  ON_RECEIPT: "Delivery / GRN",
  CREDIT: "Credit term",
  RETENTION: "Retention / PBG",
  CUSTOM: "Custom",
};

const MILESTONE_TONE = (m) => {
  if (m.status === "PAID") return { label: "Paid", tone: "ok" };
  if (m.status === "BILLED") return { label: "Billed", tone: "info" };
  if (m.overdue) return { label: "Overdue", tone: "alert" };
  if (m.status === "DUE") return { label: "Due now", tone: "warn" };
  return { label: "Upcoming", tone: "neutral" };
};

/**
 * Reusable modal to auto-create a Vendor Bill directly from a Purchase Order's
 * payment terms (advance, partial receipt, full delivery, credit milestone, or
 * custom %), forwarding straight to Finance and auto-emailing accounts@nemrgroup.com.
 */
export function CreatePoTermBillModal({
  open,
  onClose,
  po,
  milestone = null,
  balanceToBill = 0,
  onCreated,
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const poTotal = r2(po?.grandTotal || 0);
  const maxAllowed = r2(Math.max(0, balanceToBill));

  const [pct, setPct] = useState("");
  const [amount, setAmount] = useState("");
  const [supplierBillNo, setSupplierBillNo] = useState("");
  const [supplierBillDate, setSupplierBillDate] = useState(
    new Date().toISOString().slice(0, 10),
  );
  const [dueDate, setDueDate] = useState("");
  const [remarks, setRemarks] = useState("");
  const [sendToAccounts, setSendToAccounts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  useEffect(() => {
    if (!open || !po) return;
    const defaultAmt = milestone
      ? r2(Math.min(Number(milestone.amount || 0), maxAllowed || Number(milestone.amount || 0)))
      : maxAllowed;
    const defaultPct = milestone
      ? r2(milestone.percentage)
      : poTotal > 0
        ? r2((defaultAmt / poTotal) * 100)
        : 0;
    setPct(defaultPct ? String(defaultPct) : "");
    setAmount(defaultAmt ? String(defaultAmt) : "");
    setSupplierBillNo("");
    setSupplierBillDate(new Date().toISOString().slice(0, 10));
    setDueDate(
      milestone?.dueDate
        ? String(milestone.dueDate).slice(0, 10)
        : new Date(
            Date.now() + (Number(po.paymentTermDays || 0) * 864e5),
          )
            .toISOString()
            .slice(0, 10),
    );
    setRemarks("");
    setSendToAccounts(true);
    setErr(null);
  }, [open, po, milestone, maxAllowed, poTotal]);

  if (!open || !po) return null;

  const onPctChange = (val) => {
    setPct(val);
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0 && poTotal > 0) {
      setAmount(String(r2((poTotal * n) / 100)));
    }
  };

  const onAmountChange = (val) => {
    setAmount(val);
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0 && poTotal > 0) {
      setPct(String(r2((n / poTotal) * 100)));
    }
  };

  const numericAmount = r2(Number(amount || 0));
  const exceedsBalance = numericAmount > maxAllowed + 1;
  const invalidAmount = !(numericAmount > 0);
  const autoRefPreview = `PO-TERM/${po.number}/${milestone ? `M${milestone.index + 1}` : "B"}`;

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const { data } = await P2P.createBillFromPoTerm(idOf(po), {
        milestoneIndex: milestone ? milestone.index : null,
        percentage: pct !== "" ? Number(pct) : undefined,
        amount: numericAmount,
        supplierBillNo: supplierBillNo.trim() || undefined,
        supplierBillDate: supplierBillDate || undefined,
        dueDate: dueDate || undefined,
        remarks: remarks.trim() || undefined,
        sendToAccounts,
      });
      const handoff = data?.handoff;
      const mailNote =
        handoff?.mailStatus === "SENT"
          ? ` · auto-emailed ${handoff.recipient}`
          : sendToAccounts
            ? " · forwarded to Finance inbox"
            : "";
      toast.success(
        `Vendor bill ${data.number} created (${fmtMoney(data.grandTotal)})${mailNote}`,
      );
      if (sendToAccounts && handoff && handoff.mailStatus !== "SENT" && handoff.mailNote) {
        toast.error(`Accounts email not sent: ${handoff.mailNote}`);
      }
      onClose?.();
      await onCreated?.(data);
      if (data?._id) navigate(`/purchase/bills/${data._id}`);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={
        milestone
          ? `Create vendor bill · ${milestone.label}`
          : `Create PO payment-term vendor bill · ${po.number}`
      }
      footer={
        <>
          <button className="btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-signal"
            disabled={busy || invalidAmount || exceedsBalance}
            onClick={submit}
          >
            <Send size={14} />{" "}
            {busy
              ? "Creating bill…"
              : sendToAccounts
                ? "Create bill & email Accounts"
                : "Create draft vendor bill"}
          </button>
        </>
      }
    >
      <div
        className="card"
        style={{
          padding: "10px 12px",
          marginBottom: 12,
          background: "var(--surface-2, var(--surface))",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            fontSize: 13,
          }}
        >
          <div>
            <strong className="mono">{po.number}</strong> · {po.supplier?.name || "—"}
          </div>
          <div>
            PO total <strong>{fmtMoney(poTotal)}</strong> · Unbilled{" "}
            <strong>{fmtMoney(maxAllowed)}</strong>
          </div>
        </div>
        <div className="muted cr-small" style={{ marginTop: 4 }}>
          Payment terms: {po.paymentTerms || (po.paymentTermDays ? `${po.paymentTermDays} days credit` : "Standard PO terms")}
          {po.receivedPct != null ? ` · Receipt: ${po.receivedPct}%` : ""}
        </div>
      </div>

      <div className="dsk-form-grid">
        <Field label="Percentage of PO (%)" hint="Calculates exact bill value from PO total">
          <TextInput
            type="number"
            min="0.01"
            max="100"
            step="any"
            inputMode="decimal"
            value={pct}
            onChange={(e) => onPctChange(e.target.value)}
          />
        </Field>
        <Field label="Bill amount (₹) *" hint={`Remaining unbilled balance: ${fmtMoney(maxAllowed)}`}>
          <TextInput
            type="number"
            min="0.01"
            step="any"
            inputMode="decimal"
            value={amount}
            onChange={(e) => onAmountChange(e.target.value)}
          />
        </Field>
        <Field
          label="Supplier PI / Invoice no."
          hint={`Optional — defaults to ${autoRefPreview}`}
        >
          <TextInput
            value={supplierBillNo}
            onChange={(e) => setSupplierBillNo(e.target.value)}
            placeholder={autoRefPreview}
          />
        </Field>
        <Field label="Bill / request date">
          <TextInput
            type="date"
            value={supplierBillDate}
            onChange={(e) => setSupplierBillDate(e.target.value)}
          />
        </Field>
        <Field label="Payment due date" hint="Calculated from PO payment terms">
          <TextInput
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
          />
        </Field>
      </div>

      <Field label="Note for Accounts (optional)">
        <TextArea
          rows={2}
          value={remarks}
          onChange={(e) => setRemarks(e.target.value)}
          placeholder="e.g. Supplier requested 30% advance / partial delivery release as per PO terms"
        />
      </Field>

      <label
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          fontSize: 13,
          marginTop: 8,
          cursor: "pointer",
        }}
      >
        <input
          type="checkbox"
          checked={sendToAccounts}
          onChange={(e) => setSendToAccounts(e.target.checked)}
        />
        <span>
          Forward to Finance Accounts Inbox &amp; auto-email{" "}
          <code>accounts@nemrgroup.com</code> with PO terms &amp; calculated value
        </span>
      </label>

      {exceedsBalance && (
        <div className="pc-inline-err" role="alert" style={{ marginTop: 10 }}>
          <CircleAlert size={15} /> Amount {fmtMoney(numericAmount)} exceeds remaining
          unbilled PO balance {fmtMoney(maxAllowed)}.
        </div>
      )}
      {err && (
        <div className="pc-inline-err" role="alert" style={{ marginTop: 10 }}>
          <CircleAlert size={15} /> {err}
        </div>
      )}
    </Modal>
  );
}

/**
 * PO Detail › Payment Terms & Auto Vendor Billing Panel.
 * Tracks all milestones parsed from PO payment terms, calculates exact ₹ values
 * and due dates, lets Purchase/Finance auto-create Vendor Bills directly from
 * the PO (0% received advance, partial receipt, or full receipt), emails
 * accounts@nemrgroup.com, and shows attached payment evidence count per bill.
 */
export default function PoPaymentTermsPanel({ po, onChanged }) {
  const { can } = useAuth();
  const poId = idOf(po);
  const { data, loading, error, reload } = useResource(
    poId ? `/procurement/purchase-orders/${poId}/payment-terms` : null,
    undefined,
    { live: ["VendorBill", "SupplierPayment", "Grn"] },
  );
  const [modalTarget, setModalTarget] = useState(null); // { milestone: object | null }

  if (!poId) return null;
  const mayCreateBill = can("purchase.create", "accounts.create");

  if (loading && !data) {
    return (
      <Panel title="Payment terms & vendor billing">
        <TableSkeleton rows={3} cols={5} />
      </Panel>
    );
  }
  if (error && !data) {
    return (
      <Panel title="Payment terms & vendor billing">
        <p role="alert" style={{ margin: 0 }}>
          {errText(error)}
        </p>
      </Panel>
    );
  }
  if (!data) return null;

  const totals = data.totals || {};
  const milestones = data.milestones || [];
  const bills = data.bills || [];
  const balanceToBill = r2(totals.balanceToBill || 0);
  const poMeta = data.purchaseOrder || po;

  return (
    <>
      <Panel
        title="Payment terms & vendor billing"
        actions={
          mayCreateBill && balanceToBill > 1 ? (
            <button
              type="button"
              className="btn btn-sm btn-signal"
              onClick={() => setModalTarget({ milestone: null })}
            >
              <Plus size={13} /> Custom / partial PO bill
            </button>
          ) : undefined
        }
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <CalendarClock size={16} className="muted" />
            <span style={{ fontSize: 13 }}>
              <strong>Terms:</strong>{" "}
              {poMeta.paymentTerms ||
                (poMeta.paymentTermDays != null
                  ? `${poMeta.paymentTermDays} days credit`
                  : "100% against delivery / PO")}
            </span>
            {poMeta.paymentTermDays != null && (
              <span className="pill neutral">{poMeta.paymentTermDays} days</span>
            )}
            <span className="pill info">Receipt {totals.receivedPct ?? 0}%</span>
          </div>
          {poMeta.supplier && can("accounts.read") && (
            <Link
              className="btn btn-sm btn-ghost"
              to={`/accounts/party-ledger?side=suppliers&party=${idOf(poMeta.supplier)}`}
            >
              Supplier ledger
            </Link>
          )}
        </div>

        <div className="pc-kpis" style={{ marginBottom: 14 }}>
          <div className="pc-kpi">
            <div className="pc-kpi__label">PO value</div>
            <div className="pc-kpi__value">{fmtMoney(totals.poGrandTotal)}</div>
          </div>
          <div className="pc-kpi">
            <div className="pc-kpi__label">Billed to date</div>
            <div className="pc-kpi__value">{fmtMoney(totals.totalBilled)}</div>
          </div>
          <div className="pc-kpi">
            <div className="pc-kpi__label">Paid to supplier</div>
            <div className="pc-kpi__value">{fmtMoney(totals.totalPaid)}</div>
          </div>
          <div className={`pc-kpi${balanceToBill > 1 ? " is-liability" : ""}`}>
            <div className="pc-kpi__label">Balance to bill</div>
            <div className="pc-kpi__value">{fmtMoney(balanceToBill)}</div>
          </div>
        </div>

        <div className="table-wrap">
          <table className="grid-table">
            <thead>
              <tr>
                <th>Payment term milestone</th>
                <th>Trigger</th>
                <th className="right">Share</th>
                <th className="right">Calculated value</th>
                <th>Due date</th>
                <th>Status</th>
                <th>Vendor bill &amp; evidence</th>
                <th className="right">Action</th>
              </tr>
            </thead>
            <tbody>
              {milestones.map((m) => {
                const pill = MILESTONE_TONE(m);
                const canBillThis =
                  mayCreateBill &&
                  !m.bill &&
                  ["DUE", "UPCOMING"].includes(m.status) &&
                  balanceToBill > 1;
                return (
                  <tr key={m.index}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{m.label}</div>
                      {m.creditDays > 0 && (
                        <div className="muted cr-small">{m.creditDays} days term</div>
                      )}
                    </td>
                    <td>{TRIGGER_LABEL[m.trigger] || m.trigger}</td>
                    <td className="right cell-num">{m.percentage}%</td>
                    <td className="right cell-num">
                      <strong>{fmtMoney(m.amount)}</strong>
                    </td>
                    <td>{fmtDate(m.dueDate)}</td>
                    <td>
                      <StatusPill value={pill.label} tone={pill.tone} />
                    </td>
                    <td>
                      {m.bill ? (
                        <div style={{ display: "grid", gap: 2 }}>
                          <Link className="mono" to={`/purchase/bills/${m.bill._id}`}>
                            <strong>{m.bill.number}</strong>
                          </Link>
                          <div
                            className="muted cr-small"
                            style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
                          >
                            <span>{m.bill.status}</span>
                            {m.bill.accountsMailedAt && (
                              <span title="Emailed to Accounts" style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                                <Mail size={11} /> Emailed
                              </span>
                            )}
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                              <Paperclip size={11} />{" "}
                              {m.bill.evidenceCount
                                ? `${m.bill.evidenceCount} file${m.bill.evidenceCount === 1 ? "" : "s"}`
                                : "No evidence"}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <span className="muted cr-small">Not billed yet</span>
                      )}
                    </td>
                    <td className="right">
                      {m.bill ? (
                        <Link className="btn btn-sm" to={`/purchase/bills/${m.bill._id}`}>
                          <FileCheck2 size={13} /> Open bill
                        </Link>
                      ) : canBillThis ? (
                        <button
                          type="button"
                          className={`btn btn-sm ${m.status === "DUE" ? "btn-signal" : ""}`}
                          onClick={() => setModalTarget({ milestone: m })}
                        >
                          <Send size={13} /> Create bill &amp; email
                        </button>
                      ) : (
                        <span className="muted cr-small">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {bills.length > 0 && (
          <div style={{ marginTop: 12, fontSize: 12 }} className="muted">
            {bills.length} vendor bill{bills.length === 1 ? "" : "s"} linked to this PO ·
            Accounts can attach payment receipts / UTR / supplier invoices directly on each
            Vendor Bill, and all attachments appear automatically in the Supplier Ledger.
          </div>
        )}
      </Panel>

      <CreatePoTermBillModal
        open={Boolean(modalTarget)}
        onClose={() => setModalTarget(null)}
        po={poMeta}
        milestone={modalTarget?.milestone || null}
        balanceToBill={balanceToBill}
        onCreated={async () => {
          await reload();
          await onChanged?.();
        }}
      />
    </>
  );
}

const TRACKER_VIEWS = [
  { id: "unbilled", label: "Unbilled POs" },
  { id: "due", label: "Due now" },
  { id: "partial", label: "Partial receipt" },
  { id: "overdue", label: "Overdue" },
  { id: "all", label: "All issued POs" },
];

/**
 * Finance & Purchase › PO Payment Terms Tracker (shown on /purchase/bills).
 * Tracks every issued PO's payment terms, calculated milestone values, receipt
 * progress, and allows 1-click Vendor Bill creation & auto-emailing accounts@nemrgroup.com.
 */
export function PoPaymentTermsTracker({ onCreated }) {
  const { can } = useAuth();
  const [view, setView] = useState("unbilled");
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [modalCtx, setModalCtx] = useState(null); // { po, milestone, balanceToBill }

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const { data, loading, error, reload } = useResource(
    "/procurement/po-payment-terms",
    { view, search: debounced || undefined, limit: 80 },
    { live: ["PurchaseOrder", "VendorBill", "SupplierPayment", "Grn"] },
  );

  if (error) {
    return (
      <div className="card" style={{ padding: 14, marginBottom: 16 }}>
        <p role="alert" style={{ margin: 0 }}>{errText(error)}</p>
      </div>
    );
  }
  const summary = data?.summary;
  const rows = data?.rows || [];
  if (!loading && summary && summary.totalPos === 0 && !debounced) return null;

  const mayCreateBill = can("purchase.create", "accounts.create");

  return (
    <>
      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 12,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <CalendarClock size={16} />
              <strong style={{ fontSize: 14 }}>PO Payment Terms Tracker</strong>
              {summary && (
                <span className="muted" style={{ fontSize: 12 }}>
                  {summary.totalPos} issued PO{summary.totalPos === 1 ? "" : "s"} ·{" "}
                  {summary.dueMilestones} milestone{summary.dueMilestones === 1 ? "" : "s"} due
                  {summary.overduePos > 0 ? ` · ${summary.overduePos} overdue` : ""} ·{" "}
                  Unbilled {fmtMoney(summary.balanceToBill)}
                </span>
              )}
            </div>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              Track payment terms across all Purchase Orders (advance, partial or full receipt) and auto-create Vendor Bills with email handoff to <code>accounts@nemrgroup.com</code>.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input
              className="input"
              style={{ height: 30, width: 210, fontSize: 12 }}
              placeholder="Search PO, supplier, or term…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
          {TRACKER_VIEWS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`btn btn-sm ${view === tab.id ? "btn-signal" : "btn-ghost"}`}
              onClick={() => setView(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {loading && !data ? (
          <TableSkeleton rows={3} cols={6} />
        ) : !rows.length ? (
          <p className="muted" style={{ margin: "6px 0 0", fontSize: 13 }}>
            No Purchase Orders match this payment-term filter.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>PO &amp; Supplier</th>
                  <th>Payment terms</th>
                  <th>Receipt</th>
                  <th className="right">PO value</th>
                  <th className="right">Billed / Balance</th>
                  <th>Next milestone &amp; due</th>
                  <th className="right">Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const po = row.purchaseOrder;
                  const t = row.totals;
                  const next = row.nextDue;
                  const nextPill = next ? MILESTONE_TONE(next) : null;
                  const canBill = mayCreateBill && t.balanceToBill > 1;
                  return (
                    <tr key={po._id}>
                      <td>
                        <Link className="mono" to={`/purchase/orders/${po._id}`}>
                          <strong>{po.number}</strong>
                        </Link>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {po.supplier?.name || "—"}
                        </div>
                      </td>
                      <td style={{ maxWidth: 230 }}>
                        <div style={{ fontSize: 12 }}>
                          {po.paymentTerms ||
                            (po.paymentTermDays != null
                              ? `${po.paymentTermDays} days credit`
                              : "Standard terms")}
                        </div>
                        <div className="muted" style={{ fontSize: 11 }}>
                          {row.milestones.length} milestone{row.milestones.length === 1 ? "" : "s"}
                          {row.bills.length > 0 ? ` · ${row.bills.length} bill${row.bills.length === 1 ? "" : "s"}` : ""}
                        </div>
                      </td>
                      <td>
                        <StatusPill
                          value={
                            po.receiptState === "RECEIVED"
                              ? "Received 100%"
                              : po.receiptState === "PARTIAL"
                                ? `Partial ${po.receivedPct}%`
                                : "Not received"
                          }
                          tone={
                            po.receiptState === "RECEIVED"
                              ? "ok"
                              : po.receiptState === "PARTIAL"
                                ? "warn"
                                : "neutral"
                          }
                        />
                      </td>
                      <td className="right cell-num">{fmtMoney(t.poGrandTotal)}</td>
                      <td className="right cell-num">
                        <div>{fmtMoney(t.totalBilled)}</div>
                        <div className="muted" style={{ fontSize: 11 }}>
                          Bal {fmtMoney(t.balanceToBill)}
                        </div>
                      </td>
                      <td>
                        {next ? (
                          <div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <span style={{ fontSize: 12, fontWeight: 500 }}>{next.label}</span>
                              <StatusPill value={nextPill.label} tone={nextPill.tone} />
                            </div>
                            <div className="muted" style={{ fontSize: 11 }}>
                              {fmtMoney(next.amount)} · due {fmtDate(next.dueDate)}
                            </div>
                          </div>
                        ) : (
                          <StatusPill value="Fully billed" tone="ok" />
                        )}
                      </td>
                      <td className="right">
                        {canBill ? (
                          <button
                            type="button"
                            className={`btn btn-sm ${next?.status === "DUE" ? "btn-signal" : ""}`}
                            onClick={() =>
                              setModalCtx({
                                po,
                                milestone: next && !next.bill ? next : null,
                                balanceToBill: t.balanceToBill,
                              })
                            }
                          >
                            <Send size={13} /> Create bill
                          </button>
                        ) : (
                          <Link className="btn btn-sm btn-ghost" to={`/purchase/orders/${po._id}`}>
                            Open PO
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <CreatePoTermBillModal
        open={Boolean(modalCtx)}
        onClose={() => setModalCtx(null)}
        po={modalCtx?.po}
        milestone={modalCtx?.milestone || null}
        balanceToBill={modalCtx?.balanceToBill || 0}
        onCreated={async () => {
          await reload();
          await onCreated?.();
        }}
      />
    </>
  );
}

