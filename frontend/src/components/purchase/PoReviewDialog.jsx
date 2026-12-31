import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, ShieldCheck } from "lucide-react";
import PoTermsPicker from "./PoTermsPicker.jsx";
import { Modal, Field, TextInput, TextArea, fmtMoney, fmtNum } from "../primitives.jsx";
import { P2P, errText, r2, r3 } from "../../pages/purchase/p2p.js";
import "../../styles/procurement.css";

/**
 * Review & Confirm purchase order (round 111) — shown before any purchase order is created: from a
 * requisition, from an award (whole or by line), or on New purchase order.
 *
 * `drafts` are the server's own previews of the order(s) about to be raised (nothing saved, no number
 * taken): supplier, store, every line with item code, description, unit, quantity, rate, discount and
 * GST from the Item Master, freight, payment terms (fetched from the supplier, in words and days),
 * delivery terms and the totals. The buyer corrects what is wrong — quantity (never above what is
 * open on the requisition), rate, discount, freight, terms, date — and the totals are worked out
 * again by the server as they type. GST is not typed here: it comes from the Item Master.
 *
 * onConfirm(edited) receives, per draft, { key, header, lines: [{ index, quantity, rate, discountPct }] };
 * the caller creates the order(s) with them, and the server checks everything again.
 */
const dayText = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

function initial(draft) {
  const po = draft.po;
  return {
    header: {
      termsChoice: { termsTemplate: po.termsTemplate, termsVersion: po.termsVersion },
      paymentTerms: po.paymentTerms || "",
      paymentTermDays: po.paymentTermDays ?? "",
      deliveryTerms: po.deliveryTerms || "",
      freight: po.freight ? String(po.freight) : "",
      expectedDate: dayText(po.expectedDate),
      remarks: po.remarks || "",
    },
    lines: po.lines.map((l) => ({ quantity: String(l.quantity ?? ""), rate: Number(l.rate) > 0 ? String(l.rate) : "", discountPct: Number(l.discountPct) ? String(l.discountPct) : "" })),
  };
}

function problemsOf(draft, st) {
  const out = [];
  draft.po.lines.forEach((l, i) => {
    const e = st.lines[i];
    const name = l.sku || l.description || `Line ${i + 1}`;
    const q = Number(e.quantity);
    if (!(q > 0)) out.push(`${name}: quantity must be above zero.`);
    if (!(Number(e.rate) > 0)) out.push(`${name}: enter the rate.`);
    const d = e.discountPct === "" ? 0 : Number(e.discountPct);
    if (!(d >= 0 && d <= 100)) out.push(`${name}: discount is 0–100%.`);
  });
  const days = st.header.paymentTermDays;
  if (String(days).trim() !== "" && (!Number.isInteger(Number(days)) || Number(days) < 0 || Number(days) > 365)) out.push("Payment days: a whole number from 0 to 365.");
  if (st.header.freight !== "" && !(Number(st.header.freight) >= 0)) out.push("Freight must be zero or more.");
  return out;
}

export default function PoReviewDialog({ open, drafts = [], onClose, onConfirm, busy = false, error = null, confirmLabel, allowSubmit = false }) {
  const [state, setState] = useState([]);
  const [totals, setTotals] = useState({});
  const [calcErr, setCalcErr] = useState({});
  const timers = useRef({});
  const versions=useRef({});
  const [calculating,setCalculating]=useState({});

  useEffect(() => { Object.values(timers.current).forEach(clearTimeout);versions.current={};if (open) { setState(drafts.map(initial)); setTotals({}); setCalcErr({});setCalculating({}); } }, [open, drafts]);

  /* The server recalculates tax and totals for a draft as it is edited. */
  const recalc = (i, st) => {
    const d = drafts[i];
    if (!d || !st) return;
    clearTimeout(timers.current[i]);
    const token=Symbol();versions.current[i]=token;
    setCalculating(c=>({...c,[i]:true}));setCalcErr(c=>({...c,[i]:null}));
    timers.current[i] = setTimeout(() => {
      /* An authorised GST override on the order travels with the line (the reason was given on the order). */
      const lines = d.po.lines.map((l, k) => ({ item: l.item, quantity: Number(st.lines[k].quantity) || 0, rate: Number(st.lines[k].rate) || 0, discountPct: Number(st.lines[k].discountPct) || 0, ...(l.taxSource === "OVERRIDE" ? { taxOverride: { rate: l.taxRate, reason: l.taxOverrideReason } } : {}) }));
      if (lines.some((l) => !(l.quantity > 0))) {if(versions.current[i]===token)setCalculating(c=>({...c,[i]:false}));return;}
      P2P.taxPreview({ supplier: d.po.supplier._id, warehouse: d.po.warehouse?._id || undefined, freight: Number(st.header.freight) || 0, lines })
        .then((r) => { if(versions.current[i]!==token)return;setTotals((t) => ({ ...t, [i]: r.data })); setCalcErr((e) => ({ ...e, [i]: null })); })
        .catch((e) => {if(versions.current[i]===token)setCalcErr((x) => ({ ...x, [i]: errText(e) }));})
        .finally(()=>{if(versions.current[i]===token)setCalculating(c=>({...c,[i]:false}));});
    }, 300);
  };
  useEffect(() => () => Object.values(timers.current).forEach(clearTimeout), []);

  const setHeader = (i, k, v) => setState((s) => { const n = s.map((x, j) => (j === i ? { ...x, header: { ...x.header, [k]: v } } : x)); if (k === "freight") recalc(i, n[i]); return n; });
  const setLine = (i, k, f, v) => setState((s) => { const n = s.map((x, j) => (j === i ? { ...x, lines: x.lines.map((l, m) => (m === k ? { ...l, [f]: v } : l)) } : x)); recalc(i, n[i]); return n; });

  const problems = useMemo(() => drafts.map((d, i) => (state[i] ? problemsOf(d, state[i]) : [])), [drafts, state]);
  const allOk = state.length === drafts.length && problems.every((p) => !p.length) && !Object.values(calculating).some(Boolean) && !Object.values(calcErr).some(Boolean);

  const confirm = (submit = false) => onConfirm(drafts.map((d, i) => ({
    key: d.key,
    header: {
      ...state[i].header.termsChoice,
      paymentTerms: state[i].header.paymentTerms.trim(),
      paymentTermDays: String(state[i].header.paymentTermDays).trim() ? Number(state[i].header.paymentTermDays) : null,
      deliveryTerms: state[i].header.deliveryTerms.trim(),
      freight: Number(state[i].header.freight) || 0,
      expectedDate: state[i].header.expectedDate || undefined,
      remarks: state[i].header.remarks.trim() || undefined,
    },
    lines: d.po.lines.map((l, k) => ({ index: k, quantity: r3(state[i].lines[k].quantity), rate: r2(state[i].lines[k].rate), discountPct: Number(state[i].lines[k].discountPct) || 0 })),
  })),submit);

  const many = drafts.length > 1;
  return (
    <Modal open={open} onClose={busy ? undefined : onClose} width={1180}
      title={many ? `Review & confirm — ${drafts.length} purchase orders` : "Review & confirm purchase order"}
      footer={<>
        <button className="btn" onClick={onClose} disabled={busy}>Back</button>
        <button className="btn btn-signal" disabled={busy || !allOk} onClick={()=>confirm(false)}>
          <ShieldCheck size={14} /> {busy ? "Creating…" : confirmLabel || (many ? `Confirm and create ${drafts.length} orders` : "Confirm and create order")}
        </button>
        {allowSubmit && <button className="btn btn-signal" disabled={busy||!allOk} onClick={()=>confirm(true)}>Create & submit for approval</button>}
      </>}>
      {Object.values(calculating).some(Boolean)&&<p className="muted" role="status">Recalculating GST and totals…</p>}
      <p className="muted por-intro">Check every figure before the order is created — it is raised as a draft for approval as usual. Adjust quantity (including increasing above the requisition), rate, discount, freight or terms here; GST comes from the Item Master.</p>
      {drafts.map((d, i) => {
        const st = state[i];
        if (!st) return null;
        const t = totals[i] || d.po;
        const tl = (k) => (totals[i]?.lines?.[k]) || d.po.lines[k];
        const sp = d.po.supplier;
        const intra = (t.supplyType || d.po.supplyType) === "INTRA";
        return (
          <section key={d.key} className="por-order" aria-label={`Order ${i + 1}: ${sp.name}`}>
            <header className="por-head">
              <div>
                {many && <span className="por-count">Order {i + 1} of {drafts.length}</span>}
                <h3>{sp.name} <span className="muted mono">{sp.code}</span></h3>
                <div className="muted por-meta">
                  {sp.gstin ? `GSTIN ${sp.gstin}` : "No GSTIN"}{sp.stateCode ? ` · state ${sp.stateCode}` : ""}
                  {d.po.warehouse ? ` · deliver to ${d.po.warehouse.code} — ${d.po.warehouse.name}` : ""}
                  {d.subtitle ? ` · ${d.subtitle}` : ""}
                </div>
              </div>
              <div className="por-total"><span className="muted">Total</span><b>{fmtMoney(t.grandTotal)}</b></div>
            </header>

            <div className="table-wrap">
              <table className="grid-table por-lines">
                <thead><tr>
                  <th>Item code</th><th>Description</th><th>UOM</th><th className="right">Quantity</th><th className="right">Rate</th>
                  <th className="right">Disc. %</th><th className="right">GST</th><th className="right">Taxable</th><th className="right">GST amt</th><th className="right">Total</th>
                </tr></thead>
                <tbody>{d.po.lines.map((l, k) => {
                  const e = st.lines[k];
                  const single = !l.allocations?.length || l.allocations.length === 1;
                  const reqOpen = l.requestedOpen ?? l.maxQuantity;
                  const qtyNum = Number(e.quantity);
                  const invalidQty = !(qtyNum > 0);
                  const over = reqOpen != null && qtyNum > reqOpen + 1e-9;
                  const extraQty = over ? r3(qtyNum - reqOpen) : 0;
                  return (
                    <tr key={`${l.item}-${k}`}>
                      <td className="mono" data-label="Item code">{l.sku || "—"}</td>
                      <td data-label="Description">{l.description || l.name || "—"}
                        {l.allocations?.length > 0 && <div className="muted cr-small">{l.allocations.map((a) => `${a.materialRequestNumber} × ${fmtNum(a.quantity)}`).join(", ")}</div>}
                      </td>
                      <td data-label="UOM">{l.uomCode || "—"}</td>
                      <td className="right" data-label="Quantity">
                        <input className={`input por-num${invalidQty ? " is-invalid" : ""}`} inputMode="decimal" aria-label={`Quantity — ${l.sku || l.description}`} value={e.quantity}
                          disabled={!single} title={single ? undefined : "Several requisition lines make this line — change them on the requisition"} onChange={(ev) => setLine(i, k, "quantity", ev.target.value)} />
                        {reqOpen != null && <div className={`cr-small ${over ? "por-over" : "muted"}`}>PR open {fmtNum(reqOpen)}{over ? ` · +${fmtNum(extraQty)} extra` : ""}</div>}
                      </td>
                      <td className="right" data-label="Rate"><input className={`input por-num${Number(e.rate) > 0 ? "" : " is-invalid"}`} inputMode="decimal" aria-label={`Rate — ${l.sku || l.description}`} value={e.rate} onChange={(ev) => setLine(i, k, "rate", ev.target.value)} /></td>
                      <td className="right" data-label="Disc. %"><input className="input por-num por-num--sm" inputMode="decimal" aria-label={`Discount % — ${l.sku || l.description}`} value={e.discountPct} onChange={(ev) => setLine(i, k, "discountPct", ev.target.value)} /></td>
                      <td className="right cell-num" data-label="GST">{tl(k).taxRate != null ? `${tl(k).taxRate}%` : "—"}{l.taxSource === "OVERRIDE" ? <div className="muted cr-small">overridden</div> : null}{l.hsnSac ? <div className="muted cr-small">HSN {l.hsnSac}</div> : null}</td>
                      <td className="right cell-num" data-label="Taxable">{fmtMoney(tl(k).taxableValue)}</td>
                      <td className="right cell-num" data-label="GST amt">{fmtMoney(tl(k).taxAmount)}</td>
                      <td className="right cell-num" data-label="Total"><b>{fmtMoney(tl(k).lineTotal)}</b></td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>

            <div className="por-grid">
              <div className="por-fields">
                <Field label="Payment terms" hint={sp.paymentTerms ? `Supplier: ${sp.paymentTerms}` : "Not set on the supplier"}>
                  <TextInput aria-label="Payment terms" value={st.header.paymentTerms} onChange={(ev) => setHeader(i, "paymentTerms", ev.target.value)} placeholder="e.g. 45 days from invoice" />
                </Field>
                <Field label="Payment days (optional)" hint={sp.paymentTermDays != null ? `Supplier: ${sp.paymentTermDays} days` : undefined}>
                  <TextInput aria-label="Payment days" inputMode="numeric" value={st.header.paymentTermDays} onChange={(ev) => setHeader(i, "paymentTermDays", ev.target.value)} />
                </Field>
                <Field label="Delivery terms"><TextInput aria-label="Delivery terms" value={st.header.deliveryTerms} onChange={(ev) => setHeader(i, "deliveryTerms", ev.target.value)} placeholder="e.g. FOR our works, door delivery" /></Field>
                <Field label="Freight (₹)"><TextInput aria-label="Freight" inputMode="decimal" value={st.header.freight} onChange={(ev) => setHeader(i, "freight", ev.target.value)} /></Field>
                <Field label="Expected delivery"><TextInput aria-label="Expected delivery" type="date" value={st.header.expectedDate} onChange={(ev) => setHeader(i, "expectedDate", ev.target.value)} /></Field>
              </div>
              <dl className="por-sum">
                <dt>Sub-total</dt><dd>{fmtMoney(t.subTotal)}</dd>
                {Number(t.discountTotal) > 0 && <><dt>Discount</dt><dd>− {fmtMoney(t.discountTotal)}</dd></>}
                {intra ? <><dt>CGST</dt><dd>{fmtMoney(t.cgstTotal)}</dd><dt>SGST</dt><dd>{fmtMoney(t.sgstTotal)}</dd></> : <><dt>IGST</dt><dd>{fmtMoney(t.igstTotal)}</dd></>}
                <dt>Freight</dt><dd>{fmtMoney(Number(st.header.freight) || 0)}</dd>
                {Number(t.roundOff) ? <><dt>Round off</dt><dd>{fmtMoney(t.roundOff)}</dd></> : null}
                <dt className="por-grand">Total</dt><dd className="por-grand">{fmtMoney(t.grandTotal)}</dd>
              </dl>
            </div>
            <PoTermsPicker value={st.header.termsChoice} onChange={(v) => setHeader(i, "termsChoice", v)} />
            <Field label="Remarks (on the order in the ERP, not printed)"><TextArea rows={2} value={st.header.remarks} onChange={(ev) => setHeader(i, "remarks", ev.target.value)} /></Field>
            {(d.po.warnings || []).length > 0 && problems[i].some((p) => /enter the rate/.test(p)) && <p className="por-note"><CircleAlert size={14} /> Some lines have no rate yet (no quotation or past purchase) — enter them.</p>}
            {calcErr[i] && <p className="por-err" role="alert"><CircleAlert size={14} /> {calcErr[i]}</p>}
            {problems[i].length > 0 && <ul className="por-problems" role="status">{problems[i].map((p) => <li key={p}>{p}</li>)}</ul>}
          </section>
        );
      })}
      {error && <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error}</div>}
    </Modal>
  );
}
