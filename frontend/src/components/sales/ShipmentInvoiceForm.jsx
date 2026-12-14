import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CircleAlert, Clock, Truck, Send, Save, Check } from "lucide-react";
import { get, patch, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { Drawer, Field, TextInput, TextArea, StatusPill, TableSkeleton, fmtDate, fmtDateTime, fmtMoney } from "../primitives.jsx";
import ItemCell from "../ItemCell.jsx";
import InvoiceShipToFields from "./InvoiceShipToFields.jsx";
import "../../styles/shipment-invoice.css";

/**
 * The sales invoice of a dispatch plan (rounds 107–108).
 *
 * Dispatch created the shipment; the invoice was generated with it and is attached to the shipment
 * number. Accounts completes it — the customer's PO, place of supply, and what the invoice carries
 * about the dispatch (mode, transporter, vehicle, driver, LR, e-way bill, freight) — and posts it.
 * Then Dispatch packs and clears the shipment, which issues the challan for the gate. The vehicle,
 * LR and e-way bill can still be added after posting, until the vehicle leaves. Quantities are the
 * plan's, rates and GST the order's; neither is typed here.
 *
 * Less typing (round 109): a new invoice starts with the transporter, its ID, freight terms and
 * destination of this customer's last shipment (said so above the form); the transporter field
 * suggests the ones used before and fills their ID.
 *
 *   <ShipmentInvoiceForm id={invoiceId} onClose onPosted={(out) => …} />
 */
const MODES = [["TRANSPORTER", "Transporter"], ["OWN_VEHICLE", "Own vehicle"], ["CUSTOMER_PICKUP", "Customer pickup"]];
const FREIGHT = [["", "—"], ["PAID", "Paid"], ["TO_PAY", "To pay"], ["INCLUDED", "Included in price"]];
const TRANSPORT = ["mode", "transporter", "transporterGstin", "vehicleNumber", "driverName", "driverPhone", "lrNumber", "lrDate", "ewayBillNumber", "ewayBillDate", "ewayExemptReason", "freightCost", "freightTerms", "destination"];
const KEYS = [...TRANSPORT, "customerPoNumber", "customerPoDate", "placeOfSupplyCode", "remarks", "shipToAddress", "shipToStateCode", "shipToPincode"];
const local = (d) => (d ? new Date(new Date(d).getTime() - new Date(d).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "");
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

function formOf(details = {}) {
  return {
    mode: details.mode || "TRANSPORTER", transporter: details.transporter || "", transporterGstin: details.transporterGstin || "",
    vehicleNumber: details.vehicleNumber || "", driverName: details.driverName || "", driverPhone: details.driverPhone || "",
    lrNumber: details.lrNumber || "", lrDate: local(details.lrDate), ewayBillNumber: details.ewayBillNumber || "", ewayBillDate: day(details.ewayBillDate),
    ewayExemptReason: details.ewayExemptReason || "", freightCost: details.freightCost ?? "", freightTerms: details.freightTerms || "",
    destination: details.destination || "", customerPoNumber: details.customerPoNumber || "", customerPoDate: day(details.customerPoDate),
    placeOfSupplyCode: details.placeOfSupplyCode || "", remarks: details.remarks || "",
    shipToAddress: details.shipToAddress || "", shipToStateCode: details.shipToStateCode || "", shipToPincode: details.shipToPincode || "",
  };
}

export default function ShipmentInvoiceForm({ id, onClose, onPosted }) {
  const { can } = useAuth();
  const mayEdit = can("accounts.update") || can("accounts.post");
  const mayPost = can("accounts.post");
  const [v, setV] = useState(null);
  const [f, setF] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [carriers, setCarriers] = useState([]);

  const load = async () => {
    try {
      const { data } = await get(`/sales/invoices/${id}/draft`, undefined, { silent: true });
      setV(data); setF(formOf(data.details)); setError(null);
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { get("/sales/invoices/transporters", undefined, { silent: true }).then(({ data }) => setCarriers(data || [])).catch(() => {}); }, []);
  /* Picking a known transporter fills its ID unless one was typed for this invoice. */
  const pickTransporter = (e) => {
    const name = e.target.value;
    const known = carriers.find((c) => c.name.trim().toUpperCase() === name.trim().toUpperCase());
    const prevKnown = carriers.find((c) => c.name.trim().toUpperCase() === String(f.transporter || "").trim().toUpperCase());
    const idIsAuto = !f.transporterGstin || (prevKnown && prevKnown.gstin === f.transporterGstin);
    setF({ ...f, transporter: name, ...(known?.gstin && idIsAuto ? { transporterGstin: known.gstin } : {}) });
    setSaved(false);
  };

  const dirty = useMemo(() => v && f && KEYS.some((k) => String(formOf(v.details)[k] ?? "") !== String(f[k] ?? "")), [v, f]);
  const draft = v?.invoice?.status === "DRAFT";
  const posted = v?.invoice?.status === "POSTED";
  const readOnly = !draft || !mayEdit;
  /* After posting, only the transport can still be completed — until the vehicle leaves. */
  const transportOpen = mayEdit && Boolean(v?.readiness?.transportEditable);
  const set = (k) => (e) => { setF({ ...f, [k]: e.target.value }); setSaved(false); };
  const payload = () => {
    const all = { ...f, lrDate: f.lrDate ? new Date(f.lrDate).toISOString() : "", freightCost: f.freightCost === "" ? "" : Number(f.freightCost) };
    return posted ? Object.fromEntries(TRANSPORT.map((k) => [k, all[k]])) : all;
  };

  const save = async () => {
    setBusy(true); setError(null);
    try { const { data } = await patch(`/sales/invoices/${id}/draft`, payload(), { silent: true }); setV(data); setF(formOf(data.details)); setSaved(true); }
    catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const postIt = async () => {
    setBusy(true); setError(null);
    try {
      const { data } = await post(`/sales/invoices/${id}/post`, payload(), { silent: true });
      onPosted?.(data);
    } catch (e) { setError(e.message); await load(); } finally { setBusy(false); }
  };

  const r = v?.readiness;
  return (
    <Drawer open onClose={onClose} width={760}
      title={v ? (draft ? `Sales invoice — ${v.shipment.number}` : v.invoice.number) : "Sales invoice"}
      subtitle={v ? `${v.customer?.name || ""} · ${v.salesOrder.number} · shipment ${v.shipment.number}` : ""}
      footer={v && (draft ? mayEdit : transportOpen) && (
        <div className="shi-foot">
          <span className="muted cr-small">{saved && !dirty ? <><Check size={13} aria-hidden="true" /> Saved</> : dirty ? "Unsaved changes" : ""}</span>
          <button className="btn" disabled={busy || !dirty} onClick={save}><Save size={14} /> {posted ? "Save transport" : "Save"}</button>
          {draft && mayPost && <button className="btn btn--primary" disabled={busy || !(r?.waitingFor?.length === 0)} onClick={postIt}
            title={r?.waitingFor?.length ? "See above" : undefined}>
            <Send size={14} /> {busy ? "Posting…" : "Post invoice"}</button>}
        </div>
      )}>
      {!v && !error && <TableSkeleton rows={6} cols={2} />}
      {error && <div className="dsk-error" role="alert"><CircleAlert size={15} aria-hidden="true" /> {error}</div>}
      {v && f && (
        <>
          <div className="shi-head">
            <div><span className="shi-label">Invoice</span><b className="mono-xs">{v.invoice.draft ? "Draft — numbered when posted" : v.invoice.number}</b> <StatusPill value={v.invoice.status} /></div>
            <div><span className="shi-label">Shipment</span><b className="mono-xs">{v.shipment.number}</b> <StatusPill value={v.shipment.status} />
              {v.shipment.plannedDate && <span className="muted cr-small"> · planned {fmtDate(v.shipment.plannedDate)}</span>}</div>
            {v.shipment.challanNumber && <div><span className="shi-label">Challan</span><b className="mono-xs">{v.shipment.challanNumber}</b></div>}
            <div><span className="shi-label">Value with GST</span><b>{fmtMoney(v.totals.grandTotal)}</b></div>
          </div>
          {v.invoice.postingError && <div className="dsk-error" role="alert"><CircleAlert size={15} aria-hidden="true" /> {v.invoice.postingError}</div>}

          {draft && r?.waitingFor?.length > 0 && (
            <div className="shi-wait" role="status">
              <Clock size={15} aria-hidden="true" />
              <div><b>Waiting for Dispatch</b><ul>{r.waitingFor.map((w) => <li key={w}>{w}</li>)}</ul>
                <Link to={`/dispatch/desk/shipments/${v.shipment._id}`} className="cr-small">Open the shipment</Link></div>
            </div>
          )}
          {draft && r?.missing?.length > 0 && (
            <div className="shi-missing" role="status"><b>Still to enter before posting</b><ul>{r.missing.map((m) => <li key={m}>{m}</li>)}</ul></div>
          )}
          {draft && r?.canPost && <div className="shi-ready" role="status"><Check size={15} aria-hidden="true" /> Ready to post — the invoice is numbered and attached to {v.shipment.number}; Dispatch then packs and clears it for the gate.</div>}
          {r?.forDispatch?.length > 0 && (draft || transportOpen) && (
            <div className="shi-missing shi-later" role="note"><b>Needed before dispatch clearance (can be added after posting)</b><ul>{r.forDispatch.map((m) => <li key={m}>{m}</li>)}</ul>
              {r.ewayAtGate && v.eway.required && !f.ewayBillNumber && <p className="cr-small" style={{ margin: 0 }}>The e-way bill (above ₹{v.eway.threshold.toLocaleString("en-IN")}) is checked at the gate.</p>}</div>
          )}
          {posted && <div className="shi-ready" role="status"><Check size={15} aria-hidden="true" /> Posted {fmtDateTime(v.invoice.postedAt)} and attached to {v.shipment.number}{v.shipment.challanNumber ? ` — challan ${v.shipment.challanNumber}` : " — Dispatch packs and clears it next"}.</div>}

          {draft && v.details?.prefilledFrom && (
            <p className="shi-prefill cr-small" role="note">Mode, transporter, freight terms and destination are taken from {v.details.prefilledFrom}, this customer's last shipment — change them if this one goes differently.</p>
          )}
          <fieldset className="shi-set" disabled={!transportOpen && readOnly}>
            <legend><Truck size={14} aria-hidden="true" /> Dispatch details</legend>
            <div className="dsk-form-grid">
              <Field label="How it goes"><select className="input" value={f.mode} onChange={set("mode")}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="Transporter"><TextInput value={f.transporter} onChange={pickTransporter} list="shi-transporters" autoComplete="off" /></Field>
              <datalist id="shi-transporters">{carriers.map((c) => <option key={c.name} value={c.name}>{c.gstin ? `${c.gstin} · used ${c.uses}×` : `used ${c.uses}×`}</option>)}</datalist>
              <Field label="Transporter ID" hint="GSTIN or TRANSIN, for the e-way bill"><TextInput value={f.transporterGstin} onChange={(e) => setF({ ...f, transporterGstin: e.target.value.toUpperCase() })} maxLength={15} /></Field>
              <Field label="Vehicle no."><TextInput value={f.vehicleNumber} onChange={(e) => setF({ ...f, vehicleNumber: e.target.value.toUpperCase() })} /></Field>
              <Field label="Driver"><TextInput value={f.driverName} onChange={set("driverName")} /></Field>
              <Field label="Driver's phone"><TextInput inputMode="tel" value={f.driverPhone} onChange={set("driverPhone")} /></Field>
              <Field label="LR no."><TextInput value={f.lrNumber} onChange={set("lrNumber")} /></Field>
              <Field label="LR date & time"><TextInput type="datetime-local" value={f.lrDate} onChange={set("lrDate")} /></Field>
              <Field label="E-way bill no." hint={v.eway.required ? `needed above ₹${v.eway.threshold.toLocaleString("en-IN")}` : "12 digits"}><TextInput inputMode="numeric" value={f.ewayBillNumber} onChange={set("ewayBillNumber")} maxLength={14} /></Field>
              {f.ewayBillNumber
                ? <Field label="E-way bill date"><TextInput type="date" value={f.ewayBillDate} onChange={set("ewayBillDate")} /></Field>
                : <Field label="No e-way bill because…" hint="only when none is needed"><TextInput value={f.ewayExemptReason} onChange={set("ewayExemptReason")} /></Field>}
              <Field label="Freight (₹)"><TextInput inputMode="decimal" value={f.freightCost} onChange={set("freightCost")} /></Field>
              <Field label="Freight terms"><select className="input" value={f.freightTerms} onChange={set("freightTerms")}>{FREIGHT.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="Destination"><TextInput value={f.destination} onChange={set("destination")} placeholder="Site / city" /></Field>
            </div>
          </fieldset>

          <InvoiceShipToFields values={f} states={v.states} defaultAddress={v.defaultShipTo} readOnly={readOnly} onChange={patch => { setF(prev => ({ ...prev, ...patch })); setSaved(false); }} />
          <fieldset className="shi-set" disabled={readOnly}>
            <legend>Invoice</legend>
            <div className="dsk-form-grid">
              <Field label="Customer PO no. *"><TextInput value={f.customerPoNumber} onChange={set("customerPoNumber")} /></Field>
              <Field label="PO date *"><TextInput type="date" value={f.customerPoDate} onChange={set("customerPoDate")} /></Field>
              <Field label="Place of supply *">
                <select className="input" value={f.placeOfSupplyCode} onChange={set("placeOfSupplyCode")}>
                  <option value="">Choose the state</option>
                  {Object.entries(v.states || {}).map(([code, name]) => <option key={code} value={code}>{code} · {name}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Remarks"><TextArea rows={2} value={f.remarks} onChange={set("remarks")} /></Field>
            <p className="muted cr-small">Customer GSTIN: <span className="mono-xs">{v.customer?.gstin || "unregistered (B2C)"}</span>{v.customer?.gstinError && <span className="dsk-warn"> — {v.customer.gstinError}</span>} · {v.supplyType === "INTRA" ? "CGST + SGST" : "IGST"}</p>
          </fieldset>

          <div className="table-wrap">
            <table className="grid-table dsk-table">
              <thead><tr><th>Product</th><th>HSN</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th className="num">GST</th><th className="num">Amount</th></tr></thead>
              <tbody>{v.lines.map((l) => (
                <tr key={String(l.soLine)}>
                  <td data-label="Product"><ItemCell name={l.description} sku={l.sku} /></td>
                  <td data-label="HSN" className="mono-xs">{l.hsn || "—"}</td>
                  <td data-label="Qty" className="num">{l.qty} {l.uom}</td>
                  <td data-label="Rate" className="num">{fmtMoney(l.rate)}</td>
                  <td data-label="Taxable" className="num">{fmtMoney(l.taxable)}</td>
                  <td data-label="GST" className="num">{l.taxRate}%</td>
                  <td data-label="Amount" className="num">{fmtMoney(l.total)}</td>
                </tr>
              ))}</tbody>
              <tfoot>
                <tr><td colSpan={4}>Taxable value</td><td className="num" colSpan={3}>{fmtMoney(v.totals.taxable)}</td></tr>
                {v.supplyType === "INTRA"
                  ? <><tr><td colSpan={4}>CGST</td><td className="num" colSpan={3}>{fmtMoney(v.totals.cgst)}</td></tr><tr><td colSpan={4}>SGST</td><td className="num" colSpan={3}>{fmtMoney(v.totals.sgst)}</td></tr></>
                  : <tr><td colSpan={4}>IGST</td><td className="num" colSpan={3}>{fmtMoney(v.totals.igst)}</td></tr>}
                <tr><td colSpan={4}><b>Grand total</b></td><td className="num" colSpan={3}><b>{fmtMoney(v.totals.grandTotal)}</b></td></tr>
              </tfoot>
            </table>
          </div>
          <p className="muted cr-small">Quantities are the dispatch plan's; rates, discounts, HSN and GST come from the sales order. {v.shipment.packing && `Packed: ${v.shipment.packing.packages} package(s)${v.shipment.packing.weightKg ? `, ${v.shipment.packing.weightKg} kg` : ""} (packing list ${v.shipment.packing.packingListNo}).`} {v.invoice.postedAt && `Posted ${fmtDateTime(v.invoice.postedAt)}.`}</p>
        </>
      )}
    </Drawer>
  );
}
