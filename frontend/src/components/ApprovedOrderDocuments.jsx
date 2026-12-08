import { useState } from "react";
import { useResource } from "../api/hooks.js";
import { downloadDocument, errorOf } from "../api/businessDocumentsApi.js";
import { Panel, Skeleton, fmtDate, StatusPill } from "./primitives.jsx";
export default function ApprovedOrderDocuments({ workOrderId }) {
  const { data, error, loading, reload } = useResource("/production/work-orders/" + workOrderId + "/approved-order-documents", {}, { live: ["BusinessDocument", "SalesOrder", "WorkOrder"] });
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(null);
  async function open(doc) { setBusy(doc._id); setFailure(""); try { await downloadDocument(doc); } catch (err) { setFailure((await errorOf(err)).message); } finally { setBusy(null); } }
  return <Panel title="Customer-approved order documents">
    <p className="twr-small twr-muted">Current approved order-level references inherited through this Work Order's Sales Order. Confirm which documents apply to this product; these references do not replace the frozen engineering drawing revision or its approval.</p>
    {failure && <p role="alert">{failure}</p>}
    {loading && !data ? <Skeleton height={100}/> : error ? <p role="alert">{error.message} <button className="btn btn--sm" onClick={reload}>Retry</button></p> : !data?.length ? <p>No current customer-approved technical documents on the linked order.</p> : <div className="stack">{data.map(d => <div key={d._id} className="twr-card"><div className="twr-card__head"><b>{d.title || d.docType}</b> <StatusPill value="Customer approved" tone="ok"/></div><div className="twr-small twr-muted">{d.docType} · Order v{d.version}{d.sourceVersion ? " · Source " + d.sourceNumber + " v" + d.sourceVersion : ""} · {fmtDate(d.approvedAt)}</div><button className="btn btn--sm" disabled={busy !== null} onClick={() => open(d)}>{busy === d._id ? "Downloading…" : "Download approved file"}</button></div>)}</div>}
  </Panel>;
}
