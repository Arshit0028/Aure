import { Fragment, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw, FileText, ChevronDown, ChevronRight, ExternalLink, Search, Send } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader } from "../../components/primitives.jsx";
import WorkOrderBilling, { openInvoicePdf } from "../../components/WorkOrderBilling.jsx";
import "../../styles/document-centre.css";

/**
 * Finance › WO billing — the accounts desk's work list.
 *
 * Before this, a work order reached accounts and then existed only on the
 * production screen: accounts had to be told a job number to go and find it.
 * This is the queue that answers "what is waiting on me", in four buckets
 * derived on the server from the work order itself.
 *
 * A row expands into the same Billing panel the work order page shows — one
 * component, one set of rules, not a second invoice form that could drift.
 */

const BUCKETS = [
  { key: "TO_INVOICE", label: "To invoice", hint: "With accounts — raise the tax invoice." },
  { key: "TO_ACCOUNTS", label: "Ready for accounts", hint: "In the FG store, not yet sent over." },
  { key: "AWAITING_FG", label: "Awaiting FG", hint: "Quality passed; moves into FG when sent to accounts." },
  { key: "INVOICED", label: "Invoiced", hint: "Invoice raised and posted to the ledger." },
];

const inr = (n) =>
  `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const errorText = (err) => err?.response?.data?.message || err?.message || "That did not work.";

export default function WoBilling() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const [bucket, setBucket] = useState("TO_INVOICE");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const { data, loading, reload } = useResource(`/billing/queue${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
  const rows = useMemo(() => (data?.rows || []).filter((r) => r.bucket === bucket), [data, bucket]);
  const counts = data?.counts || {};
  const maySend = can("quality.approve", "production.update");

  const sendToAccounts = async (row) => {
    setBusy(row._id);
    setError(null);
    try {
      await post(`/production/work-orders/${row._id}/to-accounts`, {});
      reload();
      setBucket("TO_INVOICE");
      setOpen(row._id);
    } catch (err) {
      setError(`${row.number}: ${errorText(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const pdf = async (row) => {
    setBusy(row._id);
    setError(null);
    try {
      await openInvoicePdf(row.invoice._id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Finance"
        title="WO billing"
        subtitle="Work orders past quality, from the FG store to a posted tax invoice."
        actions={
          <button className="btn btn--ghost" onClick={reload} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />

      <div className="dc-tabs" role="tablist">
        {BUCKETS.map((b) => (
          <button key={b.key} className="dc-tab" role="tab" aria-selected={bucket === b.key}
            onClick={() => { setBucket(b.key); setOpen(null); }}>
            {b.label} <span className="dc-badge dc-badge--muted" style={{ marginLeft: 6 }}>{counts[b.key] ?? 0}</span>
          </button>
        ))}
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, paddingBottom: 6 }}>
          {bucket === "INVOICED" && data && <span className="dc-step__meta">Invoiced value {inr(data.invoicedValue)}</span>}
          <label className="dc-field" style={{ minWidth: 200 }}>
            <input value={q} placeholder="Search WO number…" onChange={(e) => setQ(e.target.value)}
              aria-label="Search work order number" />
          </label>
          <Search size={14} aria-hidden />
        </div>
      </div>

      <div className="dc-step__meta" style={{ marginBottom: 10 }}>{BUCKETS.find((b) => b.key === bucket)?.hint}</div>
      {error && <div className="dc-error" role="alert" style={{ marginBottom: 10 }}>{error}</div>}

      <div className="card">
        <div className="card__body" style={{ padding: 0, overflowX: "auto" }}>
          {loading && !data && <div style={{ padding: 16 }}>Loading…</div>}
          {data && rows.length === 0 && <div style={{ padding: 16 }} className="dc-step__meta">Nothing here.</div>}
          {rows.length > 0 && (
            <table className="grid-table" style={{ width: "100%" }}>
              <thead>
                <tr>
                  <th style={{ width: 28 }} />
                  <th>Work order</th>
                  <th>Plant</th>
                  <th>Customer</th>
                  <th>Product</th>
                  <th className="num">In FG</th>
                  <th>{bucket === "INVOICED" ? "Invoice" : bucket === "TO_INVOICE" ? "With accounts since" : "QC passed"}</th>
                  <th className="num">{bucket === "INVOICED" ? "Amount" : ""}</th>
                  <th style={{ width: 1 }} />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <Fragment key={r._id}>
                    <tr style={{ cursor: "pointer" }} onClick={() => setOpen(open === r._id ? null : r._id)}>
                      <td>{open === r._id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
                      <td><strong>{r.number}</strong><div className="dc-step__meta">{r.salesOrder?.number || "—"}{r.salesOrder?.customerPoNumber ? ` · PO ${r.salesOrder.customerPoNumber}` : ""}</div></td>
                      <td>{r.plant?.code || "—"}</td>
                      <td>{r.customer || "—"}</td>
                      <td>{r.item?.name || "—"}<div className="dc-step__meta">{r.item?.sku}</div></td>
                      <td className="num">{r.releasedToFgQty} / {r.quantity}</td>
                      <td>
                        {bucket === "INVOICED"
                          ? <>{r.invoice?.number}<div className="dc-step__meta">{day(r.invoice?.date)} · {r.invoice?.status}</div></>
                          : bucket === "TO_INVOICE" ? day(r.sentToAccountsAt) : day(r.qcApprovedAt)}
                      </td>
                      <td className="num">{bucket === "INVOICED" ? inr(r.invoice?.grandTotal) : ""}</td>
                      <td onClick={(e) => e.stopPropagation()} style={{ whiteSpace: "nowrap" }}>
                        {(bucket === "TO_ACCOUNTS" || bucket === "AWAITING_FG") && maySend && (
                          <button className="btn btn--primary btn--sm" disabled={busy === r._id} onClick={() => sendToAccounts(r)}>
                            <Send size={13} /> {busy === r._id ? "Sending…" : "Send to accounts"}
                          </button>
                        )}
                        {bucket === "INVOICED" && r.invoice?._id && (
                          <button className="btn btn--ghost btn--sm" disabled={busy === r._id} onClick={() => pdf(r)}>
                            <FileText size={13} /> PDF
                          </button>
                        )}
                        <button className="btn btn--ghost btn--sm" onClick={() => navigate(`/workflow/work-orders/${r._id}`)}
                          aria-label={`Open ${r.number}`}>
                          <ExternalLink size={13} />
                        </button>
                      </td>
                    </tr>
                    {open === r._id && (
                      <tr>
                        <td colSpan={9} style={{ background: "var(--surface-2, #f8fafc)", padding: 14 }}>
                          <WorkOrderBilling workOrderId={r._id} onChange={reload} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
