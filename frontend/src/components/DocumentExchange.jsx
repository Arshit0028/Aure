import { useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, CircleSlash, PauseCircle, Send, History, FileText } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { post } from "../api/client.js";
import { Modal, Field, TextArea, StatusPill, fmtDateTime } from "./primitives.jsx";
import "../styles/o2c.css";
import "../styles/exchange.css";

/**
 * Document exchange between Sales and Design on an order inquiry or a sales order
 * (/api/document-exchange). Each transmittal is a set of documents one department sent the other;
 * the receiver answers each one Accepted, Not accepted (with what is wrong) or On hold (with why),
 * and every answer is kept. A customer-approval round shows here too, answered with the customer's
 * decision. `side` is the screen's department (SALES on Sales screens, DESIGN on Design's): it picks
 * which way "Send" goes; the server decides who may send or answer.
 */

export const EXCHANGE_LABEL = { PENDING: "Awaiting answer", ACCEPTED: "Accepted", NOT_ACCEPTED: "Not accepted", ON_HOLD: "On hold" };
export const EXCHANGE_TONE = { PENDING: "signal", ACCEPTED: "ok", NOT_ACCEPTED: "alert", ON_HOLD: "warn" };
const SIDE = { SALES: "Sales", DESIGN: "Design" };
const DOC_WORD = { CUSTOMER_PO: "Customer PO", PO_AMENDMENT: "PO amendment", LOI: "LOI", GTP: "GTP", DRAWING: "Drawing", SPECIFICATION: "Specification", DATASHEET: "Datasheet", ENQUIRY: "Enquiry", TENDER: "Tender", CORRESPONDENCE: "Correspondence", OTHER: "Other" };

function SendDialog({ entityType, entityId, side, latest, busy, onClose, onSubmit }) {
  const { data, loading } = useResource(`/business-documents/${entityType}/${entityId}`);
  const docs = (data?.documents || []).filter((d) => d.status === "ACTIVE");
  const [pick, setPick] = useState(() => new Set());
  const [note, setNote] = useState("");
  const toggle = (id) => setPick((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const to = side === "SALES" ? "Design" : "Sales";
  return (
    <Modal open onClose={onClose} title={`Send documents to ${to}`}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || !pick.size} onClick={() => onSubmit({ from: side, documentIds: [...pick], note: note.trim() || undefined })}><Send size={14} aria-hidden="true" /> {busy ? "Sending…" : `Send ${pick.size || ""} document(s)`}</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>{to} answers each document Accepted, Not accepted or On hold. A document not accepted is corrected as a new version (Documents › Upload a corrected version) and sent again.</p>
      {loading && !data ? <p className="o2c-muted">Loading documents…</p> : !docs.length ? <div className="o2c-note">Attach the documents under Documents first.</div> : (
        <ul className="dx-pick">
          {docs.map((d) => {
            const l = latest?.[d._id];
            return (
              <li key={d._id}>
                <label>
                  <input type="checkbox" checked={pick.has(d._id)} onChange={() => toggle(d._id)} />
                  <span className="dx-pick__name">{d.title}</span>
                  <span className="o2c-muted"> · {DOC_WORD[d.docType] || d.docTypeLabel || d.docType} v{d.version}</span>
                  {l && <StatusPill value={`${l.purpose === "CUSTOMER_APPROVAL" ? "Customer" : SIDE[l.to]}: ${EXCHANGE_LABEL[l.status].toLowerCase()}`} tone={EXCHANGE_TONE[l.status]} />}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <Field label="Note (optional)"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={side === "SALES" ? "What Design should look at first…" : "What changed in this revision…"} /></Field>
    </Modal>
  );
}

function ReviewDialog({ t, busy, onClose, onSubmit }) {
  const [rows, setRows] = useState(() => Object.fromEntries(t.items.filter((i) => !i.replaced).map((i) => [i.doc, { status: i.status === "PENDING" ? "ACCEPTED" : i.status, remark: i.remark || "" }])));
  const set = (doc, patch) => setRows((r) => ({ ...r, [doc]: { ...r[doc], ...patch } }));
  const problems = Object.entries(rows).filter(([, r]) => r.status !== "ACCEPTED" && r.remark.trim().length < 3);
  return (
    <Modal open onClose={onClose} title={`Answer ${t.number} — from ${SIDE[t.from]}`} width={760}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || problems.length > 0} onClick={() => onSubmit({ reviews: Object.entries(rows).map(([doc, r]) => ({ doc, status: r.status, remark: r.remark.trim() || undefined })) })}>{busy ? "Saving…" : "Save the answers"}</button></>}>
      {t.note && <p className="o2c-muted" style={{ marginTop: 0 }}>“{t.note}” — {t.sentByName}</p>}
      <div className="dx-review">
        {t.items.map((i) => {
          const r = rows[i.doc];
          return (
            <div key={i.doc} className="dx-review__row">
              <div className="dx-review__doc"><FileText size={14} aria-hidden="true" /> <b>{i.title}</b> <span className="o2c-muted">{DOC_WORD[i.docType] || i.docType} v{i.version}</span>{i.replaced && <span className="o2c-muted"> · replaced since</span>}</div>
              {r ? (
                <>
                  <div className="dx-choice" role="radiogroup" aria-label={`Answer for ${i.title}`}>
                    {[["ACCEPTED", CheckCircle2, "Accepted"], ["NOT_ACCEPTED", CircleSlash, "Not accepted"], ["ON_HOLD", PauseCircle, "On hold"]].map(([k, Icon, label]) => (
                      <label key={k} className={`dx-choice__opt dx-choice__opt--${k.toLowerCase()}${r.status === k ? " is-on" : ""}`}>
                        <input type="radio" name={`ans-${i.doc}`} checked={r.status === k} onChange={() => set(i.doc, { status: k })} /> <Icon size={14} aria-hidden="true" /> {label}
                      </label>
                    ))}
                  </div>
                  {r.status !== "ACCEPTED" && (
                    <TextArea rows={2} value={r.remark} onChange={(e) => set(i.doc, { remark: e.target.value })} aria-label={`Remark for ${i.title}`}
                      placeholder={r.status === "NOT_ACCEPTED" ? "What is wrong — it goes back to the sender" : "Why it is on hold"} />
                  )}
                </>
              ) : <span className="o2c-muted twr-small">Replaced or voided since it was sent — {EXCHANGE_LABEL[i.status].toLowerCase()}{i.remark ? `: ${i.remark}` : ""}. The new version comes in a new transmittal.</span>}
            </div>
          );
        })}
      </div>
      {problems.length > 0 && <p className="dw-why">Say what is wrong, or why it is on hold, for each document not accepted.</p>}
    </Modal>
  );
}

export default function DocumentExchange({ entityType, entityId, side, title = "Document exchange — Sales ⇄ Design" }) {
  const { data, loading, error, reload } = useResource(entityId ? `/document-exchange/${entityType}/${entityId}` : null, null, { skip: !entityId, live: ["DocumentTransmittal", "BusinessDocument"] });
  const [dlg, setDlg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("ALL");
  const act = async (fn, notify) => { setBusy(true); try { await fn(notify); setDlg(null); await reload(); } catch { /* the toast says why */ } finally { setBusy(false); } };
  const rows = useMemo(() => (data?.transmittals || []).filter((t) => filter === "ALL" || (filter === "TO_ME" ? t.to === side && t.status === "OPEN" && t.purpose !== "CUSTOMER_APPROVAL" : t.from === side)), [data, filter, side]);
  const mayAnswer = (t) => t.to === side && t.can?.review && (side === "SALES" ? data?.can?.answerAsSales : data?.can?.answerAsDesign);
  const maySend = side === "SALES" ? data?.can?.sendAsSales : data?.can?.sendAsDesign;
  const pendingMine = data?.pending?.[side] || 0;

  return (
    <section className="panel dx" aria-labelledby={`dx-${entityId}`}>
      <header className="panel-head">
        <h2 id={`dx-${entityId}`}>{title}</h2>
        <div className="row" style={{ marginLeft: "auto", gap: 8 }}>
          {pendingMine > 0 && <StatusPill value={`${pendingMine} to answer`} tone="signal" />}
          {maySend && <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => setDlg({ k: "send" })}><Send size={13} aria-hidden="true" /> Send to {side === "SALES" ? "Design" : "Sales"}</button>}
        </div>
      </header>
      <div className="panel-body">
        <div className="dx-filter" role="tablist" aria-label="Which transmittals">
          {[["ALL", "All"], ["TO_ME", `Waiting on ${SIDE[side]}`], ["FROM_ME", `Sent by ${SIDE[side]}`]].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={`dx-filter__tab${filter === k ? " is-on" : ""}`} onClick={() => setFilter(k)}>{label}</button>
          ))}
        </div>
        {data?.sendBlocked && <p className="o2c-muted twr-small" style={{ marginTop: 0 }}>{data.sendBlocked}</p>}
        {error && !data ? <div className="o2c-note" role="alert">{error.message || "The exchange could not be loaded."}</div>
          : loading && !data ? <p className="o2c-muted">Loading…</p>
            : !rows.length ? <p className="twr-empty">{filter === "ALL" ? "Nothing exchanged yet. Documents go to the other department when the record is sent to Design, and with Send." : "Nothing here."}</p>
              : (
                <ol className="dx-list">
                  {rows.map((t) => (
                    <li key={t._id} className={`dx-t dx-t--${t.from.toLowerCase()}`}>
                      <div className="dx-t__head">
                        <span className="dx-dir"><b>{SIDE[t.from]}</b> <ArrowRight size={13} aria-hidden="true" /> <b>{t.purpose === "CUSTOMER_APPROVAL" ? "Sales → customer" : SIDE[t.to]}</b></span>
                        <span className="dx-t__num">{t.number}</span>
                        <span className="o2c-muted twr-small">{t.purposeLabel}{t.round ? ` · round ${t.round}` : ""} · {t.sentByName} · {fmtDateTime(t.sentAt)}</span>
                        <StatusPill value={t.status === "OPEN" ? "Open" : "Answered"} tone={t.status === "OPEN" ? "signal" : "neutral"} />
                        {mayAnswer(t) && t.status === "OPEN" && <button className="btn btn--sm btn--primary dx-t__act" disabled={busy} onClick={() => setDlg({ k: "review", t })}>Answer</button>}
                        {mayAnswer(t) && t.status === "CLOSED" && <button className="btn btn--sm btn--ghost dx-t__act" disabled={busy} onClick={() => setDlg({ k: "review", t })}>Change answers</button>}
                      </div>
                      {t.note && <p className="dx-t__note">“{t.note}”</p>}
                      <ul className="dx-items">
                        {t.items.map((i) => (
                          <li key={i._id}>
                            <span className="dx-items__doc"><FileText size={13} aria-hidden="true" /> {i.title} <span className="o2c-muted">{DOC_WORD[i.docType] || i.docType} v{i.version}</span>{i.replaced && <span className="o2c-muted"> · replaced</span>}</span>
                            <StatusPill value={EXCHANGE_LABEL[i.status]} tone={EXCHANGE_TONE[i.status]} />
                            {i.remark && <span className="dx-items__remark">{i.remark}</span>}
                            {i.reviewedByName && <span className="o2c-muted twr-small">{i.reviewedByName} · {fmtDateTime(i.reviewedAt)}</span>}
                            {i.history.length > 1 && (
                              <details className="dx-hist"><summary><History size={12} aria-hidden="true" /> {i.history.length} answers</summary>
                                <ul>{i.history.map((h, k) => <li key={k}>{EXCHANGE_LABEL[h.status]}{h.remark ? ` — ${h.remark}` : ""} · {h.byName} · {fmtDateTime(h.at)}</li>)}</ul>
                              </details>
                            )}
                          </li>
                        ))}
                      </ul>
                      {t.purpose === "CUSTOMER_APPROVAL" && t.status === "OPEN" && <p className="o2c-muted twr-small">Answered with the customer's decision (Design work › Record the customer's decision).</p>}
                    </li>
                  ))}
                </ol>
              )}
      </div>
      {dlg?.k === "send" && <SendDialog entityType={entityType} entityId={entityId} side={side} latest={data?.latest} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(() => post(`/document-exchange/${entityType}/${entityId}/send`, b, { notify: `Sent to ${side === "SALES" ? "Design" : "Sales"}` }))} />}
      {dlg?.k === "review" && <ReviewDialog t={dlg.t} busy={busy} onClose={() => setDlg(null)}
        onSubmit={(b) => act(() => post(`/document-exchange/transmittals/${dlg.t._id}/review`, b, { notify: "Answers saved — the sender is told" }))} />}
    </section>
  );
}
