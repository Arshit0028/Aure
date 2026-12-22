import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, FilePenLine, FileText, History, Plus, Trash2, X } from "lucide-react";
import { post } from "../../api/client.js";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { fmtDateTime } from "../primitives.jsx";
import { SavedPoTerms } from "./ChangePoTerms.jsx";
import "../../styles/poTermsRevision.css";

const blank = () => ({ heading: "", body: "" });
const clean = c => ({ heading: (c.heading || "").trim(), body: c.body.trim() });
const same = (a, b) => !!a && !!b && a.heading === b.heading && a.body === b.body;
const revisionLabel = n => n ? "T" + n : "Original";

function ClauseComparison({ original, candidate, history, approved }) {
  const [all, setAll] = useState(false);
  // Clause numbers are contractual. Insertions and removals can change the
  // numbering of every subsequent clause, so compare by printed position.
  const pairs = Array.from({ length: Math.max(original.length, candidate?.length || 0) }, (_, i) => ({
    number: i + 1, left: original[i], right: candidate?.[i],
  }));
  const changes = pairs.filter(row => !same(row.left, row.right));
  const visible = !candidate || all || !changes.length ? pairs : changes;
  const clause = (item, label, fallback) => <article>
    {candidate && <small>{label}</small>}
    {item ? <><strong>{item.heading}</strong><p>{item.body}</p></> : <em>{fallback}</em>}
  </article>;
  return <section className="pot-reading">
    {candidate && <div className="pot-controls">
      <strong>{changes.length} {changes.length === 1 ? "change" : "changes"} · {candidate.length} clauses</strong>
      {changes.length > 0 && changes.length < pairs.length &&
        <button onClick={() => setAll(!all)}>{all ? "Changes only" : "Show all clauses"}</button>}
    </div>}
    {!pairs.length && <p>No saved clauses</p>}
    {visible.map(({ number, left, right }) => <div key={number} className="pot-pair" data-changed={candidate && !same(left, right)}>
      <h3>Clause {number}</h3>
      <div className={candidate ? "pot-compare" : ""}>
        {clause(left, history ? "Before" : "Issued", "New clause")}
        {candidate && clause(right, approved ? "Approved" : "Proposed", "Removed")}
      </div>
    </div>)}
  </section>;
}

function Editor({ po, rows, setRows, index, select }) {
  const kind = po.poType === "SERVICE" ? "SERVICE_PURCHASE_ORDER" : "PURCHASE_ORDER";
  const { data } = useResource("/settings/terms?module=" + kind, undefined, { quiet: true });
  const templates = Array.isArray(data) ? data.filter(t => t.isActive !== false && t.module === kind &&
    t.clauses?.length && t.clauses.length <= 100) : [];
  const active = useRef(null);
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  const current = rows[index];
  const update = patch => setRows(rows.map((c, i) => i === index ? { ...c, ...patch } : c));
  function copy(id) {
    const t = templates.find(t => t._id === id);
    if (!t || !window.confirm("Replace these draft clauses with a copy of " + t.title + "? The approved PO stays unchanged.")) return;
    setRows(t.clauses.map(c => ({ heading: c.heading || "", body: c.text || "" })));
    select(0);
  }
  function remove() {
    if ((current.heading || current.body) && !window.confirm("Remove clause " + (index + 1) + " from this draft?")) return;
    setRows(rows.filter((_, i) => i !== index));
    select(Math.min(index, rows.length - 2));
  }
  return <>
    <div className="pot-controls">
      <strong>Clause {index + 1} of {rows.length}</strong>
      <button aria-label="Previous clause" disabled={!index} onClick={() => select(index - 1)}><ChevronLeft /></button>
      <button aria-label="Next clause" disabled={index === rows.length - 1} onClick={() => select(index + 1)}><ChevronRight /></button>
      {templates.length > 0 && <select aria-label="Copy clauses from template" value="" onChange={e => copy(e.target.value)}>
        <option value="">Copy from template…</option>
        {templates.map(t => <option key={t._id} value={t._id}>{t.title} · v{t.version}</option>)}
      </select>}
    </div>
    <div className="pot-split">
      <nav aria-label="Clauses">{rows.map((c, i) => <button key={i} ref={i === index ? active : null} aria-current={i === index}
        onClick={() => select(i)} title={c.heading || c.body.slice(0, 80)}>
        <span>{i + 1}</span><span>{c.heading || c.body || "New clause"}</span>
      </button>)}</nav>
      <div className="pot-fields">
        <select className="pot-picker" aria-label="Go to clause" value={index} onChange={e => select(Number(e.target.value))}>
          {rows.map((c, i) => <option key={i} value={i}>{i + 1}. {c.heading || c.body.slice(0, 32) || "New clause"}</option>)}
        </select>
        <label>Clause heading<input maxLength={160} placeholder="Optional heading" value={current.heading}
          onChange={e => update({ heading: e.target.value })} /></label>
        <label>Clause text<textarea key={index} value={current.body} maxLength={4000} rows={7}
          placeholder="Enter the terms for this order" onChange={e => update({ body: e.target.value })} /></label>
        <div className="pot-controls">
          <button disabled={rows.length >= 100} onClick={() => { select(rows.length); setRows([...rows, blank()]); }}><Plus /> Add clause</button>
          <button className="pot-danger" disabled={rows.length === 1} onClick={remove}><Trash2 /> Remove</button>
          <small>{current.body.length} / 4000</small>
        </div>
      </div>
    </div>
  </>;
}

function RevisionDialog({ po, data, endpoint, mode, close, saved }) {
  const dialog = useRef(null);
  const { user } = useAuth();
  const toast = useToast();
  const [rows, setRows] = useState(() => data.current.clauses.length ? data.current.clauses : [blank()]);
  const [index, select] = useState(0);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [entry, setEntry] = useState(data.history.length - 1);
  const editing = mode === "edit";
  const pending = mode === "pending";
  const record = pending ? data.pending : mode === "history" ? data.history[entry] : null;
  const original = record?.before || data.current;
  const candidate = editing ? rows.map(clean) : record?.proposed.clauses;
  const decide = pending && data.canDecide;
  const own = pending && String(data.pending.requestedBy) === String(user?._id || user?.id);
  const changed = editing && (rows.length !== original.clauses.length ||
    candidate.some((c, i) => !same(c, original.clauses[i] && clean(original.clauses[i]))));
  const title = { edit: review ? "Review your changes" : "Revise T&C", pending: "Review T&C revision",
    history: "T&C history", issued: "Issued terms" }[mode];
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  function cancel() {
    if (!busy && (!(changed || reason.trim()) || window.confirm("Discard unsaved changes?"))) close();
  }
  function compare() {
    const invalid = rows.findIndex(c => !c.body.trim() || c.body.length > 4000 || c.heading.length > 160);
    if (invalid >= 0) {
      select(invalid);
      setError("Check clause " + (invalid + 1) + ". Enter text and keep the heading within 160 characters and the body within 4,000.");
      return;
    }
    setError("");
    setReview(true);
  }
  async function submit(action) {
    if (busy || reason.trim().length < 10) return;
    if (action === "APPROVE" && !window.confirm("Approve these clauses for the issued PO and its PDF? The order value will stay unchanged.")) return;
    setBusy(true);
    setError("");
    try {
      if (action === "PROPOSE") {
        await post(endpoint, { base: data.base, reason: reason.trim(), clauses: candidate }, { silent: true });
      } else {
        await post(endpoint + "/decision", { requestId: record.requestId, action, reason: reason.trim() }, { silent: true });
      }
      toast.success({ PROPOSE: "Submitted for approval. The issued PDF is unchanged.",
        APPROVE: "Terms approved. Preview the revised PO PDF.", REJECT: "Revision rejected. The issued terms are unchanged." }[action]);
      saved();
    } catch (e) {
      setError(e.message || "Could not save the revision. Try again.");
      setBusy(false);
    }
  }
  const disabled = busy || reason.trim().length < 10;
  return <dialog className="pot-dialog" ref={dialog} aria-labelledby="pot-title" onCancel={e => { e.preventDefault(); cancel(); }}>
    <header><div><small>{po.number} · {revisionLabel(data.base.termsRevisionNo)} issued</small><h2 id="pot-title">{title}</h2></div>
      <button aria-label="Close terms" disabled={busy} onClick={cancel}><X /></button></header>
    <div className="pot-body" key={review ? "review" : "body"}>
      {editing && <p>Only this order’s clauses will change. A different authorized approver must approve them before they appear in the PDF.</p>}
      {mode === "history" && <select aria-label="Revision history" value={entry} onChange={e => setEntry(Number(e.target.value))}>
        {data.history.map((h, i) => <option key={h.requestId} value={i}>{h.termsRevisionNo ? "T" + h.termsRevisionNo + " · " : ""}{h.status} · {fmtDateTime(h.decidedAt)}</option>).reverse()}
      </select>}
      {record && <div className="pot-note">
        <strong>{record.requestedByName || "Requester"} · {fmtDateTime(record.requestedAt)}</strong><p>{record.reason}</p>
        {record.decidedAt && <><strong>{record.decidedByName} · {fmtDateTime(record.decidedAt)}</strong><p>{record.decisionReason}</p></>}
        {pending && <p>{own ? "Another authorized approver must approve your revision. " : ""}The issued PDF still uses the last approved terms.</p>}
      </div>}
      {(original.paymentTerms || original.paymentTermDays != null || original.deliveryTerms) && <div className="pot-fixed">
        <strong>Printed separately · unchanged</strong>
        {(original.paymentTerms || original.paymentTermDays != null) && <span>Payment · {[original.paymentTerms, original.paymentTermDays != null && original.paymentTermDays + " days"].filter(Boolean).join(" · ")}</span>}
        {original.deliveryTerms && <span>Delivery · {original.deliveryTerms}</span>}
      </div>}
      {editing && !review ? <Editor {...{ po, rows, setRows, index, select }} /> :
        <ClauseComparison key={entry} original={original.clauses} candidate={candidate}
          history={mode === "history"} approved={record?.status === "APPROVED"} />}
    </div>
    <footer>
      {error && <p role="alert" className="pot-danger">{error}</p>}
      {((editing && review) || decide) && <label>{editing ? "Revision reason" : "Decision reason"} · minimum 10 characters
        <textarea maxLength={1000} rows={2} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} /></label>}
      <div className="pot-controls">
        {editing && !review && !changed && <small>Edit a clause to continue</small>}
        <button disabled={busy} onClick={editing && review ? () => { setError(""); setReview(false); } : cancel}>
          {editing ? review ? "Back to edit" : "Cancel" : "Close"}
        </button>
        {editing && !review && <button className="pot-primary" disabled={!changed} onClick={compare}>Review changes <ChevronRight /></button>}
        {editing && review && <button className="pot-primary" disabled={disabled} onClick={() => submit("PROPOSE")}>Submit for approval</button>}
        {decide && <button className="pot-danger" disabled={disabled} onClick={() => submit("REJECT")}>Reject</button>}
        {decide && !own && <button className="pot-primary" disabled={disabled} onClick={() => submit("APPROVE")}><Check /> Approve revision</button>}
      </div>
    </footer>
  </dialog>;
}

export default function PoTermsRevision({ po, onChanged }) {
  const endpoint = "/purchase/orders/" + po._id + "/terms-revision";
  const { data, error, reload, refreshing } = useResource(endpoint, undefined, { quiet: true });
  const [mode, setMode] = useState(null);
  function saved() {
    setMode(null);
    reload({ fresh: true });
    onChanged({ fresh: true });
  }
  if (error) return <section className="pot-bar"><SavedPoTerms po={po} />
    <span role="alert">Could not check revisions.</span><button onClick={() => reload()}>Retry</button></section>;
  if (!data) return <div className="pot-bar" role="status">Checking order terms…</div>;
  const { pending, current, base, history } = data;
  const executed = po.status !== "APPROVED" || po.receiptStatus !== "NOT_RECEIVED" || po.billingStatus !== "NOT_BILLED";
  return <section className="pot-bar" aria-label="Terms and conditions">
    <span className="pot-icon"><FileText /></span>
    <div className="pot-summary"><strong>{po.poType === "SERVICE" ? "Service terms" : "Terms & conditions"}</strong>
      <small>{revisionLabel(base.termsRevisionNo)} · {current.clauses.length} clauses
        {current.version ? " · " + current.title + " v" + current.version : ""}
        {base.termsRevisionNo > 0 && " · On issued PDF"}</small>
      {!pending && !data.canPropose && <small>{executed ? "Revisions require an approved PO before receipt or billing." : "View only"}</small>}
    </div>
    {pending && <span className="pot-status">Pending approval</span>}
    <div className="pot-controls">
      <button disabled={refreshing} onClick={() => setMode("issued")}>View terms</button>
      {history.length > 0 && <button disabled={refreshing} onClick={() => setMode("history")}><History /> History</button>}
      {pending ? <button className="pot-primary" disabled={refreshing} onClick={() => setMode("pending")}>Review revision</button> :
        data.canPropose && <button className="pot-primary" disabled={refreshing} onClick={() => setMode("edit")}><FilePenLine /> Revise T&amp;C</button>}
    </div>
    {mode && <RevisionDialog {...{ po, data, endpoint, mode, saved }} close={() => setMode(null)} />}
  </section>;
}
