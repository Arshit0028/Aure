import { useState } from "react";
import { CheckCircle2, CircleAlert, RotateCcw, Send, XCircle } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { post } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, StatusPill, Skeleton, fmtMoney, fmtNum, fmtDateTime } from "./primitives.jsx";

/**
 * Cost close for one work order (services/woCostClose.js): the variances against the estimate,
 * a reason for every one beyond tolerance, submitted by costing and approved by someone else.
 *
 *   GET  /wo-costing/work-orders/:id/close            preview + live close + versions
 *   POST /wo-costing/work-orders/:id/close            { reasons, note }
 *   POST /wo-costing/work-orders/:id/close/decision   { decision, note }
 *   POST /wo-costing/work-orders/:id/close/reopen     { reason }
 */
const KIND = { BUCKET: "bucket", PRICE: "price", USAGE: "usage", UNPRICED: "no estimate", WASTAGE: "wastage", ABSORPTION: "into stock", TOTAL: "total" };
const varTone = (v) => (v > 0 ? "wcv-over" : v < 0 ? "wcv-under" : "muted");

export default function CostClosePanel({ woId, onChanged }) {
  const { can, user } = useAuth();
  const toast = useToast();
  const { data: d, loading, error, reload } = useResource(`/wo-costing/work-orders/${woId}/close`, null, { live: ["WoCostClose", "MaterialIssue", "ProductionEntry"] });
  const [reasons, setReasons] = useState({});
  const [note, setNote] = useState("");
  const [decisionNote, setDecisionNote] = useState("");
  const [reopenWhy, setReopenWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  if (loading && !d) return <Panel title="Cost close"><Skeleton height={120} /></Panel>;
  if (error && !d) return <Panel title="Cost close"><p className="dsk-warn" role="alert">{error.message}</p></Panel>;
  if (!d) return null;

  const live = d.live;
  const lines = live ? live.variances : d.lines;
  const mine = live && String(live.submittedBy) === String(user?.id || user?._id);
  const act = async (path, body, done) => {
    setBusy(true);
    setProblem(null);
    try {
      await post(`/wo-costing/work-orders/${woId}/${path}`, body, { silent: true });
      toast.success(done);
      setReasons({}); setNote(""); setDecisionNote(""); setReopenWhy("");
      await reload();
      onChanged?.();
    } catch (e) {
      setProblem({ text: e.message, missing: e.details?.missing });
    } finally {
      setBusy(false);
    }
  };
  const missing = new Set(problem?.missing || []);

  return (
    <Panel title="Cost close — variances, reasons, approval"
      actions={live ? <StatusPill value={live.status} /> : <span className="pill neutral">not closed</span>}>
      <div className="wcc">
        <p className="muted cr-small">
          A variance needs a reason when it is more than {fmtMoney(d.tolerance.amount)} and more than {fmtNum(d.tolerance.pct, 1)}% of its estimate.
          Price and usage are shown separately even when they cancel out. Positive = cost more than planned.
        </p>

        {live && (
          <div className="wcc-state" role="status">
            <b>Version {live.version}</b> submitted by {live.submittedByName || "—"} on {fmtDateTime(live.submittedAt)}
            {live.status === "APPROVED" && <> · approved by {live.decidedByName} on {fmtDateTime(live.decidedAt)}{live.decisionNote ? ` — ${live.decisionNote}` : ""}</>}
            {live.note && <div className="muted cr-small">Note: {live.note}</div>}
            {live.driftSinceSubmit ? <div className="dsk-warn cr-small"><CircleAlert size={13} aria-hidden="true" /> Actual cost has moved by {fmtMoney(live.driftSinceSubmit)} since this was submitted{live.status === "SUBMITTED" ? " — it has to be rejected and resubmitted." : " — reopen it to close again."}</div> : null}
          </div>
        )}
        {!live && d.blockers.length > 0 && (
          <div className="dsk-blockers" role="note">{d.blockers.map((b) => <p key={b}><CircleAlert size={13} aria-hidden="true" /> {b}</p>)}</div>
        )}

        <div className="table-wrap"><table className="grid-table dsk-table wcc-table">
          <thead><tr><th>Variance</th><th className="num">Estimate</th><th className="num">Actual</th><th className="num">Variance</th><th>Reason</th></tr></thead>
          <tbody>{lines.map((l) => (
            <tr key={l.key} className={l.kind === "TOTAL" ? "wcc-total" : ""}>
              <td data-label="Variance">{l.label}<div className="muted cr-small">{KIND[l.kind] || l.kind}</div></td>
              <td data-label="Estimate" className="num">{l.estimated == null ? "—" : fmtMoney(l.estimated)}</td>
              <td data-label="Actual" className="num">{l.actual == null ? "—" : fmtMoney(l.actual)}</td>
              <td data-label="Variance" className="num"><span className={varTone(l.variance)}>{fmtMoney(l.variance)}{l.variancePct != null ? ` (${l.variancePct > 0 ? "+" : ""}${fmtNum(l.variancePct, 1)}%)` : ""}</span></td>
              <td data-label="Reason">
                {!live && d.canSubmit && can("costing.update") && l.kind !== "TOTAL" && l.kind !== "WASTAGE" ? (
                  <input className={`input wcc-reason${missing.has(l.label) ? " is-missing" : ""}`} value={reasons[l.key] ?? ""} onChange={(e) => setReasons({ ...reasons, [l.key]: e.target.value })}
                    placeholder={l.needsReason ? "Reason required" : "Optional"} aria-label={`Reason for ${l.label}`} aria-required={l.needsReason} maxLength={500} />
                ) : (l.reason || (l.needsReason ? <span className="dsk-warn cr-small">reason required</span> : <span className="muted">—</span>))}
              </td>
            </tr>
          ))}</tbody>
        </table></div>

        {problem && <p className="dsk-warn" role="alert"><CircleAlert size={13} aria-hidden="true" /> {problem.text}</p>}

        {!live && d.canSubmit && can("costing.update") && (
          <div className="wcc-actions">
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the approver (optional)" aria-label="Note for the approver" maxLength={1000} />
            <button className="btn btn-signal" disabled={busy} onClick={() => act("close", { reasons, note }, "Cost close submitted for approval")}><Send size={14} /> Submit cost close</button>
          </div>
        )}

        {live?.status === "SUBMITTED" && can("costing.approve") && !mine && (
          <div className="wcc-actions">
            <input className="input" value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} placeholder="Decision note (required to reject)" aria-label="Decision note" maxLength={1000} />
            <button className="btn btn-signal" disabled={busy} onClick={() => act("close/decision", { decision: "APPROVE", note: decisionNote }, "Cost close approved")}><CheckCircle2 size={14} /> Approve</button>
            <button className="btn" disabled={busy} onClick={() => act("close/decision", { decision: "REJECT", note: decisionNote }, "Cost close rejected")}><XCircle size={14} /> Reject</button>
          </div>
        )}
        {live?.status === "SUBMITTED" && mine && <p className="muted cr-small">Waiting for another costing approver — the person who submits a close cannot approve it.</p>}

        {live?.status === "APPROVED" && can("costing.approve") && (
          <div className="wcc-actions">
            <input className="input" value={reopenWhy} onChange={(e) => setReopenWhy(e.target.value)} placeholder="Why it is reopened (at least 10 characters)" aria-label="Reason to reopen" maxLength={500} />
            <button className="btn" disabled={busy} onClick={() => act("close/reopen", { reason: reopenWhy }, "Cost close reopened")}><RotateCcw size={14} /> Reopen</button>
          </div>
        )}

        {d.versions.length > 0 && (
          <details className="wcc-versions">
            <summary>History · {d.versions.length} version{d.versions.length === 1 ? "" : "s"}</summary>
            <ol className="dsk-timeline">{d.versions.flatMap((v) => (v.history || []).map((h, i) => (
              <li key={`${v._id}-${i}`}><span className="dsk-timeline__dot" />
                <div>v{v.version} {String(h.action).toLowerCase()}{h.note ? ` — ${h.note}` : ""}<div className="muted cr-small">{fmtDateTime(h.at)}{h.byName ? ` · ${h.byName}` : ""}</div></div></li>
            ))).reverse()}</ol>
          </details>
        )}
      </div>
    </Panel>
  );
}
