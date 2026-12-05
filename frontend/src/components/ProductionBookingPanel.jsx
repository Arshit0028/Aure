import { useEffect, useMemo, useRef, useState } from "react";
import { Factory, RefreshCw, Send, Trash2, Scissors, CheckCircle2, Play } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { api, post } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import "../styles/document-centre.css";

/**
 * Record production — on the work order, where the floor already is.
 *
 * Each booking creates a validated draft (/api/shopfloor) and posts it through
 * the existing /production/entries/:id/post, which moves the output into
 * quarantine and rolls up producedQty. If the post fails, the draft stays in
 * the list with Post and Withdraw, so nothing is half-booked silently.
 *
 * "Mark complete" in the ladder now needs the full quantity. Short of it, a
 * production manager can short-close here with a reason.
 *
 * Output can only be booked once production is STARTED. The start button here
 * calls the same action as the ladder (POST /production/work-orders/:id/start),
 * so the plant-flow board, the notification and the actual start date all
 * move together.
 */

const today = () => new Date().toISOString().slice(0, 10);
/*
 * The server's validation handler answers "Some fields need attention" and puts
 * the field-level reasons in error.details. Showing only the headline is what
 * made this failure unreadable, so the details are listed after it.
 */
const errorText = (err) => {
  const body = err?.response?.data || err?.data || {};
  const e = body.error || {};
  const headline = e.message || body.message || err?.message || "That did not work.";
  const d = e.details || body.details || e.fields || err?.details;
  let parts = [];
  if (Array.isArray(d)) parts = d.map((x) => (typeof x === "string" ? x : [x.path || x.field, x.message].filter(Boolean).join(": ")));
  else if (d && typeof d === "object") parts = Object.entries(d).map(([k, v]) => `${k}: ${typeof v === "string" ? v : v?.message || JSON.stringify(v)}`);
  return parts.length ? `${headline} — ${parts.join("; ")}` : headline;
};

const FALLBACK_SHIFTS = [
  { _id: "GENERAL", label: "General" },
  { _id: "A", label: "Shift A" },
  { _id: "B", label: "Shift B" },
  { _id: "C", label: "Shift C" },
];
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "—");

function Field({ label, hint, children }) {
  return (
    <label className="dc-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

const blankForm = (b) => ({
  okQty: "",
  scrapQty: "",
  reworkQty: "",
  shift: "",
  date: today(),
  operationSeq: b?.finalOperationSeq ?? "",
  batchNo: "",
  remarks: "",
});

export default function ProductionBookingPanel({ workOrderId, onChange, stage, hideStartAction = false }) {
  const { can } = useAuth();
  const { data: b, loading, reload } = useResource(`/shopfloor/work-orders/${workOrderId}/booking`);
  const previousStage = useRef(stage);
  useEffect(() => { if (previousStage.current !== stage) { previousStage.current = stage; reload(); } }, [stage, reload]);

  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [shortReason, setShortReason] = useState("");

  const mayBook = can("production.create", "production.update");
  const mayPost = can("production.post");
  const mayShortClose = can("production.approve");
  const mayStart = can("production.update");

  const f = form || blankForm(b);
  const set = (patch) => setForm({ ...f, ...patch });
  const step = b?.workOrder?.wholeUnits ? 1 : "any";

  const refresh = () => { reload(); onChange?.(); };

  const run = async (key, fn) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const postEntry = async (id) => {
    await post(`/production/entries/${id}/post`, {});
  };

  const book = () =>
    run("book", async () => {
      const { data: created } = await post(`/shopfloor/work-orders/${workOrderId}/entries`, {
        okQty: Number(f.okQty) || 0,
        scrapQty: Number(f.scrapQty) || 0,
        reworkQty: Number(f.reworkQty) || 0,
        shift: f.shift || undefined,
        date: f.date,
        operationSeq: f.operationSeq === "" ? undefined : Number(f.operationSeq),
        batchNo: f.batchNo || undefined,
        remarks: f.remarks || undefined,
      });
      const entry = created?.data || created;
      if (!mayPost) {
        setNotice(`${entry.number} saved as a draft. Posting needs production.post — ask your supervisor to post it.`);
      } else {
        await postEntry(entry._id);
        setNotice(`${entry.number} posted — good ${Number(f.okQty) || 0}${Number(f.scrapQty) ? `, scrap ${f.scrapQty}` : ""}.`);
      }
      setForm(blankForm(b));
    });

  const start = () =>
    run("start", async () => {
      await post(`/production/work-orders/${workOrderId}/start`, {});
      setNotice("Production started — you can book output now.");
    });

  const shortClose = () =>
    run("short", async () => {
      await post(`/production/work-orders/${workOrderId}/complete`, { shortClose: true, reason: shortReason.trim() });
      setShortReason("");
      setNotice("Short-closed and marked complete.");
    });

  const drafts = useMemo(() => (b?.entries || []).filter((e) => e.status !== "POSTED" && e.status !== "CANCELLED"), [b]);

  if (loading && !b) return <div className="card"><div className="card__body">Loading production…</div></div>;
  if (!b) return null;

  const uom = b.workOrder.uom;
  const left = Math.max(0, b.remaining - b.pendingInDrafts);
  const complete = b.produced >= b.ordered && b.ordered > 0;
  const short = b.produced > 0 && !complete;

  return (
    <div className="card">
      <div className="card__head" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong><Factory size={15} style={{ verticalAlign: "-2px", marginRight: 6 }} />Record production</strong>
        <button className="btn btn--ghost btn--sm" onClick={refresh} disabled={loading}><RefreshCw size={13} /> Refresh</button>
      </div>

      <div className="card__body dc-panel">
        {/* ---------------------------------------------------------- progress */}
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
            <span><strong>{b.produced}</strong> of {b.ordered} {uom} built · scrap {b.scrap} · rework {b.rework}</span>
            <span className="num">{b.percent}%</span>
          </div>
          <div style={{ height: 6, borderRadius: 4, background: "var(--line, #e2e8f0)", marginTop: 6, overflow: "hidden" }}>
            <div style={{ width: `${b.percent}%`, height: "100%", background: complete ? "#059669" : "var(--iris-600, #4f46e5)" }} />
          </div>
          <div className="dc-step__meta">
            {complete
              ? "Full quantity booked — use Mark complete in the ladder."
              : `${b.remaining} ${uom} still to build${b.pendingInDrafts ? ` (${b.pendingInDrafts} in unposted drafts)` : ""}.`}
          </div>
        </div>

        {/* ----------------------------------------------------------- booking */}
        {b.canBook && mayBook && left > 0 && (
          <section className="dc-step dc-step--live">
            <div className="dc-step__title">Book output</div>
            <div className="dc-grid">
              <Field label={`Good (${uom})`} hint={`Up to ${left}`}>
                <input type="number" min="0" max={left} step={step} value={f.okQty}
                  onChange={(e) => set({ okQty: e.target.value })} />
              </Field>
              <Field label="Scrap">
                <input type="number" min="0" step={step} value={f.scrapQty} onChange={(e) => set({ scrapQty: e.target.value })} />
              </Field>
              <Field label="Rework">
                <input type="number" min="0" step={step} value={f.reworkQty} onChange={(e) => set({ reworkQty: e.target.value })} />
              </Field>
              <Field label="Shift">
                <select value={f.shift} onChange={(e) => set({ shift: e.target.value })}>
                  <option value="">—</option>
                  {(b.shifts?.length ? b.shifts : FALLBACK_SHIFTS).map((s) => (
                    <option key={s._id} value={s._id}>{s.label}</option>
                  ))}
                </select>
              </Field>
              <Field label="Date">
                <input type="date" max={today()} value={f.date} onChange={(e) => set({ date: e.target.value })} />
              </Field>
              {b.operations.length > 0 && (
                <Field label="Operation" hint="Only the final operation adds to built quantity.">
                  <select value={f.operationSeq} onChange={(e) => set({ operationSeq: e.target.value })}>
                    {b.operations.map((o) => (
                      <option key={o.seq} value={o.seq}>{o.seq} — {o.name}{o.seq === b.finalOperationSeq ? " (final)" : ""}</option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Batch / serial no.">
                <input value={f.batchNo} onChange={(e) => set({ batchNo: e.target.value })} />
              </Field>
            </div>
            <div className="dc-grid dc-grid--wide">
              <Field label="Remarks">
                <input value={f.remarks} onChange={(e) => set({ remarks: e.target.value })} />
              </Field>
            </div>
            <div className="dc-actions">
              <button className="btn btn--ghost btn--sm" onClick={() => set({ okQty: String(left) })}>All remaining ({left})</button>
              <button className="btn btn--primary" disabled={busy === "book"} onClick={book}>
                <Send size={14} /> {busy === "book" ? "Booking…" : mayPost ? "Book and post" : "Save draft"}
              </button>
            </div>
          </section>
        )}

        {/* ---------------------------------------------------- start gate */}
        {b.canStart && !hideStartAction && (
          <section className="dc-step dc-step--live">
            <div className="dc-step__head">
              <div className="dc-step__title"><Play size={14} /> Production not started</div>
            </div>
            <div className="dc-step__meta">
              Start the job before booking output — the start puts it on the plant-flow board and records the actual start time.
            </div>
            {mayStart ? (
              <div className="dc-actions">
                <button className="btn btn--primary" disabled={busy === "start"} onClick={start}>
                  <Play size={14} /> {busy === "start" ? "Starting…" : "Start production"}
                </button>
              </div>
            ) : (
              <div className="dc-note">Starting needs <code>production.update</code> — ask the production planner.</div>
            )}
          </section>
        )}

        {b.actualStart && b.workOrder.stage === "IN_PRODUCTION" && (
          <div className="dc-step__meta">Started {new Date(b.actualStart).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
        )}

        {!b.canBook && !b.canStart && !complete && (
          <div className="dc-note">
            Output is booked while the work order is in production — it is {String(b.workOrder.stage || "").toLowerCase().replace(/_/g, " ")}.
          </div>
        )}

        {/* ------------------------------------------------------ short-close */}
        {short && mayShortClose && ["IN_PRODUCTION", "MATERIAL_READY"].includes(b.workOrder.stage) && (
          <section className="dc-step">
            <div className="dc-step__title"><Scissors size={14} /> Short-close at {b.produced} of {b.ordered}</div>
            <div className="dc-step__meta">
              Only when the remaining {b.shortfall} will not be built on this work order. Sales and accounts will see the reason.
            </div>
            <div className="dc-grid dc-grid--wide">
              <Field label="Reason">
                <textarea rows={2} value={shortReason} onChange={(e) => setShortReason(e.target.value)}
                  placeholder="e.g. Customer amended PO to 6 units — revised PO 4411/R1" />
              </Field>
            </div>
            <div className="dc-actions">
              <button className="btn btn--ghost" disabled={busy === "short" || shortReason.trim().length < 10} onClick={shortClose}>
                Short-close and complete
              </button>
            </div>
          </section>
        )}

        {b.workOrder.shortClosedAt && (
          <div className="dc-note">Short-closed on {day(b.workOrder.shortClosedAt)}: {b.workOrder.shortCloseReason}</div>
        )}

        {notice && <div className="dc-ok"><CheckCircle2 size={13} style={{ verticalAlign: "-2px" }} /> {notice}</div>}
        {error && <div className="dc-error" role="alert">{error}</div>}

        {/* ---------------------------------------------------------- entries */}
        {b.entries.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table className="grid-table" style={{ width: "100%" }}>
              <thead>
                <tr>
                  <th>Entry</th><th>Date</th><th>Shift</th><th className="num">Good</th>
                  <th className="num">Scrap</th><th className="num">Rework</th><th>Status</th><th />
                </tr>
              </thead>
              <tbody>
                {b.entries.map((e) => (
                  <tr key={e._id}>
                    <td><strong>{e.number}</strong>{e.remarks && <div className="dc-step__meta">{e.remarks}</div>}</td>
                    <td>{day(e.date || e.createdAt)}</td>
                    <td>{e.shift || "—"}</td>
                    <td className="num">{e.okQty || 0}</td>
                    <td className="num">{e.scrapQty || 0}</td>
                    <td className="num">{e.reworkQty || 0}</td>
                    <td><span className={`dc-badge ${e.status === "POSTED" ? "dc-badge--ok" : "dc-badge--warn"}`}>{e.status}</span></td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {e.status !== "POSTED" && mayPost && (
                        <button className="btn btn--primary btn--sm" disabled={busy === e._id}
                          onClick={() => run(e._id, () => postEntry(e._id))}>Post</button>
                      )}
                      {e.status !== "POSTED" && mayBook && (
                        <button className="btn btn--ghost btn--sm" disabled={busy === e._id} aria-label={`Withdraw ${e.number}`}
                          onClick={() => run(e._id, () => api.delete(`/shopfloor/entries/${e._id}`))}><Trash2 size={13} /></button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {drafts.length > 0 && (
          <div className="dc-note">{drafts.length} unposted {drafts.length === 1 ? "entry does" : "entries do"} not count toward built quantity until posted.</div>
        )}
      </div>
    </div>
  );
}
