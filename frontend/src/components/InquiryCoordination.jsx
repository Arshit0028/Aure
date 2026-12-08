import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext.jsx";
import { post } from "../api/client.js";
import { Panel, StatusPill, fmtDateTime, fmtDate } from "./primitives.jsx";
const TYPES = ["GTP", "DRAWING", "SPECIFICATION", "DATASHEET", "OTHER"];
const label = s => String(s || "").replaceAll("_", " ").toLowerCase();
export default function InquiryCoordination({ inquiry: d, designSide, busy, run }) {
  const navigate = useNavigate();
  const { can } = useAuth();
  const [type, setType] = useState("GTP");
  const [description, setDescription] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [drafts, setDrafts] = useState({});
  const [costNote, setCostNote] = useState("");
  const open = !["CONVERTED", "LOST", "CANCELLED"].includes(d.status);
  const write = !designSide && d.can.edit && open;
  const base = "/sales/inquiries/" + d._id;
  const design = "/design/inquiries/" + d._id;
  const change = (id, patch) => setDrafts(v => ({ ...v, [id]: { ...v[id], ...patch } }));
  const act = (r, action) => run(() => post((designSide ? design : base) + "/document-requests/" + r._id, { action, ...drafts[r._id] }, { notify: "Document request updated" }));
  return <div className="inq-wide">
    <Panel title="Commercial acceptance" actions={<StatusPill value={label(d.costingDecision?.status || "AWAITING_COSTING")} tone={d.costingDecision?.status === "ACCEPTED" ? "ok" : "neutral"} />}>
      <p className="twr-muted twr-small">Customer acceptance of Design's current approved prices is separate from drawing/GTP approval. A new costing version invalidates earlier acceptance.</p>
      {!designSide && (d.quotation ? <Link className="btn btn--sm" to={"/sales/quotations/" + d.quotation._id}>Open {d.quotation.number}</Link> : write && d.costingDecision?.status === "ACCEPTED" && can("sales.quotation.create") && <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => run(async () => { const { data } = await post(base + "/quotation", {}, { notify: "Quotation ready" }); navigate("/sales/quotations/" + data.quotation._id + "/edit"); })}>Create quotation from inquiry</button>)}
      {d.costingDecision?.last && <p className="twr-small">Last decision: {label(d.costingDecision.last.decision)} · {fmtDateTime(d.costingDecision.last.at)} · {d.costingDecision.last.byName} — {d.costingDecision.last.note}</p>}
      {write && d.costingDecision?.ready && <><label className="twr-small">Customer response / reference<textarea className="input" value={costNote} maxLength={1000} onChange={e => setCostNote(e.target.value)} /></label><div className="twr-links">{["ACCEPTED", "REJECTED"].map(decision => <button key={decision} className={"btn btn--sm " + (decision === "ACCEPTED" ? "btn--primary" : "")} disabled={busy || !costNote.trim()} onClick={() => run(() => post(base + "/costing-decision", { decision, note: costNote }, { notify: "Customer response recorded" }))}>{decision === "ACCEPTED" ? "Record acceptance" : "Record rejection"}</button>)}</div></>}
    </Panel>
    <Panel title="Technical document requests">
      <p className="twr-small twr-muted">Request, submit and review documents here. Upload files in the document register below; internal acceptance does not replace customer approval.</p>
      {write && d.status !== "DRAFT" && <div className="inq-form"><div className="inq-grid"><label>Document type<select className="input" value={type} onChange={e => setType(e.target.value)}>{TYPES.map(t => <option key={t}>{t}</option>)}</select></label><label>Response due<input className="input" type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} /></label></div><label>Requirement<textarea className="input" maxLength={500} value={description} onChange={e => setDescription(e.target.value)} /></label><button className="btn btn--primary" disabled={busy || !description.trim() || !dueDate} onClick={() => run(() => post(base + "/document-requests", { docType: type, description, dueDate }, { notify: "Requested from Design" }))}>Request from Design</button></div>}
      {(d.documentRequests || []).length === 0 && <p className="twr-empty">No document requests yet.</p>}
      {(d.documentRequests || []).map(r => {
        const draft = drafts[r._id] || {};
        const awaitingDesign = ["REQUESTED", "REVISION_REQUIRED"].includes(r.status);
        const late = r.status !== "ACCEPTED" && String(r.dueDate).slice(0,10) < new Date(Date.now() + 330 * 60000).toISOString().slice(0,10);
        const choices = (d.requestDocuments || []).filter(doc => doc.docType === r.docType && String(doc._id) !== String(r.document || ""));
        return <article key={r._id} className="twr-card" style={{ marginTop: 10 }}>
          <div className="twr-card__head"><b>{r.number ? r.number+" · " : ""}{r.docType}</b><StatusPill value={label(r.status)} tone={r.status === "ACCEPTED" ? "ok" : "signal"} />{late && <StatusPill value="Overdue" tone="alert" />}</div>
          <p>{r.description}</p><div className="twr-small twr-muted">Due {fmtDate(r.dueDate)} · {r.requestedByName || "Sales"}{r.documentVersion != null ? " · submitted revision " + r.documentVersion : ""}</div>
          {open && designSide && d.can.work && awaitingDesign && <><label>Uploaded document<select className="input" value={draft.documentId || ""} onChange={e => change(r._id, { documentId: e.target.value })}><option value="">Select current revision…</option>{choices.map(doc => <option key={doc._id} value={doc._id}>{doc.title || doc.docType} · v{doc.version}</option>)}</select></label><button className="btn btn--primary btn--sm" disabled={busy || !draft.documentId} onClick={() => act(r, "SUBMIT")}>Submit to Sales</button></>}
          {write && r.status === "SUBMITTED" && <><label>Review remark<textarea className="input" maxLength={500} value={draft.note || ""} onChange={e => change(r._id, { note: e.target.value })} /></label><div className="twr-links"><button className="btn btn--primary btn--sm" disabled={busy || !draft.note?.trim()} onClick={() => act(r, "ACCEPT")}>Accept internally</button><button className="btn btn--sm" disabled={busy || !draft.note?.trim()} onClick={() => act(r, "REVISE")}>Request revision</button></div></>}
          <details><summary className="twr-small">Request history ({r.events?.length || 0})</summary><ol className="twr-history">{(r.events || []).map((e,i) => <li key={i}>{label(e.action)}{e.note ? " — " + e.note : ""}<div className="twr-small twr-muted">{fmtDateTime(e.at)} · {e.byName}{e.version != null ? " · v" + e.version : ""}</div></li>)}</ol></details>
        </article>;
      })}
    </Panel>
  </div>;
}
