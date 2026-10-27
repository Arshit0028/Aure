import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { FilePenLine } from "lucide-react";
import { api, unwrap } from "../../api/client.js";
import { PageHeader, Panel, fmtDateTime, fmtMoney } from "../../components/primitives.jsx";
import { useDebounced } from "../../api/hooks.js";
import "../../styles/approvals.css";

/**
 * Finance › PO amendments — every purchase order amended after approval, newest first:
 * the value before and after, the difference (GST included), the reason, who amended it and
 * where the order stood (received / billed). Each row opens the order's full history: line by
 * line, with its GRNs, vendor bills, payments and journal entries. Read-only — amending is for
 * the management users authorised in Setup › Approval configuration.
 */
const err = (e) => e?.response?.data?.error?.message || e?.message || "That did not work.";
const delta = (n) => (n > 0.004 ? "pa-up" : n < -0.004 ? "pa-down" : "pa-flat");
const signed = (n) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmtMoney(Math.abs(n || 0))}`;
const words = (s) => String(s || "—").toLowerCase().replace(/_/g, " ");

export default function PoAmendments() {
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const search = useDebounced(q, 300);

  useEffect(() => {
    api.get("/procurement/po-amendments", { params: { q: search || undefined, from: from || undefined, to: to || undefined } })
      .then((r) => { setRows(unwrap(r) || []); setError(null); }).catch((e) => { setRows([]); setError(err(e)); });
  }, [search, from, to]);

  const totals = useMemo(() => (rows || []).reduce((t, r) => ({ n: t.n + 1, up: t.up + Math.max(0, r.difference || 0), down: t.down + Math.min(0, r.difference || 0), tax: t.tax + (r.taxDifference || 0) }), { n: 0, up: 0, down: 0, tax: 0 }), [rows]);

  return (
    <>
      <PageHeader eyebrow="Finance" title={<><FilePenLine size={20} style={{ verticalAlign: -3 }} /> PO amendments</>}
        subtitle="Purchase orders changed after approval — original and revised value, GST, reason, date and the approving management user. Open one for the line-by-line history and its receipts, bills and payments." />
      <Panel>
        <div className="pa-form">
          <div className="pa-filters">
            <label className="field" style={{ flex: "1 1 220px" }}><span className="pa-at">PO number</span><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="PO/2026/…" /></label>
            <label className="field"><span className="pa-at">From</span><input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="field"><span className="pa-at">To</span><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          </div>
          {rows && rows.length > 0 && (
            <div className="pa-sum">
              <div className="pa-stat"><span>Amendments</span><b>{totals.n}</b></div>
              <div className="pa-stat"><span>Added to orders</span><b className="pa-up">{signed(totals.up)}</b></div>
              <div className="pa-stat"><span>Taken off orders</span><b className="pa-down">{signed(totals.down)}</b></div>
              <div className="pa-stat"><span>GST difference</span><b className={delta(totals.tax)}>{signed(totals.tax)}</b></div>
            </div>
          )}
          {error && <div className="ac-error" role="alert">{error}</div>}
          {rows == null ? <p className="muted">Loading…</p> : !rows.length ? <p className="muted">No purchase order has been amended{q || from || to ? " in this selection" : ""}.</p> : (
            <div className="table-wrap">
              <table className="grid-table">
                <thead><tr><th>Amendment</th><th>Supplier</th><th>When · by</th><th>Reason</th><th className="right">Before</th><th className="right">After</th><th className="right">Difference</th><th className="right">GST diff.</th><th>At the time</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r._id}>
                      <td><Link className="mono" to={`/purchase/orders/${r.purchaseOrder}#amendments`}>{r.label}</Link><div className="pa-at">{r.lines} line change(s)</div></td>
                      <td>{r.supplier?.name || "—"}</td>
                      <td><div>{fmtDateTime(r.at)}</div><div className="pa-at">{r.approvedBy || r.amendedBy}</div></td>
                      <td style={{ maxWidth: 280 }}>{r.reason}</td>
                      <td className="right cell-num">{fmtMoney(r.before)}</td>
                      <td className="right cell-num">{fmtMoney(r.after)}</td>
                      <td className={`right cell-num ${delta(r.difference)}`}><b>{signed(r.difference)}</b>{r.percent != null ? <div className="pa-at">{r.percent > 0 ? "+" : ""}{r.percent}%</div> : null}</td>
                      <td className={`right cell-num ${delta(r.taxDifference)}`}>{signed(r.taxDifference)}</td>
                      <td className="pa-at">receipt {words(r.receiptStatus)} · billing {words(r.billingStatus)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Panel>
    </>
  );
}
