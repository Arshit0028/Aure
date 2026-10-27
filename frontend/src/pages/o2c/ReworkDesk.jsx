import { useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { CircleAlert } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, TableSkeleton, EmptyState, StatusPill, Modal, Field, TextInput, TextArea, fmtDateTime, fmtNum } from "../../components/primitives.jsx";
import { useRunner, words } from "./common.jsx";

/**
 * Stage inspection and rework — O2C-502 … 504.
 *   Stage inspections: operations marked for inspection that are done and waiting, and the
 *   inspections open on them. Quality raises and records them; the next operation is not
 *   booked until the stage passes.
 *   Rework: every failed stage or final inspection raises a rework order. Production records
 *   the rectification, which raises the re-inspection; a pass closes it, a fail opens the next
 *   round. Quality may cancel one (scrap, or accept as is) with the reason.
 */
const TONE = { OPEN: "signal", IN_PROGRESS: "info", AWAITING_REINSPECTION: "warn", CLOSED: "ok", CANCELLED: "neutral" };

export default function ReworkDesk() {
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") === "stage" ? "stage" : "rework";
  const status = sp.get("status") || "OPEN";
  const search = sp.get("search") || "";
  const set = (k, v) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const typing = useRef(null);
  return (
    <>
      <PageHeader eyebrow="Quality" title="Stage inspection and rework" subtitle="QC accepted? — no: rework or rectification, then re-inspection (O2C-502 … 504)." />
      <div className="dsk-tabs" role="tablist">
        {[["rework", "Rework orders"], ["stage", "Stage inspections"]].map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`dsk-tab${tab === k ? " is-on" : ""}`} onClick={() => set("tab", k === "rework" ? "" : k)}>{l}{tab === k && <span className="dsk-tab__bar" />}</button>
        ))}
      </div>
      {tab === "rework" ? (
        <>
          <div className="o2c-toolbar">
            <input className="input" type="search" placeholder="Rework, work order or inspection number…" defaultValue={search} aria-label="Search rework"
              onChange={(e) => { const v = e.target.value.trim(); clearTimeout(typing.current); typing.current = setTimeout(() => set("search", v), 300); }} />
            <select className="select" value={status} onChange={(e) => set("status", e.target.value === "OPEN" ? "" : e.target.value)} aria-label="Status">
              <option value="OPEN">Open (not closed)</option><option value="AWAITING_REINSPECTION">Waiting for re-inspection</option><option value="CLOSED">Closed</option><option value="CANCELLED">Cancelled</option><option value="ALL">All</option>
            </select>
          </div>
          <ReworkList status={status} search={search} />
        </>
      ) : <StageQueue />}
    </>
  );
}

function ReworkList({ status, search }) {
  const { can } = useAuth();
  const { data, loading, error, reload } = useResource("/quality/rework", { status, search: search || undefined }, { live: ["Inspection", "WorkOrder"] });
  const { busy, run } = useRunner(reload);
  const [dlg, setDlg] = useState(null);
  const rows = data || [];
  if (error && !rows.length) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "Rework could not be loaded."}</div>;
  return (
    <Panel padded={false}>
      {loading && !rows.length ? <TableSkeleton rows={5} cols={6} /> : !rows.length ? <EmptyState title="No rework here" body={status === "OPEN" ? "Nothing waiting on rework or re-inspection." : "No rework order matches."} /> : (
        <div className="table-wrap"><table className="grid-table o2c-table">
          <thead><tr><th>Rework</th><th>Work order</th><th>Found at</th><th>Defects</th><th>Status</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r._id}>
              <td data-label="Rework"><b>{r.number}</b><div className="o2c-muted o2c-small">round {r.round} · {fmtNum(r.quantity, 3)} to rectify</div></td>
              <td data-label="Work order"><Link to={`/workflow/work-orders/${r.workOrder}`}>{r.woNumber}</Link><div className="o2c-muted o2c-small">{r.item?.sku || ""}</div></td>
              <td data-label="Found at">{r.stage === "FINAL" ? "Final inspection" : `Operation ${r.operationSeq}${r.operationName ? ` — ${r.operationName}` : ""}`}
                <div className="o2c-small"><Link to={`/quality/inspections/${r.inspection}`}>{r.inspectionNumber}</Link>{r.reinspection ? <> → re-inspection <Link to={`/quality/inspections/${r.reinspection}`}>{r.reinspectionNumber}</Link></> : null}</div></td>
              <td data-label="Defects" className="o2c-small">{(r.defects || []).map((d) => d.characteristic).join("; ") || "—"}
                {r.actionTaken && <div className="o2c-muted">Done: {r.actionTaken}{r.rootCause ? ` · cause: ${r.rootCause}` : ""}</div>}
                {r.cancelReason && <div className="o2c-muted">{r.disposition === "USE_AS_IS" ? "Accepted as is" : "Scrapped"}: {r.cancelReason}</div>}</td>
              <td data-label="Status"><StatusPill value={words(r.status)} tone={TONE[r.status]} /><div className="o2c-muted o2c-small">{fmtDateTime(r.updatedAt || r.createdAt)}</div></td>
              <td data-label="">
                <div className="dsk-actions">
                  {r.status === "OPEN" && can("production.update") && <button className="btn btn--sm" disabled={busy} onClick={() => run(() => post(`/quality/rework/${r._id}/start`, {}, { notify: `${r.number} started` }))}>Start</button>}
                  {["OPEN", "IN_PROGRESS"].includes(r.status) && can("production.update") && <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => setDlg({ k: "done", r })}>Rectification done</button>}
                  {!["CLOSED", "CANCELLED"].includes(r.status) && can("quality.approve") && <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setDlg({ k: "cancel", r })}>Scrap / accept as is</button>}
                </div>
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {dlg?.k === "done" && <DoneDialog r={dlg.r} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`/quality/rework/${dlg.r._id}/complete`, b, { notify: "Rectification recorded — re-inspection raised for quality" }), { close: () => setDlg(null) })} />}
      {dlg?.k === "cancel" && <CancelDialog r={dlg.r} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`/quality/rework/${dlg.r._id}/cancel`, b, { notify: `${dlg.r.number} cancelled` }), { close: () => setDlg(null) })} />}
    </Panel>
  );
}

function DoneDialog({ r, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ actionTaken: "", rootCause: "" });
  return (
    <Modal open onClose={onClose} title={`Rectification on ${r.woNumber} — ${r.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || f.actionTaken.trim().length < 10} onClick={() => onSubmit({ actionTaken: f.actionTaken.trim(), rootCause: f.rootCause.trim() || undefined })}>Done — raise the re-inspection</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>Defects: {(r.defects || []).map((d) => `${d.characteristic}${d.remarks ? ` (${d.remarks})` : ""}`).join("; ") || "see the inspection"}</p>
      <Field label="What was done *" hint="At least 10 characters — quality reads it before re-inspecting"><TextArea rows={3} value={f.actionTaken} onChange={(e) => setF({ ...f, actionTaken: e.target.value })} aria-required="true" /></Field>
      <Field label="Root cause"><TextInput value={f.rootCause} onChange={(e) => setF({ ...f, rootCause: e.target.value })} /></Field>
    </Modal>
  );
}

function CancelDialog({ r, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ disposition: "", reason: "" });
  return (
    <Modal open onClose={onClose} title={`Cancel rework ${r.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--danger" disabled={busy || !f.disposition || f.reason.trim().length < 10} onClick={() => onSubmit({ disposition: f.disposition, reason: f.reason.trim() })}>Cancel the rework</button></>}>
      <div className="o2c-check__opts" role="radiogroup" aria-label="What happens instead">
        {[["SCRAP", "Scrap it"], ["USE_AS_IS", "Accept as is (quality concession)"]].map(([v, l]) => <label key={v} className={f.disposition === v ? "is-on" : ""}><input type="radio" name="disp" checked={f.disposition === v} onChange={() => setF({ ...f, disposition: v })} /> {l}</label>)}
      </div>
      {f.disposition === "USE_AS_IS" && r.stage === "IN_PROCESS" && <p className="o2c-note">Accepting as is lets the next operation be booked without a passed re-inspection.</p>}
      <Field label="Reason *" hint="At least 10 characters — e.g. the NCR or customer concession reference"><TextArea rows={2} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} aria-required="true" /></Field>
    </Modal>
  );
}

function StageQueue() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const { data, loading, error, reload } = useResource("/quality/stage-queue", null, { live: ["Inspection", "WorkOrder", "ProductionEntry"] });
  const { busy, run } = useRunner(reload);
  if (error && !data) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "The stage queue could not be loaded."}</div>;
  const open = data?.open || [];
  const due = data?.due || [];
  return (
    <>
      <Panel title="Operations done — stage inspection to raise" padded={false}>
        {loading && !data ? <TableSkeleton rows={3} cols={4} /> : !due.length ? <EmptyState title="Nothing waiting" body="Inspections are raised automatically when a marked operation's last quantity is posted; anything missed shows here." /> : (
          <div className="table-wrap"><table className="grid-table o2c-table">
            <thead><tr><th>Work order</th><th>Operation</th><th className="num">Done</th><th /></tr></thead>
            <tbody>{due.map((d) => (
              <tr key={`${d.workOrder}-${d.operationSeq}`}>
                <td data-label="Work order"><Link to={`/workflow/work-orders/${d.workOrder}`}>{d.number}</Link><div className="o2c-muted o2c-small">{d.salesOrderNumber || ""}</div></td>
                <td data-label="Operation">{d.operationSeq} — {d.operationName || "unnamed"} <span className="o2c-muted o2c-small">({words(d.status)})</span></td>
                <td data-label="Done" className="num">{fmtNum(d.completedQty, 3)}</td>
                <td data-label="">{can("quality.update") && <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => run(async () => { const { data: x } = await post("/quality/stage-inspections", { workOrderId: d.workOrder, operationSeq: d.operationSeq }, { notify: "Stage inspection raised" }); if (x?._id) navigate(`/quality/inspections/${x._id}`); })}>Raise inspection</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>
      <Panel title="Stage inspections open" padded={false}>
        {!open.length ? <EmptyState title="None open" /> : (
          <div className="table-wrap"><table className="grid-table o2c-table">
            <thead><tr><th>Inspection</th><th>Work order</th><th>Operation</th><th>Raised</th></tr></thead>
            <tbody>{open.map((i) => (
              <tr key={i._id}>
                <td data-label="Inspection"><Link to={`/quality/inspections/${i._id}`}><b>{i.number}</b></Link>{i.reworkOrder && <div className="o2c-muted o2c-small">re-inspection after rework</div>}</td>
                <td data-label="Work order"><Link to={`/workflow/work-orders/${i.referenceId}`}>{i.referenceNumber}</Link></td>
                <td data-label="Operation">{i.operationSeq} — {i.operationName || ""}</td>
                <td data-label="Raised" className="o2c-small">{fmtDateTime(i.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>
    </>
  );
}
