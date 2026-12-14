import { useMemo, useState } from "react";
import { CheckCircle2, CircleAlert, FileSpreadsheet, Info, Upload, X } from "lucide-react";
import { api, UPLOAD_TIMEOUT_MS } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import { Drawer, Modal, Skeleton, fmtNum } from "./primitives.jsx";
import { discountInput, lineValue, repriceTotals, inr } from "../lib/boqOrderPricing.js";

/**
 * The money side of a panel order (round 118), opened from the panels board:
 *
 *   RepriceDrawer      the customer's price list read against the order — per line the rate it has,
 *                      the rate the list gives, the discount — and applied the normal way: a draft
 *                      is edited, a confirmed order amended (numbered, with its reason, back to
 *                      Design). Nothing changes until "Apply".
 *   RequisitionsModal  the order's purchase requisitions in one act — one per open work order, for
 *                      what its BOM is short of; sent to the purchase desk at once or kept as drafts.
 */
const msg = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong.";
const HOW = { SHEET: "By sheet", EXACT: "By name", CLOSE: "Close name" };

export function RepriceDrawer({ open, onClose, orderId, order, onDone }) {
  const toast = useToast();
  const [file, setFile] = useState(null);
  const [pv, setPv] = useState(null);
  const [edits, setEdits] = useState({});
  const [discount, setDiscount] = useState("");
  const [reason, setReason] = useState("");
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState(null);
  const reset = () => { setFile(null); setPv(null); setEdits({}); setDiscount(""); setReason(""); setRef(""); setErr(null); };
  const close = () => { reset(); onClose(); };

  const read = async (f) => {
    setFile(f); setPv(null); setErr(null); setBusy("read"); setEdits({});
    try {
      const fd = new FormData(); fd.append("file", f);
      const res = await api.post(`/panel-orders/orders/${orderId}/prices/preview`, fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      setPv(out);
      const d = out.priceList?.discount?.percent;
      setDiscount(d != null ? String(d) : "");
    } catch (e) { setErr(msg(e)); }
    finally { setBusy(""); }
  };

  const disc = discountInput(discount);
  const rows = useMemo(() => (pv?.rows || []).map((r) => ({
    ...r,
    proposed: { rate: r.listed ? r.listed.rate : r.current.rate, discountPercent: Number.isFinite(disc) && disc != null ? disc : r.current.discountPercent },
  })), [pv, disc]);
  const totals = repriceTotals(rows, edits, null);
  const amend = pv?.mode === "AMEND";
  const send = rows.map((r) => {
    const typed = edits[String(r.lineId)]?.rate;
    const rate = typed != null && typed !== "" ? Number(String(typed).replace(/,/g, "")) : r.proposed.rate;
    const changed = Math.abs(rate - r.current.rate) > 0.004 || Math.abs(r.proposed.discountPercent - r.current.discountPercent) > 1e-9;
    return { lineId: r.lineId, rate, changed, bad: !Number.isFinite(rate) || rate < 0 };
  }).filter((x) => x.changed);
  const problems = [
    ...(Number.isNaN(disc) ? ["The discount is a percentage from 0 to 100."] : []),
    ...(send.some((x) => x.bad) ? ["A rate is not a number."] : []),
    ...(amend && reason.trim().length < 10 ? ["Say why the order is amended (at least 10 characters)."] : []),
    ...(!send.length && pv ? ["Nothing changes — every line already has these prices."] : []),
  ];

  const apply = async () => {
    if (problems.length) { toast.error(problems[0]); return; }
    setBusy("apply"); setErr(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("data", JSON.stringify({ lines: send.map(({ lineId, rate }) => ({ lineId, rate })), discountPercent: disc, updatedAt: pv.order.updatedAt, reason: amend ? reason.trim() : undefined, customerReference: ref.trim() || undefined }));
      const res = await api.post(`/panel-orders/orders/${orderId}/prices`, fd, { headers: { "Content-Type": "multipart/form-data" }, timeout: UPLOAD_TIMEOUT_MS });
      const out = res.data?.data ?? res.data;
      toast.success(`${out.changed} line(s) re-priced${out.amendment ? ` — amendment ${out.amendment.number}` : ""}. Order value ${inr(out.order.grandTotal)} with GST.`);
      reset(); onDone?.();
    } catch (e) { setErr(msg(e)); toast.error(msg(e)); }
    finally { setBusy(""); }
  };

  return (
    <Drawer open={open} onClose={close} width="min(1080px, 100vw)" title={`Prices of ${order?.number || "the order"}`} subtitle="From the customer's price list"
      footer={pv && pv.mode ? (
        <div className="apl" style={{ display: "flex", gap: 10, alignItems: "center", width: "100%", flexWrap: "wrap", padding: 0 }}>
          <span className="apl-num" style={{ fontSize: 14 }}>Before GST: {inr(totals.before)} → <b>{inr(totals.after)}</b> <span className={totals.delta >= 0 ? "apl-muted" : ""}>({totals.delta >= 0 ? "+" : "−"}{inr(Math.abs(totals.delta))})</span> · {send.length} line(s) change</span>
          <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
            <button type="button" className="apl-btn apl-btn--gray" onClick={close}>Cancel</button>
            <button type="button" className="apl-btn apl-btn--primary" disabled={!!busy || problems.length > 0} onClick={apply}>{busy === "apply" ? "Applying…" : amend ? "Amend the order" : "Apply to the draft"}</button>
          </span>
        </div>
      ) : null}>
      <div className="apl">
        <label className={`apl-drop${file ? " apl-drop--filled" : ""}`} style={{ marginBottom: 14 }}>
          <span className="apl-drop__icon">{file ? <FileSpreadsheet size={22} /> : <Upload size={22} />}</span>
          <span className="apl-drop__text">
            <span className="apl-tag">Customer price list</span>
            <b>{file ? file.name : "Choose the price list (.xlsx)"}</b>
            <span>{pv ? `"${pv.priceList.sheet}" · ${pv.priceList.matched} of ${pv.rows.length} lines matched` : "Description · Rate each · Qty · Amount — the customer's price schedule"}</span>
          </span>
          <input type="file" accept=".xlsx,.xls,.xlsm" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) read(f); }} aria-label="Price list" />
        </label>
        {busy === "read" && <Skeleton height={120} />}
        {err && <div className="apl-banner apl-banner--bad" role="alert"><CircleAlert size={16} /><div>{err}</div></div>}
        {pv && !pv.mode && <div className="apl-banner apl-banner--bad"><CircleAlert size={16} /><div>{pv.blocker}</div></div>}
        {pv && pv.mode && (
          <>
            <div className={`apl-banner ${amend ? "apl-banner--warn" : "apl-banner--info"}`}>
              <Info size={16} />
              <div>{amend
                ? <><b>{pv.order.number} is confirmed</b> — the new prices go in as a numbered amendment with your reason, and the order goes back to Design for technical review before it is costed.</>
                : <><b>{pv.order.number} is a draft</b> — the lines are edited, as on the sales order screen.</>}</div>
            </div>
            {(pv.priceList.warnings.length > 0 || pv.unmatched.length > 0) && (
              <div className="apl-banner apl-banner--warn"><CircleAlert size={16} />
                <div><b>Check</b><ul>
                  {pv.priceList.warnings.map((w, i) => <li key={i}>{w.message}</li>)}
                  {pv.unmatched.length > 0 && <li>Not on this order: {pv.unmatched.map((e) => e.name).join(", ")}.</li>}
                  {pv.rows.filter((r) => r.qtyNote).map((r) => <li key={r.lineId}>{r.lineNo}. {r.description}: {r.qtyNote}</li>)}
                </ul></div>
              </div>
            )}
            <div className="apl-grid-form" style={{ marginBottom: 14 }}>
              <label className="apl-field"><span>Discount on every line (%)</span>
                <input className="input apl-input--num" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="Keep each line's" />
                {pv.priceList.discount && <small>Price list: {pv.priceList.discount.printedPercent != null ? `printed ${pv.priceList.discount.printedPercent}%, ` : ""}amount = {Number(pv.priceList.discount.percent).toFixed(4)}%</small>}
              </label>
              {amend && <label className="apl-field" style={{ gridColumn: "span 2" }}><span>Why (kept with the amendment)</span><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Prices as per customer PO price schedule" /></label>}
              {amend && <label className="apl-field"><span>Customer PO amendment ref.</span><input className="input" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Optional" /></label>}
            </div>
            <div className="apl-card" style={{ marginBottom: 0 }}>
              <div className="apl-table-wrap" style={{ maxHeight: "52vh", overflowY: "auto" }}>
                <table className="apl-table">
                  <thead><tr><th>#</th><th>Line</th><th className="right">Qty</th><th className="right">Now (₹ each)</th><th>Price list</th><th className="right">New (₹ each)</th><th className="right">Value now → new</th></tr></thead>
                  <tbody>
                    {rows.map((r) => {
                      const typed = edits[String(r.lineId)]?.rate;
                      const rate = typed != null && typed !== "" ? Number(String(typed).replace(/,/g, "")) : r.proposed.rate;
                      const after = lineValue(rate, r.quantity, r.proposed.discountPercent);
                      const changed = Math.abs(rate - r.current.rate) > 0.004 || Math.abs(r.proposed.discountPercent - r.current.discountPercent) > 1e-9;
                      return (
                        <tr key={r.lineId} className={changed ? "apl-open" : undefined}>
                          <td className="apl-muted">{r.lineNo}</td>
                          <td><span className="apl-name" style={{ minWidth: 180 }}><b>{r.description}</b>{r.sheet && <small>Sheet {r.sheet}</small>}</span></td>
                          <td className="right apl-num">{fmtNum(r.quantity, 0)}</td>
                          <td className="right apl-num">{r.current.rate ? fmtNum(r.current.rate, 2) : <span className="apl-faint">No rate</span>}{r.current.discountPercent ? <small className="apl-muted" style={{ display: "block" }}>−{fmtNum(r.current.discountPercent, 4)}%</small> : null}</td>
                          <td>{r.listed
                            ? <span className="apl-name" style={{ minWidth: 0 }}><span className="apl-num">{fmtNum(r.listed.rate, 2)}</span><small>Row {r.listed.row} · <span className={`apl-badge apl-badge--${r.listed.how === "CLOSE" ? "warn" : "good"}`}>{HOW[r.listed.how]}</span>{r.listed.excluded ? <> · <span className="apl-badge apl-badge--bad">{r.listed.status || "removed"}</span></> : null}</small></span>
                            : <span className="apl-faint">Not on the list</span>}</td>
                          <td className="right"><input className="apl-input apl-input--sm apl-input--num" style={{ width: 140 }} inputMode="decimal" value={typed ?? String(r.proposed.rate || "")} placeholder="No rate"
                            onChange={(e) => setEdits((cur) => ({ ...cur, [String(r.lineId)]: { rate: e.target.value } }))} aria-label={`New rate of ${r.description}`} /></td>
                          <td className="right apl-num">{fmtNum(r.current.value, 0)} → <b>{fmtNum(after, 0)}</b></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>
    </Drawer>
  );
}

const OUTCOME = {
  SENT: { label: "Sent to purchase", tone: "good" },
  DRAFT: { label: "Raised as draft", tone: "info" },
  NOTHING_SHORT: { label: "Nothing short", tone: "neutral" },
  NOT_RAISED: { label: "Not raised", tone: "warn" },
};

export function RequisitionsModal({ open, onClose, orderId, order, lineIds = [], rows = [], onDone }) {
  const toast = useToast();
  const [sendNow, setSendNow] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState(null);
  const scope = lineIds.length ? rows.filter((r) => lineIds.map(String).includes(String(r.lineId))) : rows;
  const wos = scope.flatMap((r) => r.workOrders.filter((w) => !["CANCELLED", "CLOSED", "COMPLETED"].includes(w.status)));
  const close = () => { setOut(null); setNote(""); onClose(); };

  const raise = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/panel-orders/orders/${orderId}/requisitions`, { lineIds: lineIds.length ? lineIds : undefined, send: sendNow, note: note.trim() || undefined }, { timeout: 600000 });
      const r = res.data?.data ?? res.data;
      setOut(r);
      toast.success(`${r.summary.raised} purchase requisition(s) raised${r.summary.sent ? `, ${r.summary.sent} sent to purchase` : ""}${r.summary.nothingShort ? ` · ${r.summary.nothingShort} work order(s) not short` : ""}`);
      onDone?.();
    } catch (e) { toast.error(msg(e)); }
    finally { setBusy(false); }
  };

  return (
    <Modal open={open} onClose={close} width={620} title={`Purchase requisitions — ${order?.number || ""}`}
      footer={out
        ? <button type="button" className="apl-btn apl-btn--primary" onClick={close}>Done</button>
        : <>
          <button type="button" className="apl-btn apl-btn--gray" onClick={close}>Cancel</button>
          <button type="button" className="apl-btn apl-btn--primary" disabled={busy || !wos.length} onClick={raise}>{busy ? "Raising…" : `Raise for ${wos.length} work order(s)`}</button>
        </>}>
      <div className="apl">
        {!out ? (
          <>
            <ul className="apl-list">
              <li className="info"><Info size={16} /><span>{lineIds.length ? `${scope.length} selected line(s)` : "Every panel line"} — {wos.length} open work order(s). Each gets one requisition for what its BOM is short of, after free stock and open requisitions; a work order with nothing short gets none. Safe to repeat.</span></li>
              {!wos.length && <li className="warn"><CircleAlert size={16} /><span>No open work order {lineIds.length ? "on these lines" : "on this order"} — open the work orders first.</span></li>}
            </ul>
            <label className="apl-toggle" style={{ margin: "12px 0" }}><input type="checkbox" checked={sendNow} onChange={(e) => setSendNow(e.target.checked)} /> Send each to the purchase desk now</label>
            <label className="apl-field"><span>Note to purchase (optional)</span><textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} rows={2} /></label>
          </>
        ) : (
          <>
            <div className="apl-stats" style={{ marginBottom: 10 }}>
              <div className="apl-stat apl-stat--good"><span>Raised</span><b>{out.summary.raised}</b><small>{out.summary.sent} sent · {out.summary.drafts} draft</small></div>
              <div className="apl-stat"><span>Nothing short</span><b>{out.summary.nothingShort}</b></div>
              <div className={`apl-stat${out.summary.notRaised ? " apl-stat--warn" : ""}`}><span>Not raised</span><b>{out.summary.notRaised}</b></div>
            </div>
            <ul className="apl-results">
              {out.results.map((r, i) => (
                <li key={i}>
                  <span className={`apl-badge apl-badge--${OUTCOME[r.outcome]?.tone || "neutral"}`}>{r.outcome === "SENT" || r.outcome === "DRAFT" ? <CheckCircle2 size={12} /> : r.outcome === "NOT_RAISED" ? <X size={12} /> : null}{OUTCOME[r.outcome]?.label || r.outcome}</span>
                  <span><b>{r.workOrder?.number || "Work order"}</b>{r.lineNo ? ` · line ${r.lineNo}` : ""}{r.requisition?.number ? ` → ${r.requisition.number}` : ""}{r.reason ? <span className="apl-muted"> — {r.reason}</span> : null}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Modal>
  );
}
