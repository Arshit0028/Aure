import { useState } from "react";
import { useResource } from "../api/hooks.js";
import { Panel, Skeleton, fmtMoney, EmptyState } from "./primitives.jsx";
import "../styles/tower.css";
export default function SalespersonPerformance({ days }) {
  const { data, error, loading, reload } = useResource("/sales/reports/salesperson-performance", { days }, { live: ["OrderInquiry", "Quotation", "SalesOrder", "FollowUp"] });
  const [owner, setOwner] = useState("");
  const rows = (data?.rows || []).filter(r => !owner || String(r.owner || "unassigned") === owner);
  const rate = v => v == null ? "—" : v.toFixed(1) + "%";
  return <Panel title="Salesperson performance · Management & Admin only">
    <p className="twr-small twr-muted">Inquiries and current quotation revisions created in the selected period; confirmed orders by confirmation date; follow-ups by scheduled date. Conversion rates are cohort status rates, not ratios of unrelated period totals. Order value is not recognized revenue. Sent quotation count includes sent revisions; turnaround averages lead creation to quote sent time where both timestamps exist.</p>
    {loading && !data ? <Skeleton height={160} /> : error ? <div role="alert">{error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div> : <>
      <label className="twr-small">Salesperson<select className="input" value={owner} onChange={e => setOwner(e.target.value)}><option value="">All</option>{(data?.rows || []).map(r => <option key={r.owner || "unassigned"} value={r.owner || "unassigned"}>{r.name}</option>)}</select></label>
      {!rows.length ? <EmptyState title="No activity in this period" /> : <div style={{ overflowX: "auto" }}><table className="twr-table"><thead><tr><th>Salesperson</th><th>Inquiries / converted</th><th>Conversion</th><th>CRM enquiries</th><th>Quotations / sent</th><th>Avg quote turnaround</th><th>Quoted value</th><th>Ordered quotes</th><th>Confirmed orders</th><th>Confirmed value</th><th>Follow-ups done / due</th><th>Lost inquiries</th></tr></thead><tbody>{rows.map(r => <tr key={r.owner || "unassigned"}><td data-label="Salesperson"><b>{r.name}</b></td><td data-label="Inquiries / converted">{r.inquiries} / {r.convertedInquiries}</td><td data-label="Conversion">{rate(r.inquiryConversion)}</td><td data-label="CRM enquiries">{r.leads}</td><td data-label="Quotations / sent">{r.quotations} / {r.sentQuotations}</td><td data-label="Avg quote turnaround">{r.turnaroundHours==null?"—":r.turnaroundHours.toFixed(1)+" h"}</td><td data-label="Quoted value">{fmtMoney(r.quotedValue)}</td><td data-label="Ordered quotes">{r.orderedQuotations} · {rate(r.quotationOrderRate)}</td><td data-label="Confirmed orders">{r.confirmedOrders}</td><td data-label="Confirmed value">{fmtMoney(r.confirmedValue)}</td><td data-label="Follow-ups done / due">{r.followupsDone} / {r.followupsDue}</td><td data-label="Lost inquiries">{r.lostInquiries}</td></tr>)}</tbody></table></div>}
    </>}
  </Panel>;
}
