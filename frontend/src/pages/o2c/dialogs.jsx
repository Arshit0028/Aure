import { useEffect, useRef, useState } from "react";
import { eligibleForSharedPlan, commonPlanDates, validDateRange } from "../../lib/sharedProductionPlan.js";
import { get } from "../../api/client.js";
import { Modal, Field, TextInput, TextArea, StatusPill, Skeleton, fmtMoney, fmtNum, fmtDate } from "../../components/primitives.jsx";
import { words } from "./common.jsx";

/* Dialogs for the order tracker's actions. Each returns the request body; the tracker posts it. */

const pct = (n) => `${fmtNum(n, 2)}%`;
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

/* ----------------------------- Clarifications ----------------------------- */

export function RaiseClarificationDialog({ type, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ subject: "", question: "" });
  const ok = f.subject.trim().length >= 3 && f.question.trim().length >= 10;
  return (
    <Modal open onClose={onClose} title={type === "TECHNICAL" ? "Technical clarification — through Sales to the customer" : "Commercial clarification — to the customer"}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !ok} onClick={() => onSubmit({ type, subject: f.subject.trim(), question: f.question.trim() })}>Raise</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>{type === "TECHNICAL" ? "Design raises it; Sales sends it to the customer and records the answer; Design closes it." : "Sales raises, sends and closes it. The order cannot be confirmed while it is open."}</p>
      <Field label="Subject *"><TextInput value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} aria-required="true" /></Field>
      <Field label="What is unclear *" hint="At least 10 characters — this is what the customer reads"><TextArea rows={4} value={f.question} onChange={(e) => setF({ ...f, question: e.target.value })} aria-required="true" /></Field>
    </Modal>
  );
}

export function SendClarificationDialog({ c, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ via: "email", note: "" });
  return (
    <Modal open onClose={onClose} title={`Send ${c.number} to the customer`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy} onClick={() => onSubmit(f)}>Mark as sent</button></>}>
      <p><b>{c.subject}</b></p><p className="o2c-muted" style={{ whiteSpace: "pre-wrap" }}>{c.question}</p>
      <Field label="Sent by"><select className="select" value={f.via} onChange={(e) => setF({ ...f, via: e.target.value })}>{["email", "phone", "letter", "meeting", "portal"].map((v) => <option key={v} value={v}>{v}</option>)}</select></Field>
      <Field label="Note"><TextInput value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
    </Modal>
  );
}

export function ResponseDialog({ c, busy, onClose, onSubmit }) {
  const [response, setResponse] = useState("");
  return (
    <Modal open onClose={onClose} title={`Customer's answer to ${c.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || response.trim().length < 3} onClick={() => onSubmit({ response: response.trim() })}>Record the answer</button></>}>
      <p><b>{c.subject}</b></p><p className="o2c-muted" style={{ whiteSpace: "pre-wrap" }}>{c.question}</p>
      <Field label="What the customer answered *" hint="A revised PO or letter goes under the order's customer documents"><TextArea rows={4} value={response} onChange={(e) => setResponse(e.target.value)} aria-required="true" /></Field>
    </Modal>
  );
}

export function CloseClarificationDialog({ c, busy, onClose, onSubmit }) {
  const answered = c.status === "ANSWERED";
  const [note, setNote] = useState("");
  const [withdraw, setWithdraw] = useState(!answered);
  return (
    <Modal open onClose={onClose} title={withdraw ? `Withdraw ${c.number}` : `Close ${c.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className={`btn ${withdraw ? "btn--danger" : "btn--primary"}`} disabled={busy || (withdraw && note.trim().length < 5)} onClick={() => onSubmit({ note: note.trim() || undefined, withdraw })}>{withdraw ? "Withdraw" : "Close — answered"}</button></>}>
      {answered && <p className="o2c-ok"><b>Answer:</b> {c.response}</p>}
      {answered && <label className="o2c-small"><input type="checkbox" checked={withdraw} onChange={(e) => setWithdraw(e.target.checked)} /> Withdraw instead (no longer needed)</label>}
      <Field label={withdraw ? "Why it is withdrawn *" : "Note"}><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

/* --------------------------------- Amend --------------------------------- */

export function AmendDialog({ soId, busy, onClose, onSubmit }) {
  const [so, setSo] = useState(null);
  const [lines, setLines] = useState({});
  const [head, setHead] = useState({});
  const [reason, setReason] = useState("");
  const [ref, setRef] = useState("");
  useEffect(() => {
    get(`/sales/orders/${soId}`, undefined, { silent: true }).then(({ data }) => {
      const o = data?.order || data; setSo(o);
      setLines(Object.fromEntries((o?.lines || []).map((l) => [l._id, { quantity: l.quantity, rate: l.rate, discountPercent: l.discountPercent ?? l.discountPct ?? 0 }])));
      setHead({ paymentTerms: o?.paymentTerms || "", deliveryTerms: o?.deliveryTerms || "", deliveryDate: ymd(o?.deliveryDate || o?.promisedDate), customerPoNumber: o?.customerPoNumber || "" });
    }).catch(() => setSo({ lines: [] }));
  }, [soId]);
  if (!so) return <Modal open onClose={onClose} title="Amend the order"><Skeleton height={160} /></Modal>;
  const changes = { lines: [] };
  for (const l of so.lines || []) {
    const v = lines[l._id] || {};
    const row = { lineId: l._id };
    if (Number(v.quantity) !== Number(l.quantity)) row.quantity = Number(v.quantity);
    if (Number(v.rate) !== Number(l.rate)) row.rate = Number(v.rate);
    if (Number(v.discountPercent || 0) !== Number(l.discountPercent ?? l.discountPct ?? 0)) row.discountPercent = Number(v.discountPercent || 0);
    if (Object.keys(row).length > 1) changes.lines.push(row);
  }
  if (head.paymentTerms !== (so.paymentTerms || "")) changes.paymentTerms = head.paymentTerms;
  if (head.deliveryTerms !== (so.deliveryTerms || "")) changes.deliveryTerms = head.deliveryTerms;
  if (head.customerPoNumber !== (so.customerPoNumber || "")) changes.customerPoNumber = head.customerPoNumber;
  if (head.deliveryDate && head.deliveryDate !== ymd(so.deliveryDate || so.promisedDate)) changes.deliveryDate = head.deliveryDate;
  if (!changes.lines.length) delete changes.lines;
  const any = Object.keys(changes).length > 0;
  return (
    <Modal open onClose={onClose} width={820} title={`Amend ${so.number || "the order"} (O2C-307)`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !any || reason.trim().length < 10} onClick={() => onSubmit({ changes, reason: reason.trim(), customerReference: ref.trim() || undefined })}>Amend the order</button></>}>
      <p className="o2c-note">An amendment sends the order back to Design for technical review and withdraws any costing waiting with management. It is refused once the costing is approved or engineering is frozen.</p>
      <div className="table-wrap"><table className="grid-table o2c-table">
        <thead><tr><th>Line</th><th className="num">Quantity</th><th className="num">Rate (₹)</th><th className="num">Discount %</th></tr></thead>
        <tbody>{(so.lines || []).map((l) => (
          <tr key={l._id}>
            <td data-label="Line">{l.productCode || l.productName || l.description || "Line"}<div className="o2c-muted o2c-small">now {fmtNum(l.quantity, 3)} × {fmtMoney(l.rate)}</div></td>
            {["quantity", "rate", "discountPercent"].map((k) => (
              <td key={k} data-label={k} className="num"><TextInput numeric inputMode="decimal" aria-label={`${k} for ${l.productCode || "line"}`} style={{ width: 110 }} value={lines[l._id]?.[k] ?? ""} onChange={(e) => setLines({ ...lines, [l._id]: { ...lines[l._id], [k]: e.target.value } })} /></td>
            ))}
          </tr>
        ))}</tbody>
      </table></div>
      <div className="o2c-form-grid" style={{ marginTop: 10 }}>
        <Field label="Payment terms"><TextInput value={head.paymentTerms} onChange={(e) => setHead({ ...head, paymentTerms: e.target.value })} /></Field>
        <Field label="Delivery terms"><TextInput value={head.deliveryTerms} onChange={(e) => setHead({ ...head, deliveryTerms: e.target.value })} /></Field>
        <Field label="Delivery date"><TextInput type="date" value={head.deliveryDate} onChange={(e) => setHead({ ...head, deliveryDate: e.target.value })} /></Field>
        <Field label="Customer PO no."><TextInput value={head.customerPoNumber} onChange={(e) => setHead({ ...head, customerPoNumber: e.target.value })} /></Field>
      </div>
      <Field label="Reason *" hint="At least 10 characters — kept with the amendment"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} aria-required="true" /></Field>
      <Field label="Customer reference" hint="e.g. PO amendment no. / letter date"><TextInput value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
    </Modal>
  );
}

/* -------------------------------- Costing -------------------------------- */

function CostLines({ lines = [], manual, setManual }) {
  return (
    <div className="table-wrap"><table className="grid-table o2c-table">
      <thead><tr><th>Line</th><th className="num">Value</th><th className="num">Cost</th><th className="num">Margin</th><th>Cost from</th></tr></thead>
      <tbody>{lines.map((l) => (
        <tr key={l.salesOrderLine}>
          <td data-label="Line"><b>{l.itemName}</b><div className="o2c-muted o2c-small">× {fmtNum(l.quantity, 3)}</div>
            {(l.problems || []).map((p) => <div key={p} className="o2c-small" style={{ color: "var(--alert, #b91c1c)" }}>{p}</div>)}</td>
          <td data-label="Value" className="num">{fmtMoney(l.value)}</td>
          <td data-label="Cost" className="num">{fmtMoney(l.cost)}</td>
          <td data-label="Margin" className="num">{l.marginPct != null ? pct(l.marginPct) : "—"}</td>
          <td data-label="Cost from" className="o2c-small">
            {(l.workOrders || []).map((w) => <div key={w.workOrder}>{w.number} · {w.basis === "WO_COST_SHEET" ? "cost sheet" : "BOM at item rates"} · BOM v{w.bomVersion ?? "—"} · drawing {w.designRevisionNo || "—"}</div>)}
            {!(l.workOrders || []).length && setManual && (
              <div className="o2c-form-grid">
                <TextInput numeric inputMode="decimal" placeholder="Bought-out cost (₹)" aria-label="Bought-out cost" value={manual[l.salesOrderLine]?.cost ?? ""} onChange={(e) => setManual({ ...manual, [l.salesOrderLine]: { ...manual[l.salesOrderLine], cost: e.target.value } })} />
                <TextInput placeholder="Basis (supplier quote no.)" aria-label="Basis of the cost" value={manual[l.salesOrderLine]?.note ?? ""} onChange={(e) => setManual({ ...manual, [l.salesOrderLine]: { ...manual[l.salesOrderLine], note: e.target.value } })} />
              </div>
            )}
            {l.manualCost != null && <div>stated: {fmtMoney(l.manualCost)} — {l.manualNote}</div>}
          </td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function Totals({ t }) {
  if (!t) return null;
  return (
    <div className="o2c-tiles" style={{ marginTop: 10 }}>
      <div className="o2c-tile"><span className="o2c-tile__label">Order value</span><span className="o2c-tile__value">{fmtMoney(t.orderValue)}</span></div>
      <div className="o2c-tile"><span className="o2c-tile__label">Cost</span><span className="o2c-tile__value">{fmtMoney(t.totalCost)}</span></div>
      <div className={`o2c-tile${t.belowMinimum ? " is-alert" : ""}`}><span className="o2c-tile__label">Margin</span><span className="o2c-tile__value">{pct(t.marginPct)}</span><span className="o2c-tile__sub">{fmtMoney(t.margin)} · minimum {pct(t.minMarginPct)}</span></div>
    </div>
  );
}

export function CostingDialog({ soId, busy, onClose, onSubmit }) {
  const [p, setP] = useState(null);
  const [manual, setManual] = useState({});
  const [note, setNote] = useState("");
  useEffect(() => { get(`/design/orders/${soId}/costing`, undefined, { silent: true }).then(({ data }) => setP(data)).catch(() => setP({ lines: [], blockers: ["The costing could not be loaded."] })); }, [soId]);
  if (!p) return <Modal open onClose={onClose} title="Order costing"><Skeleton height={200} /></Modal>;
  const manualCosts = Object.fromEntries(Object.entries(manual).filter(([, v]) => v?.cost !== "" && v?.cost != null).map(([k, v]) => [k, { cost: Number(v.cost), note: String(v.note || "").trim() }]));
  const manualLines = (p.lines || []).filter((l) => !(l.workOrders || []).length).map((l) => l.salesOrderLine);
  const otherBlockers = (p.blockers || []).filter((b) => !/No work order/.test(b) || manualLines.some((id) => !manualCosts[id] || manualCosts[id].note.length < 5));
  return (
    <Modal open onClose={onClose} width={900} title="Order costing and margin — to management (O2C-301 … 303)"
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || otherBlockers.length > 0} onClick={() => onSubmit({ note: note.trim() || undefined, manualCosts })}>Submit to management</button></>}>
      <CostLines lines={p.lines} manual={manual} setManual={setManual} />
      <Totals t={p.totals} />
      {p.totals?.belowMinimum && <p className="o2c-note">The margin is below the company minimum — management sees that with the costing.</p>}
      {otherBlockers.length > 0 && <div className="o2c-note" role="status"><b>Before it can go to management:</b><ul style={{ margin: "4px 0 0 18px" }}>{otherBlockers.map((b) => <li key={b}>{b}</li>)}</ul></div>}
      <Field label="Note to management"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

export function DecisionDialog({ round, busy, onClose, onSubmit }) {
  const [d, setD] = useState("APPROVE");
  const [note, setNote] = useState("");
  const [next, setNext] = useState("COST_OPTIMISATION");
  const ok = d === "APPROVE" || note.trim().length >= 5;
  return (
    <Modal open onClose={onClose} width={900} title={`Management approval — costing round ${round?.round ?? ""} (O2C-304)`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className={`btn ${d === "REJECT" ? "btn--danger" : "btn--primary"}`} disabled={busy || !ok} onClick={() => onSubmit({ decision: d, note: note.trim() || undefined, nextStep: d === "REJECT" ? next : undefined })}>{d === "APPROVE" ? "Approve" : "Send back"}</button></>}>
      {round ? <>
        <p className="o2c-muted" style={{ marginTop: 0 }}>Submitted by {round.submittedByName || "—"} on {fmtDate(round.submittedAt)}{round.note ? ` — “${round.note}”` : ""}</p>
        <CostLines lines={round.lines} />
        <Totals t={round} />
      </> : <Skeleton height={120} />}
      <div className="o2c-check__opts" role="radiogroup" aria-label="Decision" style={{ margin: "10px 0" }}>
        {[["APPROVE", "Approve"], ["REJECT", "Not approved — send back"]].map(([v, l]) => <label key={v} className={d === v ? "is-on" : ""}><input type="radio" name="o2c-decision" checked={d === v} onChange={() => setD(v)} /> {l}</label>)}
      </div>
      {d === "REJECT" && (
        <Field label="Next step"><select className="select" value={next} onChange={(e) => setNext(e.target.value)}>
          <option value="COST_OPTIMISATION">Cost optimisation / commercial review — back to drawings, BOM and costing</option>
          <option value="CUSTOMER_REVISION">Customer revision required — Sales negotiates and amends the order</option>
        </select></Field>
      )}
      <Field label={d === "REJECT" ? "Why *" : "Note"} hint={d === "REJECT" ? "At least 5 characters — read by the desk that acts on it" : undefined}><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <p className="o2c-muted o2c-small">You cannot decide on a costing you submitted yourself. Approval re-checks that the drawings, BOM, cost and order value are still what was submitted.</p>
    </Modal>
  );
}

/* --------------------------------- Plan --------------------------------- */

/** Plans the work orders given (Production's handover inbox: those on this person's shop floors). */
export function PlanDialog({ workOrders = [], planned = [], busy, onClose, onSubmit }) {
  const wos = workOrders.map((w) => ({ workOrder: w._id, number: w.number, quantity: w.quantity }));
  const [rows, setRows] = useState(() => Object.fromEntries(wos.map((w, i) => {
    const p = planned.find((x) => String(x.workOrder) === String(w.workOrder)) || {};
    return [w.workOrder, { plannedStart: ymd(p.plannedStart), plannedEnd: ymd(p.plannedEnd), sequence: p.sequence ?? i + 1, workCenter: p.workCenter || undefined, note: p.note || "" }];
  })));
  const [note, setNote] = useState("");
  const complete = wos.length > 0 && wos.every((w) => rows[w.workOrder]?.plannedStart && rows[w.workOrder]?.plannedEnd && rows[w.workOrder].plannedEnd >= rows[w.workOrder].plannedStart);
  const set = (id, k, v) => setRows({ ...rows, [id]: { ...rows[id], [k]: v } });
  return (
    <Modal open onClose={onClose} width={820} title="Production planning and scheduling (O2C-401)"
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !complete} onClick={() => onSubmit({ note: note.trim() || undefined, workOrders: wos.map((w) => ({ workOrder: w.workOrder, plannedStart: rows[w.workOrder].plannedStart, plannedEnd: rows[w.workOrder].plannedEnd, sequence: Number(rows[w.workOrder].sequence) || undefined, workCenter: rows[w.workOrder].workCenter, note: rows[w.workOrder].note || undefined })) })}>Save the plan</button></>}>
      {!wos.length ? <p className="o2c-note">No work order on this order yet.</p> : (
        <div className="table-wrap"><table className="grid-table o2c-table">
          <thead><tr><th>Work order</th><th>Start</th><th>Finish</th><th className="num">Sequence</th><th>Note</th></tr></thead>
          <tbody>{wos.map((w) => (
            <tr key={w.workOrder}>
              <td data-label="Work order"><b>{w.number}</b><div className="o2c-muted o2c-small">× {fmtNum(w.quantity, 3)}</div></td>
              <td data-label="Start"><TextInput type="date" aria-label={`Start of ${w.number}`} value={rows[w.workOrder]?.plannedStart || ""} onChange={(e) => set(w.workOrder, "plannedStart", e.target.value)} /></td>
              <td data-label="Finish"><TextInput type="date" aria-label={`Finish of ${w.number}`} value={rows[w.workOrder]?.plannedEnd || ""} min={rows[w.workOrder]?.plannedStart || undefined} onChange={(e) => set(w.workOrder, "plannedEnd", e.target.value)} /></td>
              <td data-label="Sequence" className="num"><TextInput numeric inputMode="numeric" style={{ width: 70 }} aria-label={`Sequence of ${w.number}`} value={rows[w.workOrder]?.sequence ?? ""} onChange={(e) => set(w.workOrder, "sequence", e.target.value)} /></td>
              <td data-label="Note"><TextInput aria-label={`Note for ${w.number}`} value={rows[w.workOrder]?.note || ""} onChange={(e) => set(w.workOrder, "note", e.target.value)} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <Field label="Plan note"><TextInput value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

/** Common schedule is a planning window, not a production release or stock posting. */
export function SharedPlanDialog({order,workOrders,busy,onClose,onSubmit}) {
  const eligible=workOrders.filter(eligibleForSharedPlan);
  const initial=commonPlanDates(eligible);
  const [start,setStart]=useState(initial.start);
  const [end,setEnd]=useState(initial.end);
  const [note,setNote]=useState("");
  const [confirmed,setConfirmed]=useState(false);
  const posting=useRef(false);
  const existing=eligible.filter(w=>w.plannedStart||w.plannedEnd).length;
  const ok=eligible.length>0&&validDateRange(start,end)&&(!existing||confirmed);
  const save=async()=>{if(!ok||busy||posting.current)return;posting.current=true;try{await onSubmit({workOrderIds:eligible.map(w=>w._id),plannedStart:start,plannedEnd:end,note:note.trim()||undefined});}finally{posting.current=false;}};
  return <Modal open onClose={busy?()=>{}:onClose} width={560} title={`Plan ${order.number}`} footer={<><button className="btn" disabled={busy} onClick={onClose}>Cancel</button><button className="btn btn--primary" disabled={busy||!ok} onClick={save}>{busy?"Saving…":`Save plan for ${eligible.length} WO(s)`}</button></>}>
    <p className="o2c-muted">{order.customer?.name||"Sales order"} · {eligible.length} of {workOrders.length} visible work orders eligible.</p>
    <p className="o2c-note">Set one planning window for the eligible jobs shown in this plant and floor view. Started, completed and cancelled jobs are not rescheduled. Individual sequencing, work centres and notes are retained.</p>
    <div className="twr-plan-dates"><Field label="Planned start *"><TextInput type="date" value={start} onChange={e=>{setStart(e.target.value);setConfirmed(false)}}/></Field><Field label="Planned end *"><TextInput type="date" min={start||undefined} value={end} onChange={e=>{setEnd(e.target.value);setConfirmed(false)}}/></Field></div>
    {order.deliveryDate&&<p className="o2c-small o2c-muted">Customer delivery: {fmtDate(order.deliveryDate)}{end&&end>String(order.deliveryDate).slice(0,10)?" — planned end is after delivery.":""}</p>}
    {existing>0&&<label className="twr-plan-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> Replace existing dates on {existing} eligible work order(s).</label>}
    <Field label="Plan note"><TextArea rows={2} value={note} onChange={e=>setNote(e.target.value)}/></Field>
    <p className="o2c-small o2c-muted">This does not start production or change BOM, material or approval status. Floor-specific filters limit the jobs included.</p>
  </Modal>;
}

/* -------------------------------- Closure -------------------------------- */

export function ClosureDialog({ soId, canClose, canShortClose, busy, onClose, onCloseOrder, onShortClose }) {
  const [v, setV] = useState(null);
  const [text, setText] = useState("");
  useEffect(() => { get(`/sales/order-flow/${soId}/closure`, undefined, { silent: true }).then(({ data }) => setV(data)).catch(() => setV({ checks: [] })); }, [soId]);
  if (!v) return <Modal open onClose={onClose} title="Close the sales order"><Skeleton height={160} /></Modal>;
  const short = v.canShortClose && !v.canClose;
  return (
    <Modal open onClose={onClose} width={760} title={`Close ${v.order?.number || "the order"} (O2C-707)`}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        {canClose && v.canClose && <button className="btn btn--primary" disabled={busy} onClick={() => onCloseOrder({ note: text.trim() || undefined })}>Close the order</button>}
        {canShortClose && v.canShortClose && <button className="btn btn--danger" disabled={busy || text.trim().length < 10} onClick={() => onShortClose({ reason: text.trim() })}>Short-close</button>}</>}>
      <ul className="o2c-list">{(v.checks || []).map((c) => (
        <li key={c.key}><div className="o2c-list__head"><b>{c.label}</b><StatusPill value={c.result === "OK" ? "OK" : c.result === "WARN" ? "Check" : c.shortOk && short ? "Short-close" : "Not yet"} tone={c.result === "OK" ? "ok" : c.result === "WARN" ? "warn" : c.shortOk && short ? "warn" : "alert"} /></div>
          {c.detail && <div className="o2c-small o2c-muted">{c.detail}</div>}</li>
      ))}</ul>
      {!v.canClose && !v.canShortClose && <p className="o2c-note">Not ready to close — the points above are still open.</p>}
      {v.canShortClose && !canShortClose && <p className="o2c-note">Short-closing needs a sales approver.</p>}
      {(v.canClose || v.canShortClose) && <Field label={v.canShortClose && !v.canClose ? "Why the rest will not be supplied *" : "Closing note"} hint={v.canShortClose && !v.canClose ? "At least 10 characters — kept on the order" : undefined}><TextArea rows={2} value={text} onChange={(e) => setText(e.target.value)} /></Field>}
      {(v.warnings || []).length > 0 && <p className="o2c-muted o2c-small">{v.warnings.join(" · ")}</p>}
    </Modal>
  );
}

export const roundLabel = (r) => `Round ${r.round} · ${words(r.status)}${r.decidedByName ? ` by ${r.decidedByName}` : ""}`;
