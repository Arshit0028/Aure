import { useEffect, useState } from "react";
import { UserRoundCheck, Send, CheckCircle2, MessageSquareWarning, ShieldCheck, Play } from "lucide-react";
import { get, post } from "../../api/client.js";
import { Modal, Field, TextArea, TextInput, Panel, StatusPill, fmtDate, fmtDateTime } from "../../components/primitives.jsx";
import { Facts } from "../o2c/journey.jsx";
import { TextDialog } from "../o2c/common.jsx";

/**
 * Design work on an order inquiry or a sales order — the same panel on both:
 *
 *   who works it   the Design Head assigns an engineer with a due date (engineers listed with their
 *                  load; one outside the record's division or product line cannot be chosen)
 *   the customer   the engineer sends the drawings / GTP through Sales, a round at a time; Sales
 *                  records the customer's decision; changes asked → a revised version → next round
 *   no approval    the Design Head records why a standard product needs none
 *
 * The server decides who may do what (`can` in the response) and enforces it again on each action.
 */

export const APPROVAL_TONE = { NONE: "neutral", SENT: "signal", CHANGES_REQUESTED: "warn", APPROVED: "ok" };
export const APPROVAL_WORD = { NONE: "Not sent to the customer", SENT: "With the customer", CHANGES_REQUESTED: "Changes asked", APPROVED: "Approved by the customer" };
const DOC_WORD = { DRAWING: "Drawing", GTP: "GTP", DATASHEET: "Datasheet", SPECIFICATION: "Specification" };
const STATUS_WORD = { REVIEWING: "reviewing", APPROVED: "approved", NOT_APPROVED: "not approved" };

/** Choose the engineer: eligible first, with their open work; ineligible ones say why. */
export function AssignDialog({ kind, id, current, busy, onClose, onSubmit }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [engineer, setEngineer] = useState(current?.engineer?._id || "");
  const [dueDate, setDueDate] = useState(current?.dueDate ? String(current.dueDate).slice(0, 10) : "");
  const [note, setNote] = useState("");
  useEffect(() => {
    get("/design/engineers", { kind, id }, { silent: true }).then((r) => setList(r.data)).catch((e) => setError(e.message || "The engineers could not be loaded."));
  }, [kind, id]);
  const chosen = list?.engineers?.find((e) => String(e._id) === String(engineer));
  return (
    <Modal open onClose={onClose} title={current?.engineer ? "Reassign the design work" : "Assign an engineer"}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || !chosen?.eligible} onClick={() => onSubmit({ engineer, dueDate: dueDate || undefined, note: note.trim() || undefined })}>{busy ? "Saving…" : current?.engineer ? "Reassign" : "Assign"}</button></>}>
      {list?.record && <p className="o2c-muted" style={{ marginTop: 0 }}>{list.record.number} · {list.record.division || "no division"} · {list.record.lines?.join(", ") || "product line not known yet"}</p>}
      {error && <div className="o2c-note" role="alert">{error}</div>}
      {!list && !error && <p className="o2c-muted">Loading engineers…</p>}
      {list && (
        <div className="dw-engineers" role="radiogroup" aria-label="Engineer">
          {list.engineers.length === 0 && <p className="o2c-muted">No one holds design.update. Give the design engineers their role on Setup › Users.</p>}
          {list.engineers.map((e) => (
            <label key={e._id} className={`dw-eng${e.eligible ? "" : " is-off"}${String(engineer) === String(e._id) ? " is-on" : ""}`}>
              <input type="radio" name="engineer" value={e._id} disabled={!e.eligible} checked={String(engineer) === String(e._id)} onChange={() => setEngineer(e._id)} />
              <span className="dw-eng__name">{e.name}{e.head ? <span className="o2c-muted"> · Design Head</span> : null}</span>
              <span className="dw-eng__meta">{e.lines?.length ? e.lines.join(", ") : "every line"} · {e.open} open{e.overdue ? ` · ${e.overdue} overdue` : ""}</span>
              {!e.eligible && <span className="dw-eng__why">{e.reason}</span>}
            </label>
          ))}
        </div>
      )}
      <div className="dw-row">
        <Field label="Due date"><TextInput type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
      </div>
      <Field label="Note to the engineer"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What matters on this job (losses, delivery, customer standard)…" /></Field>
    </Modal>
  );
}

/** Which documents go to the customer this round (current drawings / GTP not yet approved are ticked). */
export function SendDialog({ documents = [], busy, onClose, onSubmit }) {
  const [pick, setPick] = useState(() => new Set(documents.filter((d) => d.status !== "APPROVED").map((d) => String(d._id))));
  const [note, setNote] = useState("");
  const toggle = (id) => setPick((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const hasDesign = documents.some((d) => pick.has(String(d._id)) && ["DRAWING", "GTP"].includes(d.docType));
  return (
    <Modal open onClose={onClose} title="Send to the customer for approval"
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || !pick.size || !hasDesign} onClick={() => onSubmit({ documentIds: [...pick], note: note.trim() || undefined })}>{busy ? "Sending…" : `Send ${pick.size} document(s)`}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>Sales shares them with the customer and records the decision. A document the customer turned down goes again only as a revised version (upload it on Documents with “Upload a revised version”).</p>
      {!documents.length ? <div className="o2c-note">Attach the drawings / GTP under Documents first.</div> : (
        <ul className="dw-docs">
          {documents.map((d) => (
            <li key={d._id}><label><input type="checkbox" checked={pick.has(String(d._id))} onChange={() => toggle(String(d._id))} /> {DOC_WORD[d.docType] || d.docType} “{d.title}” v{d.version} <span className="o2c-muted">· {d.status ? STATUS_WORD[d.status] : "no status"}</span></label></li>
          ))}
        </ul>
      )}
      {!hasDesign && documents.length > 0 && <p className="dw-why">Include at least one drawing or GTP.</p>}
      <Field label="Note for Sales (optional)"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

/** Sales records what the customer said about the round. */
export function CustomerDecisionDialog({ round, busy, onClose, onSubmit }) {
  const [decision, setDecision] = useState("APPROVED");
  const [comments, setComments] = useState("");
  const ok = decision === "APPROVED" || comments.trim().length >= 5;
  return (
    <Modal open onClose={onClose} title={`The customer's decision — round ${round?.round || ""}`}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className={`btn ${decision === "APPROVED" ? "btn--primary" : "btn--danger"}`} disabled={busy || !ok} onClick={() => onSubmit({ decision, comments: comments.trim() || undefined })}>{busy ? "Saving…" : decision === "APPROVED" ? "Record: approved" : "Record: changes asked"}</button></>}>
      {round?.documents?.length > 0 && <p className="o2c-muted" style={{ marginTop: 0 }}>Sent {fmtDate(round.sentAt)} by {round.sentByName || "—"}: {round.documents.map((d) => `${DOC_WORD[d.docType] || d.docType} v${d.version}`).join(", ")}</p>}
      <div className="dw-choice" role="radiogroup" aria-label="Decision">
        <label className={decision === "APPROVED" ? "is-on" : ""}><input type="radio" name="decision" checked={decision === "APPROVED"} onChange={() => setDecision("APPROVED")} /> <CheckCircle2 size={15} aria-hidden="true" /> Approved</label>
        <label className={decision === "CHANGES_REQUESTED" ? "is-on" : ""}><input type="radio" name="decision" checked={decision === "CHANGES_REQUESTED"} onChange={() => setDecision("CHANGES_REQUESTED")} /> <MessageSquareWarning size={15} aria-hidden="true" /> Changes asked</label>
      </div>
      <Field label={`The customer's comments${decision === "CHANGES_REQUESTED" ? " *" : ""}`} hint={decision === "CHANGES_REQUESTED" ? "Design revises from these words (at least 5 characters)" : "Optional — e.g. approved vide mail of …"}>
        <TextArea rows={3} value={comments} onChange={(e) => setComments(e.target.value)} />
      </Field>
    </Modal>
  );
}

export function Rounds({ rounds = [] }) {
  if (!rounds.length) return <p className="twr-empty">Nothing sent to the customer yet.</p>;
  return (
    <ul className="o2c-list">
      {[...rounds].reverse().map((r) => (
        <li key={r.round}>
          <div className="o2c-list__head"><b>Round {r.round}</b><StatusPill value={r.decision === "APPROVED" ? "Approved" : r.decision === "CHANGES_REQUESTED" ? "Changes asked" : "With the customer"} tone={r.decision === "APPROVED" ? "ok" : r.decision ? "warn" : "signal"} /></div>
          <div className="twr-small">{(r.documents || []).map((d) => `${DOC_WORD[d.docType] || d.docType} “${d.title}” v${d.version}`).join(" · ")}</div>
          <div className="twr-muted twr-small">Sent {fmtDateTime(r.sentAt)} · {r.sentByName || "—"}{r.note ? ` · “${r.note}”` : ""}</div>
          {r.decision && <div className="twr-small">{r.decision === "APPROVED" ? "Approved" : "Changes asked"} {fmtDateTime(r.decidedAt)} · {r.decidedByName || "—"}{r.comments ? ` — “${r.comments}”` : ""}</div>}
        </li>
      ))}
    </ul>
  );
}

/**
 * The panel. `urls` names the actions on this record: { assign, start, send, decide, waive }.
 * `work` is the server's design-work view; `approval` = { blocker, documents }; `can` = what this person may do.
 */
export function DesignWorkPanel({ title = "Design work", kind, id, work, approval, can = {}, urls, busy, run, extra }) {
  const [dlg, setDlg] = useState(null);
  const act = (url, body, notify) => run(() => post(url, body, { notify }), { close: () => setDlg(null) });
  const w = work || {};
  const lastRound = (w.rounds || []).at(-1);
  const status = w.approvalStatus || "NONE";
  return (
    <Panel title={title}>
      <Facts rows={[
        ["Engineer", w.engineer ? `${w.engineer.name}${w.assignedByName ? ` · assigned by ${w.assignedByName} ${fmtDate(w.assignedAt)}` : ""}` : "Not assigned — the Design Head assigns it"],
        w.dueDate && ["Due", <span className={w.overdue ? "dw-late" : ""}>{fmtDate(w.dueDate)}{w.overdue ? " · overdue" : ""}</span>],
        w.engineer && ["Started", w.startedAt ? fmtDate(w.startedAt) : "Not yet"],
        w.note && ["Note from the Design Head", w.note],
        ["Customer approval", <><StatusPill value={w.waived ? "Not needed (Design Head)" : APPROVAL_WORD[status]} tone={w.waived ? "ok" : APPROVAL_TONE[status]} />{w.rounds?.length ? <span className="o2c-muted twr-small"> · {w.rounds.length} round(s)</span> : null}</>],
        w.waived && ["Why no approval", `${w.waived.reason} — ${w.waived.byName || ""} ${fmtDate(w.waived.at)}`],
        w.fromInquiry && ["From inquiry", `${w.fromInquiry.number}${w.fromInquiry.approvedRound ? ` — approved by the customer in round ${w.fromInquiry.approvedRound}` : ""}`],
      ]} />
      {approval?.blocker && <div className="o2c-note" role="note">{approval.blocker.message}</div>}
      <div className="twr-sub">Rounds with the customer</div>
      <Rounds rounds={w.rounds} />
      {w.assignments?.length > 1 && (
        <details className="dw-history"><summary>Assignment history ({w.assignments.length})</summary>
          <ul>{w.assignments.map((a, i) => <li key={i}>{a.engineerName} · by {a.byName || "—"} {fmtDateTime(a.at)}{a.dueDate ? ` · due ${fmtDate(a.dueDate)}` : ""}{a.note ? ` — ${a.note}` : ""}</li>)}</ul>
        </details>
      )}
      <div className="twr-card__actions" style={{ marginTop: 10 }}>
        {can.assign && urls.assign && <button className="btn" disabled={busy} onClick={() => setDlg("assign")}><UserRoundCheck size={14} aria-hidden="true" /> {w.engineer ? "Reassign" : "Assign an engineer"}</button>}
        {can.work && urls.start && w.engineer && !w.startedAt && <button className="btn" disabled={busy} onClick={() => act(urls.start, {}, "Work started")}><Play size={14} aria-hidden="true" /> Start the work</button>}
        {can.work && urls.send && status !== "SENT" && !w.waived && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg("send")}><Send size={14} aria-hidden="true" /> Send to the customer{lastRound ? ` (round ${lastRound.round + 1})` : ""}</button>}
        {can.decide && urls.decide && status === "SENT" && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg("decide")}>Record the customer's decision</button>}
        {can.waive && urls.waive && !w.waived && status !== "SENT" && status !== "APPROVED" && <button className="btn btn--ghost" disabled={busy} onClick={() => setDlg("waive")}><ShieldCheck size={14} aria-hidden="true" /> No customer approval needed…</button>}
        {extra}
      </div>
      {dlg === "assign" && <AssignDialog kind={kind} id={id} current={w} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(urls.assign, b, "Engineer assigned")} />}
      {dlg === "send" && <SendDialog documents={approval?.documents || []} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(urls.send, b, "Sent to Sales for the customer's approval")} />}
      {dlg === "decide" && <CustomerDecisionDialog round={lastRound} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => act(urls.decide, b, b.decision === "APPROVED" ? "Recorded: approved by the customer" : "Recorded: changes asked — Design is told")} />}
      {dlg === "waive" && <TextDialog title="No customer approval needed" intro="For a standard product the customer does not approve drawings for. The reason is kept on the record and in the audit log." label="Why" min={10} busy={busy} onClose={() => setDlg(null)} confirmLabel="Record it" onSubmit={(v) => act(urls.waive, { reason: v }, "Recorded: no customer approval needed")} />}
    </Panel>
  );
}

export default DesignWorkPanel;
