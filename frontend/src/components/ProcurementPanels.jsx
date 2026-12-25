import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, AlertTriangle, CheckCircle2, ClipboardCheck, FileCheck2, PackageX, RotateCcw, Scale, XCircle } from "lucide-react";
import { api } from "../api/client.js";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext.jsx";
import ItemCell from "./ItemCell.jsx";
import "../styles/procurement.css";

/**
 * Procure-to-pay panels (server: backend/src/modules/procurement).
 *
 *   <PoFulfilment poId={id} onChanged={reload} />         PO page: receipts, closure and three-way match
 *   <IncomingInspectionQueue />                           Quality queue: incoming material decisions
 */

const unwrap = (res) => {
  const b = res?.data;
  return b && typeof b === "object" && "data" in b && ("error" in b || "meta" in b) ? b.data : b;
};
const errText = (err) => err?.response?.data?.error?.message || err?.message || "That did not work. Try again.";
const n = (v, d = 3) => (v == null ? "—" : Number(v).toLocaleString("en-IN", { maximumFractionDigits: d }));
const inr = (v) => (v == null ? "—" : `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "");
const today = () => new Date().toISOString().slice(0, 10);
const STATE = {
  OPEN: ["Not received", "p2p-chip--muted"], PARTIAL: ["Partly received", "p2p-chip--warn"], RECEIVED: ["Fully received", "p2p-chip--ok"],
  SHORT_CLOSED: ["Short-closed", "p2p-chip--info"], NOT_BILLED: ["Not invoiced", "p2p-chip--muted"], BILLED: ["Fully matched", "p2p-chip--ok"],
  MATCHED: ["Matched", "p2p-chip--ok"], ON_HOLD: ["On hold", "p2p-chip--bad"], APPROVED: ["Hold approved", "p2p-chip--warn"], BOOKED: ["Booked", "p2p-chip--ok"], CANCELLED: ["Cancelled", "p2p-chip--muted"],
};
/* Billing shares PARTIAL with receipt; `billing` gives it its own words. */
const Chip = ({ s, billing = false }) => {
  const [label, tone] = billing && s === "PARTIAL" ? ["Partly invoiced", "p2p-chip--warn"] : STATE[s] || [s, ""];
  return <span className={`p2p-chip ${tone}`}>{label}</span>;
};

function useLoad(url) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const load = useCallback(async () => {
    if (!url) return;
    try { setState({ loading: false, data: unwrap(await api.get(url)), error: null }); }
    catch (err) { setState({ loading: false, data: null, error: errText(err) }); }
  }, [url]);
  useEffect(() => { load(); }, [load]);
  return { ...state, reload: load };
}

/* ======================================================================== *
 * Where every unit of the PO is
 * ======================================================================== */

// Both panels must show the same quantities and refresh together after a write.
export function PoFulfilment({ poId, onChanged }) {
  const position = useLoad(`/procurement/purchase-orders/${poId}/position`);
  return <>
    <PoReceiptPosition poId={poId} onChanged={onChanged} position={position} />
    <PoInvoiceMatching poId={poId} onChanged={onChanged} position={position} />
  </>;
}

export function PoReceiptPosition({ poId, onChanged, position }) {
  const navigate = useNavigate();
  const { can } = useAuth();
  const mayClose = can("purchase.approve") || can("admin.update");
  /* A buyer asks to cancel undelivered quantity; a purchase approver decides (or cancels directly). */
  const mayRequest = mayClose || can("purchase.cancel") || can("purchase.update");
  const standalone = useLoad(position ? null : `/procurement/purchase-orders/${poId}/position`);
  const { data: p, error, reload } = position || standalone;
  const { data: requests, reload: reloadRequests } = useLoad(`/procurement/cancel-requests?purchaseOrder=${poId}`);
  const pendingReq = (requests || []).find((r) => r.status === "PENDING");
  const [deciding, setDeciding] = useState(null);  // { action, comment }
  const [closing, setClosing] = useState(null);   // { qty: { lineId: string }, reason, ref }
  const [reopening, setReopening] = useState(null); // { line, qty, reason }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [fixing, setFixing] = useState(null);          // { reason } — recalculate totals
  const [cancellingGrn, setCancellingGrn] = useState(null);
  const [grnReason, setGrnReason] = useState("");
  const mayFix = can("accounts.approve") || can("purchase.approve") || can("admin.update");

  const act = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { const out = await fn(); setClosing(null); setReopening(null); setDeciding(null); await reload(); reloadRequests(); onChanged?.(); setMsg({ tone: "ok", text: typeof ok === "function" ? ok(out) : ok }); }
    catch (err) { setMsg({ tone: "bad", text: errText(err) }); }
    finally { setBusy(false); }
  };

  if (error) return <section className="card p2p-card"><div className="card__body p2p-msg p2p-msg--bad">{error}</div></section>;
  if (!p) return <section className="card p2p-card"><div className="card__body p2p-muted">Loading receipt position…</div></section>;
  const t = p.totals;
  const pendingLines = p.lines.filter((l) => l.pending > 0);
  const inProcess = p.lines.some((l) => l.inProcess > 0);

  return (
    <section className="card p2p-card po-receipts">
      <div className="card__head p2p-head">
        <h2>Receipts and closure</h2>
        <div className="p2p-row"><Chip s={p.receiptState} /><Chip s={p.billingState} billing /></div>
        <button className="po-receipt-toggle" aria-expanded={expanded} aria-controls="po-receipt-detail"
          onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide details" : "View details"} · {p.lines.length} {p.lines.length === 1 ? "line" : "lines"}
          <ChevronDown size={16} />
        </button>
      </div>
      <div className="card__body">
        {!expanded && <dl className="p2p-money po-receipt-totals">
          <div><dt>Ordered</dt><dd>{inr(t.ordered)}</dd></div>
          <div><dt>Received</dt><dd>{inr(t.accepted)}</dd></div>
          <div><dt>Pending · {pendingLines.length} {pendingLines.length === 1 ? "line" : "lines"}</dt><dd>{inr(t.pending)}</dd></div>
          <div><dt>Short-closed</dt><dd>{inr(t.shortClosed)}</dd></div>
          {Math.abs(t.grni) > 0.009 && <div><dt>Received, not invoiced</dt><dd className="p2p-warn">{inr(t.grni)}</dd></div>}
          {Math.abs(t.priceVariance) > 0.009 && <div><dt>Price variance</dt><dd className="p2p-warn">{inr(t.priceVariance)}</dd></div>}
        </dl>}
        <div id="po-receipt-detail" hidden={!expanded}>
          {expanded && <>
            <div className="p2p-scroll">
              <table className="p2p-table">
                <thead><tr>
                  <th>Item</th><th className="r">Ordered</th><th className="r">At gate</th><th className="r">In QC</th><th className="r">To post</th>
                  <th className="r">Received</th><th className="r">Rejected</th><th className="r">Short-closed</th><th className="r">Pending</th><th className="r">Invoiced</th><th />
                </tr></thead>
                <tbody>
                  {p.lines.map((l) => (
                    <tr key={l._id}>
                      <td><ItemCell name={l.description} sku={l.sku} /></td>
                      <td className="r p2p-mono">{n(l.ordered)}</td>
                      <td className="r p2p-mono">{l.atGate ? n(l.atGate) : "—"}</td>
                      <td className="r p2p-mono">{l.inQc ? n(l.inQc) : "—"}</td>
                      <td className="r p2p-mono">{l.awaitingPost ? n(l.awaitingPost) : "—"}</td>
                      <td className="r p2p-mono">{n(l.accepted)}</td>
                      <td className="r p2p-mono">{l.rejected ? <span className="p2p-bad">{n(l.rejected)}</span> : "—"}</td>
                      <td className="r p2p-mono">{l.shortClosed ? n(l.shortClosed) : "—"}</td>
                      <td className="r p2p-mono"><strong>{n(l.pending)}</strong></td>
                      <td className="r p2p-mono">{n(l.billed)}</td>
                      <td className="r">
                        {mayClose && l.shortClosed > 0 && (
                          <button type="button" className="btn btn--ghost btn--sm" title="Re-open the short-closed quantity" onClick={() => setReopening({ line: l, qty: String(l.shortClosed), reason: "" })}>
                            <RotateCcw size={13} /> Re-open
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <dl className="p2p-money">
              <div><dt>Ordered</dt><dd>{inr(t.ordered)}</dd></div>
              <div><dt>Received</dt><dd>{inr(t.accepted)}</dd></div>
              <div><dt>Pending</dt><dd>{inr(t.pending)}</dd></div>
              <div><dt>Short-closed</dt><dd>{inr(t.shortClosed)}</dd></div>
              <div><dt>Invoiced</dt><dd>{inr(t.billedValue)}</dd></div>
              <div title="Goods received, not yet invoiced (at PO rate)"><dt>Received, not invoiced</dt><dd className={Math.abs(t.grni) > 0.009 ? "p2p-warn" : ""}>{inr(t.grni)}</dd></div>
              {Math.abs(t.priceVariance) > 0.009 && <div><dt>Price variance</dt><dd>{inr(t.priceVariance)}</dd></div>}
            </dl>
            {t.finance && (t.finance.bills.length > 0) && (
              <div className="p2p-finance">
                <h3 className="cr-small" style={{ margin: "10px 0 4px" }}>Money with the supplier <span className="muted">— changed only by accounts: posting a bill, accepting a difference, paying it</span></h3>
                <dl className="p2p-money">
                  <div title="Posted vendor bills, with GST, freight and any difference accounts accepted"><dt>Billed (posted)</dt><dd>{inr(t.finance.billedTotal)}</dd></div>
                  <div><dt>Paid</dt><dd>{inr(t.finance.paid)}</dd></div>
                  <div><dt>Payable</dt><dd className={t.finance.payable > 0.009 ? "p2p-warn" : ""}>{inr(t.finance.payable)}</dd></div>
                  {t.finance.notPosted > 0 && <div title="Bills entered or approved, not yet in the books"><dt>In bills not posted</dt><dd>{inr(t.finance.notPosted)}</dd></div>}
                  {Math.abs(t.finance.acceptedDifference) > 0.009 && <div title="Supplier's invoice total vs computed, accepted by accounts"><dt>Accepted difference</dt><dd>{inr(t.finance.acceptedDifference)}</dd></div>}
                  {t.finance.charges > 0 && <div><dt>Freight / charges</dt><dd>{inr(t.finance.charges)}</dd></div>}
                </dl>
                <div className="p2p-scroll"><table className="p2p-table">
                  <thead><tr><th>Bill</th><th>Supplier invoice</th><th>Status</th><th>Match</th><th className="r">Total</th><th className="r">Paid</th><th className="r">Outstanding</th></tr></thead>
                  <tbody>{t.finance.bills.map((b) => (
                    <tr key={b._id}>
                      <td><Link className="p2p-mono" to={`/purchase/bills/${b._id}`}>{b.number}</Link></td>
                      <td>{b.supplierBillNo || "—"}{b.invoiceTotal != null ? <div className="p2p-muted">printed {inr(b.invoiceTotal)}</div> : null}</td>
                      <td>{String(b.status).toLowerCase().replace(/_/g, " ")}</td>
                      <td>{b.match ? String(b.match).toLowerCase() : "—"}{b.acceptedValue ? <div className="p2p-muted">accepted {b.acceptedValue === "INVOICE" ? "invoice total" : "computed"}{b.adjustment ? ` · ${inr(b.adjustment)}` : ""}</div> : null}</td>
                      <td className="r p2p-mono">{inr(b.total)}</td>
                      <td className="r p2p-mono">{inr(b.paid)}</td>
                      <td className="r p2p-mono">{inr(b.outstanding)}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
              </div>
            )}
            {p.receiptState !== "RECEIVED" && p.receiptState !== "SHORT_CLOSED" && (
              <p className="p2p-muted">Record the vehicle at <Link to={`/inventory/gate-entries?po=${encodeURIComponent(poId)}`}>Gate entries</Link>. Create a <Link to="/inventory/grns">goods receipt</Link> from the entry, then post it after incoming QC accepts the goods.</p>
            )}
          </>}
        </div>
        {(expanded || !t.balanced) && <p className={`p2p-check ${t.balanced ? "" : "p2p-bad"}`}>
          {t.balanced ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          {" "}Ordered {inr(t.ordered)} = received {inr(t.accepted)} + pending {inr(t.pending)} + short-closed {inr(t.shortClosed)}
          {t.balanced ? "" : " — does not add up; more was received than ordered on some line."}
        </p>}

        {/* Gate entries linked to this PO — open, partially received, or closed short with pending qty on PO. */}
        {(p.gateEntries?.length > 0 || p.lines.some((l) => l.receivable > 0)) && (
          <div className="p2p-box" style={{ marginTop: 10 }}>
            <div className="p2p-row" style={{ justifyContent: "space-between", alignItems: "center", marginBottom: p.gateEntries?.length ? 6 : 0 }}>
              <strong>Gate entries ({(p.gateEntries || []).length})</strong>
              {can("inventory.create", "inventory.update", "inventory.post") && p.lines.some((l) => l.receivable > 0) && (
                <Link className="btn btn--ghost btn--sm" to={`/inventory/gate-entries?po=${encodeURIComponent(poId)}`}>
                  Log new gate entry
                </Link>
              )}
            </div>
            {(p.gateEntries || []).length > 0 ? (
              <div className="p2p-scroll">
                <table className="p2p-table">
                  <thead>
                    <tr>
                      <th>Gate entry</th>
                      <th>Date / Vehicle</th>
                      <th>Status</th>
                      <th className="r">Declared</th>
                      <th className="r">Counted</th>
                      <th className="r">Pending</th>
                      <th>GRNs</th>
                      <th className="r">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.gateEntries.map((g) => {
                      const canReceive = can("inventory.create", "inventory.update", "inventory.post", "purchase.update");
                      const openOnGate = ["OPEN", "RECEIVED"].includes(g.gateStatus) && Number(g.outstandingQty || 0) > 0;
                      const canReopen = g.gateStatus === "CLOSED" && Number(g.reopenableQty || 0) > 0;
                      return (
                        <tr key={g._id}>
                          <td className="p2p-mono">{g.number}</td>
                          <td>{day(g.entryDate)}{g.vehicleNumber ? ` · ${g.vehicleNumber}` : ""}{g.supplierInvoiceNo ? ` · Inv ${g.supplierInvoiceNo}` : ""}</td>
                          <td><span className={`p2p-chip ${g.gateStatus === "CLOSED" ? (canReopen ? "p2p-chip--warn" : "p2p-chip--ok") : "p2p-chip--warn"}`}>{String(g.gateStatus || "").toLowerCase().replace(/_/g, " ")}</span></td>
                          <td className="r p2p-mono">{n(g.documentQty)}</td>
                          <td className="r p2p-mono">{n(g.receivedQty)}</td>
                          <td className="r p2p-mono">
                            {openOnGate ? <strong>{n(g.outstandingQty)}</strong> : canReopen ? <span className="p2p-warn">{n(g.reopenableQty)} closed short</span> : "—"}
                          </td>
                          <td>
                            {(g.grns || []).length
                              ? g.grns.map((r) => <Link key={r._id} className="p2p-mono" style={{ display: "block" }} to={`/inventory/grns/${r._id}`}>{r.number} ({String(r.status || "").toLowerCase()})</Link>)
                              : <span className="p2p-muted">—</span>}
                          </td>
                          <td className="r">
                            {openOnGate && canReceive && (
                              <Link className="btn btn--primary btn--sm" to={`/inventory/grns/from-gate?number=${encodeURIComponent(g.number)}`}>
                                Create GRN
                              </Link>
                            )}
                            {canReopen && canReceive && (
                              <button
                                type="button"
                                className="btn btn--primary btn--sm"
                                disabled={busy}
                                title={`Reopen ${n(g.reopenableQty)} unreceived quantity on ${g.number} for GRN`}
                                onClick={() => act(async () => {
                                  await api.post(`/procurement/gate-entries/${g._id}/reopen`, { reason: "Reopened partial balance for GRN receipt" });
                                  navigate(`/inventory/grns/from-gate?number=${encodeURIComponent(g.number)}`);
                                }, `${g.number} reopened — opening GRN count screen`)}
                              >
                                <RotateCcw size={12} /> Reopen &amp; create GRN
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="p2p-muted" style={{ margin: "4px 0 0" }}>No gate entries logged yet for this purchase order.</p>
            )}
          </div>
        )}

        {/* Money first: the header must equal its lines. */}
        {p.checks && !p.checks.totals.ok && (
          <div className="p2p-msg p2p-msg--bad" role="alert">
            <AlertTriangle size={14} /> The order's totals do not add up: header grand total {inr(p.checks.totals.header.grandTotal)} (tax {inr(p.checks.totals.header.taxTotal)}),
            but its lines come to {inr(p.checks.totals.lines.grandTotal)} (tax {inr(p.checks.totals.lines.taxTotal)}).
            {!p.checks.billed && mayFix && !fixing && <> <button type="button" className="btn btn--ghost btn--sm" onClick={() => setFixing({ reason: "" })}>Recalculate from the lines</button></>}
            {p.checks.billed && " It is invoiced — correct it with a debit / credit note."}
            {fixing && (
              <span className="p2p-row">
                <input className="input" style={{ minWidth: 260 }} placeholder="Reason (kept in the audit log)" value={fixing.reason} onChange={(e) => setFixing({ reason: e.target.value })} />
                <button type="button" className="btn btn--primary btn--sm" disabled={busy || fixing.reason.trim().length < 5} onClick={() => act(() => api.post(`/procurement/purchase-orders/${poId}/recalculate-totals`, { reason: fixing.reason }), "Totals recalculated from the lines.")}>Recalculate</button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setFixing(null)}>Cancel</button>
              </span>
            )}
          </div>
        )}

        {/* What is holding quantity "at the gate", "in QC" or "to post". */}
        {p.checks?.inProcess?.length > 0 && (
          <div className="p2p-box">
            <strong>Waiting to finish</strong>
            <ul className="p2p-list">
              {p.checks.inProcess.map((d) => (
                <li key={`${d.kind}${d._id}`}>
                  {d.kind === "GRN" ? (
                    <>
                      <Link className="p2p-mono" to={`/inventory/grns/${d._id}`}>{d.number}</Link> · {d.stage === "IN_QC" ? "in incoming QC" : "counted, not posted"} · {n(d.qty)}
                      {d.overReceipt && <span className="p2p-bad"> — posting it would receive more than ordered. If this material was entered twice or did not come, cancel it.</span>}
                      {mayClose && cancellingGrn !== d._id && <> <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setCancellingGrn(d._id); setGrnReason(""); }}>Cancel GRN</button></>}
                      {cancellingGrn === d._id && (
                        <span className="p2p-row">
                          <input className="input" style={{ minWidth: 240 }} placeholder="Why (e.g. entered twice — same vehicle)" value={grnReason} onChange={(e) => setGrnReason(e.target.value)} />
                          <button type="button" className="btn btn--primary btn--sm" disabled={busy || grnReason.trim().length < 5} onClick={() => act(() => api.post(`/procurement/grns/${d._id}/cancel`, { reason: grnReason }), `${d.number} cancelled — no stock was moved.`).then(() => setCancellingGrn(null))}>Cancel it</button>
                          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCancellingGrn(null)}>Keep</button>
                        </span>
                      )}
                    </>
                  ) : (
                    <><Link className="p2p-mono" to={`/inventory/grns/from-gate?number=${encodeURIComponent(d.number)}`}>{d.number}</Link> · at the gate ({String(d.status).toLowerCase()}) — receive it or close short</>
                  )}
                </li>
              ))}
            </ul>
            <span className="p2p-muted">Short-closing waits until these are posted or cancelled, so no quantity is counted twice.</span>
          </div>
        )}

        {pendingReq && (
          <div className="p2p-box" role="status">
            <strong>{pendingReq.number}: cancel {pendingReq.lines.map((l) => `${l.sku} × ${n(l.qty)}`).join(", ")}</strong>
            <p className="p2p-muted">Asked by {pendingReq.requestedByName || "a buyer"} on {day(pendingReq.requestedAt || pendingReq.createdAt)} — {pendingReq.reason}{pendingReq.supplierReference ? ` [${pendingReq.supplierReference}]` : ""}. Waiting for a purchase approver.</p>
            {mayClose && !deciding && (
              <div className="p2p-row">
                <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => act(() => api.post(`/procurement/cancel-requests/${pendingReq._id}/decide`, { action: "APPROVE" }), `${pendingReq.number} approved — the quantity is cancelled.`)}>Approve</button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDeciding({ comment: "" })}>Reject</button>
              </div>
            )}
            {deciding && (
              <span className="p2p-row">
                <input className="input" style={{ minWidth: 240 }} placeholder="Why it is refused (at least 5 characters)" value={deciding.comment} onChange={(e) => setDeciding({ comment: e.target.value })} />
                <button type="button" className="btn btn--primary btn--sm" disabled={busy || deciding.comment.trim().length < 5} onClick={() => act(() => api.post(`/procurement/cancel-requests/${pendingReq._id}/decide`, { action: "REJECT", comment: deciding.comment }), `${pendingReq.number} rejected.`)}>Reject</button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDeciding(null)}>Back</button>
              </span>
            )}
          </div>
        )}

        {mayRequest && pendingLines.length > 0 && !closing && !pendingReq && (
          <button type="button" className="btn btn--ghost btn--sm" disabled={inProcess} title={inProcess ? "Receive or turn away material at the gate / in QC first" : ""}
            onClick={() => setClosing({ qty: Object.fromEntries(pendingLines.map((l) => [String(l._id), String(l.pending)])), reason: "", ref: "" })}>
            <PackageX size={13} /> {mayClose ? "Cancel remaining quantity" : "Request cancellation of remaining quantity"}
          </button>
        )}
        {inProcess && mayRequest && pendingLines.length > 0 && <span className="p2p-muted"> Material is at the gate or in QC; finish it before cancelling the rest.</span>}

        {closing && (
          <div className="p2p-box">
            <strong>Cancel undelivered quantity — the supplier will not send it</strong>
            <p className="p2p-muted">{mayClose
              ? "The quantity is cancelled now and stops counting as ordered; requisition quantity it was ordered for opens again. Nothing received or invoiced changes. It can be re-opened later."
              : "This raises a request; a purchase approver decides. Nothing changes until it is approved."}</p>
            {pendingLines.map((l) => {
              const v = closing.qty[String(l._id)] ?? "";
              const bad = Number(v) < 0 || Number(v) > l.pending + 0.0005;
              return (
                <label key={l._id} className="p2p-check-row" style={{ alignItems: "center" }}>
                  <span style={{ flex: 1 }}>{l.description || l.sku}: pending {n(l.pending)} ({inr(l.values.pending)})</span>
                  <input className={`input pc-num${bad ? " is-invalid" : ""}`} type="number" min="0" max={l.pending} step="any" inputMode="decimal" value={v} aria-label={`Cancel quantity ${l.sku}`}
                    onChange={(e) => setClosing({ ...closing, qty: { ...closing.qty, [String(l._id)]: e.target.value } })} />
                </label>
              );
            })}
            <label className="p2p-field"><span>Reason</span><textarea rows={2} maxLength={500} value={closing.reason} onChange={(e) => setClosing({ ...closing, reason: e.target.value })} placeholder="e.g. Supplier cannot supply the balance; confirmed by mail" /></label>
            <label className="p2p-field"><span>Supplier's confirmation (optional)</span><input maxLength={120} value={closing.ref} onChange={(e) => setClosing({ ...closing, ref: e.target.value })} placeholder="Letter / e-mail reference" /></label>
            <div className="p2p-row">
              <button type="button" className="btn btn--primary btn--sm"
                disabled={busy || closing.reason.trim().length < 5 || !pendingLines.some((l) => Number(closing.qty[String(l._id)]) > 0) || pendingLines.some((l) => Number(closing.qty[String(l._id)] || 0) > l.pending + 0.0005 || Number(closing.qty[String(l._id)] || 0) < 0)}
                onClick={() => act(
                  () => api.post(`/procurement/purchase-orders/${poId}/cancel-remaining`, { lines: pendingLines.filter((l) => Number(closing.qty[String(l._id)]) > 0).map((l) => ({ line: l._id, qty: Number(closing.qty[String(l._id)]) })), reason: closing.reason, supplierReference: closing.ref }),
                  (res) => (unwrap(res)?.applied ? "Remaining quantity cancelled." : `${unwrap(res)?.request?.number || "Request"} raised — waiting for a purchase approver.`),
                )}>
                {mayClose ? "Cancel quantity" : "Request cancellation"}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setClosing(null)}>Cancel</button>
            </div>
          </div>
        )}

        {reopening && (
          <div className="p2p-box">
            <strong>Re-open {reopening.line.description || reopening.line.sku}</strong>
            <label className="p2p-field"><span>Quantity</span><input inputMode="decimal" value={reopening.qty} onChange={(e) => setReopening({ ...reopening, qty: e.target.value })} /></label>
            <label className="p2p-field"><span>Reason</span><textarea rows={2} maxLength={500} value={reopening.reason} onChange={(e) => setReopening({ ...reopening, reason: e.target.value })} /></label>
            <div className="p2p-row">
              <button type="button" className="btn btn--primary btn--sm" disabled={busy || reopening.reason.trim().length < 5}
                onClick={() => act(() => api.post(`/procurement/purchase-orders/${poId}/reopen`, { line: reopening.line._id, qty: Number(reopening.qty), reason: reopening.reason }), "Re-opened.")}>
                Re-open
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setReopening(null)}>Cancel</button>
            </div>
          </div>
        )}

        {mayClose && p.lines.some((l) => l.shortClosed > 0) && !reopening && !closing && (
          <button type="button" className="btn btn--ghost btn--sm" title="The supplier will send after all"
            onClick={() => { const reason = window.prompt("Re-open every short-closed quantity on this order. Reason (e.g. supplier's mail of 12 Oct):"); if (reason && reason.trim().length >= 5) act(async () => { for (const l of p.lines.filter((x) => x.shortClosed > 0)) await api.post(`/procurement/purchase-orders/${poId}/reopen`, { line: l._id, qty: l.shortClosed, reason }); }, "Short-closed quantity re-opened — the order is open again."); }}>
            <RotateCcw size={13} /> Re-open the whole order
          </button>
        )}

        {msg && <div className={`p2p-msg p2p-msg--${msg.tone}`} role={msg.tone === "bad" ? "alert" : "status"}>{msg.text}</div>}

        {(p.closures?.length > 0 || p.grns?.length > 0 || (requests || []).length > 0) && (
          <details className="p2p-trail">
            <summary>Trail: {p.gateEntries?.length || 0} gate entr{p.gateEntries?.length === 1 ? "y" : "ies"}, {p.grns?.length || 0} GRN(s), {p.closures?.length || 0} closure(s)</summary>
            <ul>
              {(requests || []).filter((r) => r.status !== "PENDING").map((r) => <li key={r._id}><span className="p2p-mono">{r.number}</span> · {String(r.status).toLowerCase()} by {r.decidedByName || "—"} {day(r.decidedAt)} · asked by {r.requestedByName}: {r.reason}{r.decisionComment ? ` — ${r.decisionComment}` : ""}</li>)}
              {p.gateEntries?.map((g) => <li key={g._id}><span className="p2p-mono">{g.number}</span> · {day(g.entryDate)} · {g.vehicleNumber} · {g.gateStatus.toLowerCase().replace(/_/g, " ")}</li>)}
              {p.grns?.map((g) => <li key={g._id}><span className="p2p-mono">{g.number}</span> · {day(g.date)} · {String(g.status).toLowerCase()} · QC {String(g.qcStatus || "not required").toLowerCase().replace(/_/g, " ")}</li>)}
              {p.closures?.map((c) => <li key={c._id}>{c.type === "REOPEN" ? "Re-opened" : "Cancelled"} {n(c.qty)} · {day(c.at)} · {c.byName}: {c.reason}{c.supplierReference ? ` [${c.supplierReference}]` : ""}</li>)}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}

/* ======================================================================== *
 * Supplier invoice ↔ PO ↔ GRN
 * ======================================================================== */

export function PoInvoiceMatching({ poId, onChanged, position }) {
  const { can } = useAuth();
  const mayMatch = ["accounts.create", "accounts.update", "purchase.create"].some((k) => can(k));
  const mayApprove = ["accounts.approve", "purchase.approve", "admin.update"].some((k) => can(k));
  const mayBook = ["accounts.create", "accounts.update"].some((k) => can(k));
  const standalone = useLoad(position ? null : `/procurement/purchase-orders/${poId}/position`);
  const { data: p, reload: reloadPosition } = position || standalone;
  const { data: list, reload: reloadList } = useLoad(`/procurement/invoice-matches?purchaseOrder=${poId}`);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [action, setAction] = useState(null); // { kind, match, text, bills }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  const billable = useMemo(() => (p?.lines || []).filter((l) => l.billable > 0), [p]);
  const start = () => {
    setPreview(null); setMsg(null);
    setForm({ invoiceNo: "", invoiceDate: today(), freight: "", otherCharges: "", roundOff: "", invoiceTotal: "",
      lines: Object.fromEntries(billable.map((l) => [l._id, { qty: String(l.billable), rate: String(l.rate), taxRate: String(l.taxRate) }])) });
  };
  const body = () => ({
    purchaseOrder: poId, invoiceNo: form.invoiceNo, invoiceDate: form.invoiceDate,
    freight: Number(form.freight || 0), otherCharges: Number(form.otherCharges || 0), roundOff: Number(form.roundOff || 0), invoiceTotal: Number(form.invoiceTotal),
    lines: Object.entries(form.lines).filter(([, v]) => Number(v.qty) > 0).map(([id, v]) => ({ purchaseOrderLine: id, qty: Number(v.qty), rate: Number(v.rate), taxRate: Number(v.taxRate) })),
  });
  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { const out = await fn(); await Promise.all([reloadList(), reloadPosition()]); onChanged?.(); if (ok) setMsg({ tone: "ok", text: ok(out) }); return out; }
    catch (err) { setMsg({ tone: "bad", text: errText(err) }); return null; }
    finally { setBusy(false); }
  };
  const check = () => run(async () => { const r = unwrap(await api.post("/procurement/invoice-matches/preview", body())); setPreview(r); return r; });
  const record = () => run(async () => unwrap(await api.post("/procurement/invoice-matches", body())), (out) => {
    setForm(null); setPreview(null);
    return out.match.status === "MATCHED" ? `${out.match.number}: matched. Create the vendor bill from this match and forward it to Accounts.` : `${out.match.number}: on hold — needs approval by someone else.`;
  });
  const openBook = async (m) => {
    setAction({ kind: "book", match: m, text: "", bills: null });
    try {
      const bills = unwrap(await api.get("/purchase/bills", { params: { supplier: m.supplier?._id || m.supplier, limit: 50 } })) || [];
      setAction((a) => (a ? { ...a, bills: Array.isArray(bills) ? bills : bills.rows || [] } : a));
    } catch { setAction((a) => (a ? { ...a, bills: [] } : a)); }
  };

  return (
    <section className="card p2p-card">
      <div className="card__head p2p-head">
        <h2><Scale size={16} /> Supplier invoices — three-way match</h2>
        {mayMatch && !form && billable.length > 0 && <button type="button" className="btn btn--primary btn--sm" onClick={start}>Match an invoice</button>}
      </div>
      <div className="card__body">
        {!billable.length && !form && <p className="p2p-muted">{p?.totals?.accepted ? "All accepted quantities are matched. Check the linked vendor bill and posting status below." : "Invoices are matched once goods are received and the GRN is posted."}</p>}

        {form && (
          <div className="p2p-box">
            <div className="p2p-grid">
              <label className="p2p-field"><span>Supplier invoice no.</span><input value={form.invoiceNo} maxLength={40} onChange={(e) => setForm({ ...form, invoiceNo: e.target.value })} /></label>
              <label className="p2p-field"><span>Invoice date</span><input type="date" max={today()} value={form.invoiceDate} onChange={(e) => setForm({ ...form, invoiceDate: e.target.value })} /></label>
              <label className="p2p-field"><span>Invoice total (₹)</span><input inputMode="decimal" value={form.invoiceTotal} onChange={(e) => setForm({ ...form, invoiceTotal: e.target.value })} placeholder="As printed" /></label>
            </div>
            <div className="p2p-scroll">
              <table className="p2p-table">
                <thead><tr><th>Item</th><th className="r">Can invoice</th><th className="r">Qty on invoice</th><th className="r">Rate (PO {""})</th><th className="r">GST %</th></tr></thead>
                <tbody>
                  {billable.map((l) => (
                    <tr key={l._id}>
                      <td><ItemCell name={l.description} sku={l.sku} /></td>
                      <td className="r p2p-mono">{n(l.billable)}</td>
                      <td className="r"><input className="p2p-num" inputMode="decimal" value={form.lines[l._id]?.qty ?? ""} onChange={(e) => setForm({ ...form, lines: { ...form.lines, [l._id]: { ...form.lines[l._id], qty: e.target.value } } })} /></td>
                      <td className="r"><input className="p2p-num" inputMode="decimal" value={form.lines[l._id]?.rate ?? ""} onChange={(e) => setForm({ ...form, lines: { ...form.lines, [l._id]: { ...form.lines[l._id], rate: e.target.value } } })} /><div className="p2p-muted">PO {inr(l.rate)}</div></td>
                      <td className="r"><input className="p2p-num" inputMode="decimal" value={form.lines[l._id]?.taxRate ?? ""} onChange={(e) => setForm({ ...form, lines: { ...form.lines, [l._id]: { ...form.lines[l._id], taxRate: e.target.value } } })} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="p2p-grid">
              <label className="p2p-field"><span>Freight (₹)</span><input inputMode="decimal" value={form.freight} onChange={(e) => setForm({ ...form, freight: e.target.value })} /></label>
              <label className="p2p-field"><span>Other charges (₹)</span><input inputMode="decimal" value={form.otherCharges} onChange={(e) => setForm({ ...form, otherCharges: e.target.value })} /></label>
              <label className="p2p-field"><span>Round-off (₹)</span><input inputMode="decimal" value={form.roundOff} onChange={(e) => setForm({ ...form, roundOff: e.target.value })} /></label>
            </div>

            {preview && (
              <div className={`p2p-result ${preview.status === "MATCHED" ? "p2p-result--ok" : "p2p-result--hold"}`} role="status">
                <strong>{preview.status === "MATCHED" ? "Matches the PO and the goods received." : "Does not match — it will go on hold for approval:"}</strong>
                {preview.duplicate && <div className="p2p-bad">This invoice number is already recorded ({preview.duplicate.number}).</div>}
                <ul>{preview.exceptions.map((e, i) => <li key={i}>{e.message}</li>)}</ul>
                <div className="p2p-muted">Lines {inr(preview.subTotal)} + GST {inr(preview.taxTotal)} + charges {inr(preview.freight + preview.otherCharges + preview.roundOff)} = {inr(preview.computedTotal)}; invoice says {inr(preview.invoiceTotal)}.</div>
                <table className="p2p-table p2p-journal">
                  <thead><tr><th>Proposed entry</th><th className="r">Debit</th><th className="r">Credit</th></tr></thead>
                  <tbody>{preview.posting.rows.map((r) => <tr key={r.account}><td>{r.account}</td><td className="r p2p-mono">{r.debit ? inr(r.debit) : ""}</td><td className="r p2p-mono">{r.credit ? inr(r.credit) : ""}</td></tr>)}</tbody>
                </table>
              </div>
            )}

            <div className="p2p-row">
              <button type="button" className="btn btn--ghost btn--sm" disabled={busy || !form.invoiceNo || !form.invoiceTotal} onClick={check}>Check match</button>
              <button type="button" className="btn btn--primary btn--sm" disabled={busy || !preview || preview.duplicate} onClick={record}>
                {preview?.status === "ON_HOLD" ? "Record and put on hold" : "Record match"}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setForm(null); setPreview(null); }}>Cancel</button>
            </div>
          </div>
        )}

        {msg && <div className={`p2p-msg p2p-msg--${msg.tone}`} role={msg.tone === "bad" ? "alert" : "status"}>{msg.text}</div>}

        {(list || []).length > 0 && (
          <ul className="p2p-list">
            {list.map((m) => (
              <li key={m._id} className="p2p-item">
                <div className="p2p-item__head">
                  <FileCheck2 size={15} /> <span className="p2p-mono">{m.number}</span>
                  <span>Invoice {m.invoiceNo} · {day(m.invoiceDate)} · {inr(m.invoiceTotal)}</span>
                  <Chip s={m.status} />
                </div>
                {m.exceptions?.length > 0 && m.status !== "CANCELLED" && <ul className="p2p-ex">{m.exceptions.map((e, i) => <li key={i}>{e.message}</li>)}</ul>}
                {m.approval?.at && <div className="p2p-muted">Approved by {m.approval.byName}: {m.approval.reason}</div>}
                {m.vendorBillNumber && <div className="p2p-muted">Vendor bill {m.vendorBillNumber}</div>}
                {m.cancelReason && <div className="p2p-muted">Cancelled: {m.cancelReason}</div>}
                <div className="p2p-row">
                  {m.status === "ON_HOLD" && mayApprove && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAction({ kind: "approve", match: m, text: "" })}>Approve hold</button>}
                  {m.vendorBill && <Link className="btn btn--sm" to={`/purchase/bills/${m.vendorBill}`}>Open vendor bill</Link>}
                  {!m.vendorBill && ["MATCHED","APPROVED"].includes(m.status) && can("purchase.create","accounts.create") &&
                    <Link className="btn btn-signal btn--sm" to={`/purchase/bills/new?po=${poId}&match=${m._id}`}>Create vendor bill</Link>}
                  {!m.vendorBill && ["MATCHED", "APPROVED"].includes(m.status) && mayBook && <button type="button" className="btn btn--ghost btn--sm" onClick={() => openBook(m)}>Link vendor bill</button>}
                  {!m.vendorBill && !["CANCELLED", "BOOKED"].includes(m.status) && mayApprove && <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAction({ kind: "cancel", match: m, text: "" })}><XCircle size={13} /> Cancel</button>}
                </div>
                {action?.match._id === m._id && (
                  <div className="p2p-box">
                    {action.kind === "book" ? (
                      <label className="p2p-field"><span>Vendor bill for {inr(m.invoiceTotal)}</span>
                        <select value={action.text} onChange={(e) => setAction({ ...action, text: e.target.value })}>
                          <option value="">{action.bills == null ? "Loading bills…" : "Choose the bill posted in accounts"}</option>
                          {(action.bills || []).map((b) => <option key={b._id} value={b._id}>{b.number} · {b.supplierBillNo || ""} · {inr(b.grandTotal)}</option>)}
                        </select>
                      </label>
                    ) : (
                      <label className="p2p-field"><span>{action.kind === "approve" ? "Why is the variance accepted?" : "Why cancel?"}</span>
                        <textarea rows={2} maxLength={500} value={action.text} onChange={(e) => setAction({ ...action, text: e.target.value })} />
                      </label>
                    )}
                    <div className="p2p-row">
                      <button type="button" className="btn btn--primary btn--sm" disabled={busy || (action.kind === "book" ? !action.text : action.text.trim().length < 5)}
                        onClick={async () => {
                          const url = `/procurement/invoice-matches/${m._id}/${action.kind === "book" ? "link-bill" : action.kind}`;
                          const out = await run(() => api.post(url, action.kind === "book" ? { vendorBillId: action.text } : { reason: action.text }), () => (action.kind === "book" ? "Booked." : action.kind === "approve" ? "Hold approved." : "Cancelled."));
                          if (out) setAction(null);
                        }}>
                        {action.kind === "book" ? "Link bill" : action.kind === "approve" ? "Approve" : "Cancel invoice match"}
                      </button>
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAction(null)}>Close</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/* ======================================================================== *
 * Incoming QC (on the Quality queue)
 * ======================================================================== */

export function IncomingInspectionQueue() {
  const { can } = useAuth();
  const mayDecide = can("quality.approve") || can("quality.update");
  const mayReturn = ["inventory.update", "inventory.create", "quality.update"].some((k) => can(k));
  const { data, error, reload } = useLoad("/procurement/inspections/queue");
  const [draft, setDraft] = useState({});      // grnLine → { acc, reason }
  const [remarks, setRemarks] = useState({});  // grn → text
  const [refs, setRefs] = useState({});        // inspection → text
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);

  const decide = async (g) => {
    setBusy(g._id); setMsg(null);
    try {
      const lines = g.lines.map((l) => {
        const d = draft[l._id] || {};
        const acc = d.acc === undefined || d.acc === "" ? Number(l.receivedQty) : Number(d.acc);
        return { grnLine: l._id, acceptedQty: acc, rejectedQty: Math.round((Number(l.receivedQty) - acc) * 1000) / 1000, rejectionReason: d.reason };
      });
      const res = await api.post(`/procurement/inspections/grn/${g._id}/decide`, { lines, remarks: remarks[g._id] });
      setMsg({ tone: "ok", text: `${g.number}: ${res?.data?.meta?.message || "decision recorded."}` });
      await reload();
    } catch (err) { setMsg({ tone: "bad", text: `${g.number}: ${errText(err)}` }); }
    finally { setBusy(null); }
  };
  const returned = async (i) => {
    setBusy(i._id); setMsg(null);
    try { await api.post(`/procurement/inspections/${i._id}/returned`, { reference: refs[i._id] }); await reload(); setMsg({ tone: "ok", text: `${i.grnNumber}: return recorded.` }); }
    catch (err) { setMsg({ tone: "bad", text: errText(err) }); }
    finally { setBusy(null); }
  };

  return (
    <section className="card p2p-card">
      <div className="card__head p2p-head"><h2><ClipboardCheck size={16} /> Incoming material — inspection</h2><span className="p2p-muted">{data?.pending?.length || 0} waiting</span></div>
      <div className="card__body">
        {error && <div className="p2p-msg p2p-msg--bad">{error}</div>}
        {msg && <div className={`p2p-msg p2p-msg--${msg.tone}`} role="status">{msg.text}</div>}
        {data && !data.pending.length && <p className="p2p-muted">No received material is waiting for inspection.</p>}
        {data?.pending.map((g) => (
          <div key={g._id} className="p2p-item">
            <div className="p2p-item__head">
              <span className="p2p-mono">{g.number}</span><span>{g.supplier?.name}</span><span className="p2p-muted">PO {g.purchaseOrder?.number} · {g.vehicleNumber} · waiting {g.waitingHours} h</span>
            </div>
            <table className="p2p-table">
              <thead><tr><th>Item</th><th className="r">Counted</th><th className="r">Accept</th><th className="r">Reject</th><th>Rejection reason</th></tr></thead>
              <tbody>
                {g.lines.map((l) => {
                  const d = draft[l._id] || {};
                  const acc = d.acc === undefined || d.acc === "" ? Number(l.receivedQty) : Number(d.acc);
                  const rej = Math.round((Number(l.receivedQty) - acc) * 1000) / 1000;
                  return (
                    <tr key={l._id}>
                      <td><ItemCell item={l.item} />{l.batchNo && <div className="p2p-muted">Batch {l.batchNo}</div>}</td>
                      <td className="r p2p-mono">{n(l.receivedQty)}</td>
                      <td className="r"><input className="p2p-num" inputMode="decimal" disabled={!mayDecide} value={d.acc ?? String(l.receivedQty)} onChange={(e) => setDraft({ ...draft, [l._id]: { ...d, acc: e.target.value } })} /></td>
                      <td className={`r p2p-mono ${rej > 0 ? "p2p-bad" : ""}`}>{rej < 0 ? "too many" : n(rej)}</td>
                      <td><input disabled={!mayDecide || rej <= 0} maxLength={300} value={d.reason || ""} onChange={(e) => setDraft({ ...draft, [l._id]: { ...d, reason: e.target.value } })} placeholder={rej > 0 ? "Required" : ""} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {mayDecide && (
              <div className="p2p-row">
                <input className="p2p-grow" maxLength={1000} placeholder="Inspection remarks (optional)" value={remarks[g._id] || ""} onChange={(e) => setRemarks({ ...remarks, [g._id]: e.target.value })} />
                <button type="button" className="btn btn--primary btn--sm" disabled={busy === g._id} onClick={() => decide(g)}>Record decision</button>
              </div>
            )}
          </div>
        ))}

        {data?.toReturn?.length > 0 && (
          <>
            <h3 className="p2p-sub">Rejected — to go back to the supplier</h3>
            {data.toReturn.map((i) => (
              <div key={i._id} className="p2p-item">
                <div className="p2p-item__head"><span className="p2p-mono">{i.grnNumber}</span><span>{i.supplier?.name}</span><span className="p2p-muted">rejected {n(i.lines.reduce((s, l) => s + l.rejectedQty, 0))} on {day(i.inspectedAt)}</span></div>
                <div className="p2p-muted">{i.lines.filter((l) => l.rejectedQty > 0).map((l) => l.rejectionReason).join("; ")}</div>
                {mayReturn && (
                  <div className="p2p-row">
                    <input maxLength={120} placeholder="Gate pass / return challan no." value={refs[i._id] || ""} onChange={(e) => setRefs({ ...refs, [i._id]: e.target.value })} />
                    <button type="button" className="btn btn--ghost btn--sm" disabled={busy === i._id || (refs[i._id] || "").trim().length < 2} onClick={() => returned(i)}>Mark returned</button>
                  </div>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}

export default { PoReceiptPosition, PoInvoiceMatching, IncomingInspectionQueue };
