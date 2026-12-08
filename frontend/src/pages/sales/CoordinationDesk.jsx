import { useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../context/AuthContext.jsx";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Panel, StatusPill, Skeleton, EmptyState, fmtDate } from "../../components/primitives.jsx";
import "../../styles/tower.css";
import "../../styles/inquiry.css";
export default function CoordinationDesk() {
  const { user } = useAuth();
  if (!(user?.roleCodes || []).some(r => ["ADMIN","MANAGEMENT","COORDINATOR","SALES_COORDINATOR","DESIGN_COORDINATOR"].includes(r))) return <p role="alert">You do not have access to the coordination desk.</p>;
  return <Desk />;
}
function Desk() {
  const { data, meta, loading, error, reload } = useResource("/sales/inquiries/coordination", {}, { live: ["OrderInquiry"] });
  const [filter, setFilter] = useState("ALL");
  const rows = data || [];
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0,10);
  const late = r => Boolean(r.dueDate) && String(r.dueDate).slice(0,10) < today;
  const visible = rows.filter(r => filter === "ALL" || (filter === "OVERDUE" ? late(r) : r.waitingOn === filter));
  return <>
    <PageHeader eyebrow={<Link to="/sales/inquiries">Order inquiries</Link>} title="Sales–Design coordination" subtitle="Open costing, design and document requests, responsible department and response deadlines. Scope follows your existing plant and record access." />
    {meta?.truncated && <p role="status">Showing the earliest 500 requests only.</p>}
    <div className="inq-tiles">{[["ALL","Open requests"],["DESIGN","Awaiting Design"],["SALES","Awaiting Sales"],["OVERDUE","Overdue"]].map(([k,label]) => <button key={k} type="button" className="inq-tile" aria-pressed={filter === k} onClick={() => setFilter(k)}><span className="inq-tile__n">{rows.filter(r => k === "ALL" || (k === "OVERDUE" ? late(r) : r.waitingOn === k)).length}</span><span className="inq-tile__l">{label}</span></button>)}</div>
    <Panel title="Response queue">{loading && !data ? <Skeleton height={200} /> : error ? <div role="alert">{error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></div> : !visible.length ? <EmptyState title="No matching open requests" /> : <table className="twr-table"><thead><tr><th>Inquiry / customer</th><th>Document</th><th>Waiting on</th><th>Responsible person</th><th>Due</th></tr></thead><tbody>{visible.map(r => <tr key={r.requestId}><td data-label="Inquiry"><Link to={"/sales/inquiries/" + r._id}>{r.number}</Link><div className="twr-small">{r.customerName}</div></td><td data-label="Document"><b>{r.docType}</b><div className="twr-small">{r.description}</div></td><td data-label="Waiting on">{r.waitingOn === "DESIGN" ? "Design" : "Sales"}<div className="twr-small">{r.status.replaceAll("_"," ").toLowerCase()}</div></td><td data-label="Responsible person">{(r.waitingOn === "DESIGN" ? r.engineer : r.ownerName) || "Unassigned"}</td><td data-label="Due">{fmtDate(r.dueDate)} {late(r) && <StatusPill value="Overdue" tone="alert" />}</td></tr>)}</tbody></table>}</Panel>
  </>;
}
