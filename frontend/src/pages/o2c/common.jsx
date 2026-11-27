import { useState } from "react";
import { Modal, Field, TextInput, TextArea, StatusPill } from "../../components/primitives.jsx";
import "../../styles/o2c.css";

/**
 * Shared pieces of the order-to-cash screens (stage codes O2C-101 … 707, see
 * backend services/o2c/stages.js): the stage status pill, the seven-phase bar,
 * the checklist dialog used by the commercial and technical reviews and by
 * dispatch clearance, and a one-field dialog for notes and reasons.
 */

export const STAGE_TONE = {
  DONE: "ok", IN_PROGRESS: "info", ATTENTION: "alert", WAITING: "neutral",
  NOT_TAKEN: "neutral", NOT_APPLICABLE: "neutral", SKIPPED: "neutral",
};
export const STAGE_LABEL = {
  DONE: "Done", IN_PROGRESS: "In progress", ATTENTION: "Needs attention", WAITING: "Waiting",
  NOT_TAKEN: "Not needed", NOT_APPLICABLE: "Not applicable", SKIPPED: "Not recorded",
};
export const DEPARTMENTS = ["Sales", "Design", "Management", "Production", "Store", "Purchase", "Quality", "Dispatch", "Accounts"];
export const words = (s) => String(s || "").toLowerCase().replace(/_/g, " ");

export function StageStatus({ status }) {
  return <StatusPill value={STAGE_LABEL[status] || words(status)} tone={STAGE_TONE[status] || "neutral"} />;
}

export function Answer({ answer }) {
  if (!answer) return null;
  return <span className={`o2c-answer ${answer === "YES" ? "yes" : "no"}`}>{answer === "YES" ? "Yes" : "No"}</span>;
}

/** One segment per phase: done, in progress, needs attention, not started. */
export function PhaseBar({ phases = [] }) {
  return (
    <div className="o2c-phasebar" role="img" aria-label={phases.map((p) => `${p.name}: ${p.done} of ${p.total}`).join("; ")}>
      {phases.map((p) => (
        <span key={p.key} title={`${p.name} — ${p.done} of ${p.total} done`}
          className={p.attention ? "is-alert" : p.status === "DONE" ? "is-done" : p.status === "IN_PROGRESS" ? "is-active" : ""} />
      ))}
    </div>
  );
}

/**
 * A checklist answered point by point: OK, not OK (with a remark) or not applicable.
 * `items` = [{ key, label, auto?, result?, remark? }] — auto rows are the system's own
 * answers, shown and not editable. `allowNa` adds "not applicable"; `naNeedsRemark` asks why.
 */
export function ChecklistDialog({ title, intro, items = [], initial = [], allowNa = true, naNeedsRemark = false, remarksLabel = "Remarks", busy, onClose, onSubmit, confirmLabel = "Save" }) {
  const start = Object.fromEntries((initial || []).map((c) => [c.key, { result: c.result, remark: c.remark || "" }]));
  const [ans, setAns] = useState(start);
  const [remarks, setRemarks] = useState("");
  const editable = items.filter((i) => !i.auto);
  const set = (key, patch) => setAns((a) => ({ ...a, [key]: { ...(a[key] || {}), ...patch } }));
  const missing = editable.filter((i) => !ans[i.key]?.result);
  const needRemark = editable.filter((i) => (ans[i.key]?.result === "NOT_OK" || (naNeedsRemark && ans[i.key]?.result === "NA")) && !String(ans[i.key]?.remark || "").trim());
  const autoBad = items.filter((i) => i.auto && i.result !== "OK");
  const opts = [["OK", "OK"], ["NOT_OK", "Not OK"], ...(allowNa ? [["NA", "N/A"]] : [])];
  return (
    <Modal open onClose={onClose} width={760} title={title}
      footer={<>
        <button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || missing.length > 0 || needRemark.length > 0 || autoBad.length > 0}
          onClick={() => onSubmit({ checklist: editable.map((i) => ({ key: i.key, result: ans[i.key].result, remark: String(ans[i.key].remark || "").trim() || undefined })), remarks: remarks.trim() || undefined })}>
          {busy ? "Saving…" : confirmLabel}
        </button>
      </>}>
      {intro && <p className="o2c-muted" style={{ marginTop: 0 }}>{intro}</p>}
      {/* Less clicking (round 109): the checks not yet answered marked OK in one go — each is still
          recorded one by one, and any can be changed to Not OK before saving. */}
      {editable.length > 1 && missing.length > 0 && (
        <div className="o2c-allok">
          <button type="button" className="btn btn--sm" onClick={() => setAns((a) => ({ ...a, ...Object.fromEntries(missing.map((i) => [i.key, { ...(a[i.key] || {}), result: "OK" }])) }))}>
            Mark the {missing.length === editable.length ? `${missing.length} desk checks` : `${missing.length} remaining check${missing.length === 1 ? "" : "s"}`} OK
          </button>
          <span className="o2c-muted cr-small"> — only after checking them; change any to Not OK before saving.</span>
        </div>
      )}
      {items.map((i) => (
        <div key={i.key} className="o2c-check">
          <div><b>{i.label}</b></div>
          {i.auto ? (
            <div className="o2c-check__auto">
              <StatusPill value={i.result === "OK" ? "OK" : "Not OK"} tone={i.result === "OK" ? "ok" : "alert"} />
              <span className="o2c-muted"> checked by the system{i.remark ? ` — ${i.remark}` : ""}</span>
            </div>
          ) : (
            <>
              <div className="o2c-check__opts" role="radiogroup" aria-label={i.label}>
                {opts.map(([v, l]) => (
                  <label key={v} className={ans[i.key]?.result === v ? "is-on" : ""}>
                    <input type="radio" name={`chk-${i.key}`} value={v} checked={ans[i.key]?.result === v} onChange={() => set(i.key, { result: v })} /> {l}
                  </label>
                ))}
              </div>
              {(ans[i.key]?.result === "NOT_OK" || (ans[i.key]?.result === "NA" && naNeedsRemark)) && (
                <TextInput aria-label={`Remark: ${i.label}`} placeholder={ans[i.key]?.result === "NA" ? "Why it does not apply" : "What is wrong"} value={ans[i.key]?.remark || ""} onChange={(e) => set(i.key, { remark: e.target.value })} />
              )}
            </>
          )}
        </div>
      ))}
      {remarksLabel && <Field label={remarksLabel}><TextArea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} /></Field>}
      {autoBad.length > 0 && <p className="o2c-note" role="status">The system checks above must pass first.</p>}
      {(missing.length > 0 || needRemark.length > 0) && <p className="o2c-muted o2c-small" role="status">{missing.length ? `${missing.length} point(s) still to answer. ` : ""}{needRemark.length ? "A remark is needed on each point marked not OK." : ""}</p>}
    </Modal>
  );
}

/** One text field (a note, a reason) with a minimum length the server also enforces. */
export function TextDialog({ title, intro, label, hint, min = 0, multiline = true, confirmLabel = "Save", danger, busy, onClose, onSubmit, initial = "" }) {
  const [v, setV] = useState(initial);
  const ok = v.trim().length >= min;
  return (
    <Modal open onClose={onClose} title={title}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className={`btn ${danger ? "btn--danger" : "btn--primary"}`} disabled={busy || !ok} onClick={() => onSubmit(v.trim())}>{busy ? "Saving…" : confirmLabel}</button></>}>
      {intro && <p className="o2c-muted" style={{ marginTop: 0 }}>{intro}</p>}
      <Field label={`${label}${min ? " *" : ""}`} hint={hint || (min ? `At least ${min} characters` : undefined)}>
        {multiline ? <TextArea rows={3} value={v} onChange={(e) => setV(e.target.value)} aria-required={min > 0} /> : <TextInput value={v} onChange={(e) => setV(e.target.value)} aria-required={min > 0} />}
      </Field>
    </Modal>
  );
}

/** Runs an action with a busy flag; the API client shows the error toast itself. */
export function useRunner(after) {
  const [busy, setBusy] = useState(false);
  const run = async (fn, { close } = {}) => {
    setBusy(true);
    try { const out = await fn(); close?.(); return out; } catch { return undefined; } finally { setBusy(false); after?.(); }
  };
  return { busy, run };
}
