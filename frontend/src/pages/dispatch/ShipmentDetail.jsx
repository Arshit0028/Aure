import ProductSerialPanel from "../../components/ProductSerialPanel.jsx";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { Send, Truck, MapPin, PackageCheck, X, CircleAlert, Check, ArrowLeft, Receipt, Mail } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { PageHeader, Panel, StatusPill, Skeleton, Modal, Field, TextInput, TextArea, fmtDate, fmtDateTime, fmtNum } from "../../components/primitives.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import PrintButton from "../../components/PrintButton.jsx";
import ItemCell from "../../components/ItemCell.jsx";
import ShipmentControls from "../o2c/ShipmentControls.jsx";
import DocumentMailButton from "../../components/DocumentMailButton.jsx";
import { notify } from "../../lib/notify.js";
import { ProcessPanel } from "./ShipmentProcess.jsx";
import "../../styles/dispatch.css";

/**
 * One shipment, from plan to delivery (round 108 — no approval on dispatch):
 *   Created by Dispatch → Invoiced (Accounts posts the sales invoice, attached here) → Packed →
 *   Cleared (the delivery challan is issued; stock leaves FG) → Left the gate → Delivered
 * with its lines and the work orders they draw on, transport, documents
 * (LR, e-way bill, PDI, POD…) and the process record (round 109): who did each step, when, how long
 * it took, every entry of the audit trail, the copies printed and the reminders sent.
 * Shipments planned before (no invoice with the plan) keep: Planned → Dispatched → Delivered.
 */
const FLOW = [["created", "Created"], ["invoiced", "Invoiced"], ["packed", "Packed"], ["cleared", "Cleared — challan"], ["out", "Left the gate"], ["delivered", "Delivered"]];
const LEGACY = [["created", "Planned"], ["out", "Dispatched"], ["delivered", "Delivered"]];
function progress(s) {
  const done = {
    created: true,
    invoiced: s.invoice?.status === "POSTED",
    packed: Boolean(s.packing?.at),
    cleared: Boolean(s.clearance?.at) && ["POSTED", "COMPLETED"].includes(s.status),
    out: Boolean(s.gateOut?.at) || (["POSTED", "COMPLETED"].includes(s.status) && !s.invoiceDriven && !s.gateOut) || s.status === "COMPLETED",
    delivered: s.status === "COMPLETED",
  };
  return { steps: s.invoiceDriven ? FLOW : LEGACY, done };
}
const q3 = (n) => fmtNum(n, Number.isInteger(Number(n)) ? 0 : 3);
const DOC_KINDS = [["LR", "LR copy"], ["EWAY_BILL", "E-way bill"], ["INVOICE", "Invoice"], ["PACKING_LIST", "Packing list"], ["PDI", "PDI report"], ["PHOTO", "Loading photo"], ["POD", "Proof of delivery"], ["OTHER", "Other"]];

export default function ShipmentDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const reduce = useReducedMotion();
  const { data: s, loading, error, reload } = useResource(`/dispatch/desk/shipments/${id}`, null, { live: ["Shipment"] });
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState(null);
  const mayWrite = can("dispatch.create", "dispatch.update");
  /* Round 122: who may mail the customer about this shipment (the server checks the same). */
  const mayMail = can("dispatch.create", "dispatch.update", "sales.update");
  const mayInvoice = can("sales.update") || can("accounts.update") || can("accounts.post") || can("sales.read") || can("accounts.read");

  if (loading && !s) return <Skeleton height={300} />;
  if (error && !s) return <div className="dsk-error" role="alert"><CircleAlert size={15} /> {error.message || "This shipment could not be loaded."}</div>;
  if (!s) return null;

  const run = async (fn) => { setBusy(true); try { await fn(); setModal(null); } catch { /* the client shows the error */ } finally { setBusy(false); reload(); } };
  const total = (s.lines || []).reduce((a, l) => a + (l.quantity || 0), 0);
  const { steps, done } = progress(s);
  const next = steps.findIndex(([k]) => !done[k]);
  const closed = ["CANCELLED", "REJECTED"].includes(s.status);

  return (
    <>
      <PageHeader eyebrow={<Link to="/dispatch/desk?tab=shipments" className="dsk-back"><ArrowLeft size={13} /> Dispatch desk</Link>}
        title={<>{s.number} <StatusPill value={s.status} /></>}
        subtitle={`${s.salesOrderNumber || s.workOrderNumber || ""} · ${s.customer?.name || ""} · ${q3(total)} unit${total === 1 ? "" : "s"}`}
        actions={<div className="dsk-actions">
          {mayWrite && ["DRAFT", "REJECTED", "PENDING_APPROVAL"].includes(s.status) && s.salesOrder && <button className="btn btn--primary" disabled={busy} onClick={() => run(() => post(`/dispatch/desk/shipments/${s._id}/submit`, {}, { notify: "Released to dispatch — no approval needed" }))}><Send size={14} /> Release to dispatch</button>}
          {mayWrite && s.status === "APPROVED" && !s.invoiceDriven && <button className="btn btn--primary" disabled={busy} onClick={() => setModal("post")}><Truck size={14} /> {s.clearance?.at ? "Issue the delivery challan" : "Dispatch now"}</button>}
          {mayWrite && s.status === "POSTED" && <button className="btn" disabled={busy} onClick={() => setModal("track")}><MapPin size={14} /> Update tracking</button>}
          {mayWrite && s.status === "POSTED" && (!s.invoiceDriven || s.gateOut?.at) && <button className="btn btn--primary" disabled={busy} onClick={() => setModal("deliver")}><PackageCheck size={14} /> Confirm delivery</button>}
          {["POSTED", "COMPLETED"].includes(s.status) && <PrintButton path={`shipments/${s._id}`} label={s.challanNumber ? "Delivery challan" : "Dispatch note"} />}
          {mayMail && ["POSTED", "COMPLETED"].includes(s.status) && <DocumentMailButton path={`/dispatch/desk/shipments/${s._id}/mail/dispatched`} label="Dispatch mail" icon={<Mail size={14} />} className="btn" title="Tell the customer the goods have left — challan and invoice attached" onSent={reload} />}
          {mayMail && s.status === "COMPLETED" && <DocumentMailButton path={`/dispatch/desk/shipments/${s._id}/mail/delivered`} label={s.deliveryMail?.status === "SENT" ? "Delivery mail again" : "Send delivery mail"} icon={<Mail size={14} />} className={s.deliveryMail?.status === "SENT" ? "btn" : "btn btn--primary"} title="Tell the customer the goods were delivered" onSent={reload} />}
          {mayWrite && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED"].includes(s.status) && <button className="btn btn--ghost" disabled={busy} onClick={() => setModal("cancel")}><X size={14} /> Cancel plan</button>}
        </div>} />

      {!closed && (
        <ol className="dsk-steps" aria-label="Shipment progress">
          {steps.map(([k, l], i) => (
            <li key={k} className={`dsk-step${done[k] ? " is-done" : ""}`} aria-current={i === next ? "step" : undefined}>
              <motion.span className="dsk-step__dot" initial={reduce ? false : { scale: 0.6 }} animate={{ scale: 1 }} transition={{ delay: i * 0.05 }}>{done[k] ? <Check size={12} /> : i + 1}</motion.span>
              <span>{l}</span>
            </li>
          ))}
        </ol>
      )}
      {s.status === "CANCELLED" && <div className="dsk-blockers" role="note"><p><CircleAlert size={13} /> Cancelled {fmtDateTime(s.cancelledAt)} — {s.cancelReason}</p></div>}

      {s.invoice && s.status !== "CANCELLED" && (
        <div className={`dsk-invoice${s.invoice.status === "DRAFT" ? " is-waiting" : ""}`} role="note">
          <Receipt size={15} aria-hidden="true" />
          {s.invoice.status === "DRAFT"
            ? <span><b>Sales invoice — with Accounts.</b> Accounts completes and posts it; then record the packing and give the dispatch clearance — the clearance issues the delivery challan and the shipment is ready for the gate.</span>
            : <span><b>Sales invoice {s.invoice.number}</b> — {String(s.invoice.status).toLowerCase()}{s.invoice.postedAt ? ` ${fmtDateTime(s.invoice.postedAt)}` : ""}, attached to this shipment.{s.invoiceDriven && !s.clearance?.at ? (s.packing?.at ? " Next: dispatch clearance." : " Next: record the packing, then the dispatch clearance.") : ""}</span>}
          {mayInvoice && <Link className="btn btn--sm" to={s.invoice.status === "DRAFT" || s.invoiceDriven ? `/accounts/sales-invoices?draft=${s.invoice._id}` : `/accounts/sales-invoices?invoice=${s.invoice._id}`}>{s.invoice.status === "DRAFT" ? "Open the invoice" : "View invoice"}</Link>}
        </div>
      )}

      <div className="dsk-detail-grid">
        {s.salesOrder && !closed && <ShipmentControls s={s} onChanged={reload} />}
        {s.salesOrder && <ProductSerialPanel kind="shipment" id={id} canEdit={can("dispatch.update")} onChanged={reload}/>}
        <Panel title="Goods">
          <div className="table-wrap"><table className="grid-table dsk-table">
            <thead><tr><th>Product</th><th>From work order(s)</th><th className="num">Quantity</th></tr></thead>
            <tbody>{(s.lines?.length ? s.lines : [{ _id: "p", sku: s.product?.sku, name: s.product?.name, quantity: s.product?.quantity, allocations: s.workOrderNumber ? [{ workOrderNumber: s.workOrderNumber, quantity: s.product?.quantity }] : [] }]).map((l) => (
              <tr key={l._id}>
                <td data-label="Product"><ItemCell name={l.name} sku={l.sku} /></td>
                <td data-label="Work orders" className="mono-xs">{(l.allocations || []).map((a) => `${a.workOrderNumber} × ${q3(a.quantity)}`).join(", ") || "from stock"}</td>
                <td data-label="Quantity" className="num"><b>{q3(l.quantity)}</b></td>
              </tr>
            ))}</tbody>
          </table></div>
        </Panel>

        <Panel title={s.invoiceDriven ? "Transport — from the sales invoice (Accounts)" : "Transport"}>
          {(() => { const t = { ...(s.invoice?.transport || {}), ...Object.fromEntries(Object.entries({ mode: s.mode, transporter: s.transporter, vehicleNumber: s.vehicleNumber, driverName: s.driverName, driverPhone: s.driverPhone, lrNumber: s.lrNumber, lrDate: s.lrDate, ewayBillNumber: s.ewayBillNumber, ewayExemptReason: s.ewayExemptReason }).filter(([, x]) => x && !(s.invoiceDriven && !s.challanNumber))) }; return (
          <dl className="kv">
            <dt>Mode</dt><dd>{String(t.mode || "TRANSPORTER").toLowerCase().replace(/_/g, " ")}</dd>
            <dt>Transporter</dt><dd>{t.transporter || "—"}</dd>
            <dt>Vehicle</dt><dd className="mono-xs">{t.vehicleNumber || "—"}</dd>
            <dt>Driver</dt><dd>{[t.driverName, t.driverPhone].filter(Boolean).join(" · ") || "—"}</dd>
            <dt>LR</dt><dd>{t.lrNumber ? `${t.lrNumber} · ${fmtDate(t.lrDate)}` : "—"}</dd>
            <dt>E-way bill</dt><dd>{t.ewayBillNumber || (t.ewayExemptReason ? `not required — ${t.ewayExemptReason}` : "—")}</dd>
            <dt>Planned</dt><dd>{fmtDate(s.plannedDate)}</dd>
            <dt>Dispatched</dt><dd>{s.dispatchedAt ? `${fmtDateTime(s.dispatchedAt)}${s.dispatchedByName ? ` by ${s.dispatchedByName}` : ""}` : "—"}</dd>
            <dt>Delivered</dt><dd>{s.deliveredAt ? `${fmtDateTime(s.deliveredAt)} — received by ${s.acknowledgement?.name || "—"}` : "—"}</dd>
            {s.status === "COMPLETED" && <><dt>Delivery mail</dt><dd>{deliveryMailText(s.deliveryMail)}</dd></>}
          </dl>
          ); })()}
          {s.remarks && <p className="muted" style={{ whiteSpace: "pre-wrap" }}>{s.remarks}</p>}
        </Panel>

        <Panel title="Documents">
          <Documents s={s} canWrite={mayWrite && !closed} onChanged={reload} />
        </Panel>

        {s.salesOrder
          ? <ProcessPanel shipmentId={s._id} canRemind={can("dispatch.update", "dispatch.approve", "admin.update")} />
          : (
            <Panel title="Tracking and history">
              <ol className="dsk-timeline">
                {[...(s.tracking || [])].reverse().map((t, i) => (
                  <li key={`t${i}`}><span className="dsk-timeline__dot" /><div><b>{String(t.status).toLowerCase().replace(/_/g, " ")}</b>{t.location ? ` · ${t.location}` : ""}{t.note ? ` — ${t.note}` : ""}<div className="muted cr-small">{fmtDateTime(t.at)}{t.byName ? ` · ${t.byName}` : ""}</div></div></li>
                ))}
                {(s.history || []).map((h) => (
                  <li key={h._id} className="is-audit"><span className="dsk-timeline__dot" /><div>{h.message || h.action}<div className="muted cr-small">{fmtDateTime(h.createdAt)}{h.actorName ? ` · ${h.actorName}` : ""}</div></div></li>
                ))}
              </ol>
            </Panel>
          )}
      </div>

      {modal === "post" && <PostModal s={s} busy={busy} onClose={() => setModal(null)} onSubmit={(body) => run(() => post(`/dispatch/desk/shipments/${s._id}/post`, body, { notify: "Dispatched — stock issued from finished goods" }))} />}
      {modal === "track" && <TrackModal busy={busy} onClose={() => setModal(null)} onSubmit={(body) => run(() => post(`/dispatch/desk/shipments/${s._id}/tracking`, body, { notify: "Tracking updated" }))} />}
      {modal === "deliver" && <DeliverModal s={s} busy={busy} onClose={() => setModal(null)} onSubmit={(body) => run(async () => {
        const { data } = await post(`/dispatch/desk/shipments/${s._id}/deliver`, body, { notify: "Delivery confirmed" });
        /* Round 122: say what happened to the customer's delivery mail. */
        const m = data?.deliveryMailResult;
        if (m?.status === "SENT") notify.success(`Delivery mail sent to ${(m.to || []).join(", ")}`);
        else if (m?.status === "FAILED") notify.error("Delivery mail not sent", `${m.reason || "It could not go."} Use "Send delivery mail" to send it.`);
        else if (m?.status === "SKIPPED" && body.mailCustomer !== false) notify.warn(`Delivery mail not sent — ${m.reason}. Use "Send delivery mail" to send it.`);
      })} />}
      {modal === "cancel" && <CancelModal busy={busy} onClose={() => setModal(null)} onSubmit={(body) => run(() => post(`/dispatch/desk/shipments/${s._id}/cancel`, body, { notify: "Plan cancelled" }))} />}
    </>
  );
}

function Documents({ s, canWrite, onChanged }) {
  const [kind, setKind] = useState("LR");
  const docs = s.documents || [];
  return (
    <>
      {docs.length > 0 ? (
        <ul className="dsk-docs">{docs.map((d) => (
          <li key={d._id}><span className="pill">{(DOC_KINDS.find(([k]) => k === d.kind) || [0, d.kind])[1]}</span>
            {d.file?.secureUrl ? <a href={d.file.secureUrl} target="_blank" rel="noreferrer">{d.name || d.file.originalName}</a> : <span>{d.name}</span>}
            <span className="muted cr-small">{fmtDate(d.at)}</span></li>
        ))}</ul>
      ) : <p className="muted">No documents yet.</p>}
      {canWrite && (
        <div className="dsk-upload">
          <Field label="Document type"><select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>{DOC_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <FileUpload category="dispatch" entityType="Shipment" entityId={s._id} existing={[]} canDelete={false}
            onUploaded={async (assets) => {
              try { await post(`/dispatch/desk/shipments/${s._id}/documents`, { kind, files: (assets || []).map((a) => a._id).filter(Boolean) }, { notify: "Attached to the shipment" }); }
              finally { onChanged(); }
            }} />
        </div>
      )}
    </>
  );
}

function PostModal({ s, busy, onClose, onSubmit }) {
  const [checks, setChecks] = useState([]);
  const [ticked, setTicked] = useState({});
  const [f, setF] = useState({ mode: s.mode || "TRANSPORTER", transporter: s.transporter || "", vehicleNumber: s.vehicleNumber || "", driverName: s.driverName || "", driverPhone: s.driverPhone || "", lrNumber: "", lrDate: "", ewayBillNumber: "", ewayExemptReason: "", freightCost: "", remarks: s.remarks || "" });
  useEffect(() => { get("/dispatch/checklist", undefined, { silent: true }).then(({ data }) => setChecks(data || [])).catch(() => {}); }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const allTicked = checks.length > 0 && checks.every((c) => ticked[c]);
  const missing = [!f.vehicleNumber && "vehicle number", f.mode === "TRANSPORTER" && !f.transporter && "transporter", f.mode === "TRANSPORTER" && (!f.lrNumber || !f.lrDate) && "LR number and date", !allTicked && "every dispatch check"].filter(Boolean);
  return (
    <Modal open onClose={onClose} width={760} title={`Dispatch ${s.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button>
        <button className="btn btn--primary" disabled={busy || missing.length > 0} onClick={() => onSubmit({ ...f, lrDate: f.lrDate || undefined, checklist: checks.map((label) => ({ label, done: Boolean(ticked[label]) })) })}>{busy ? "Dispatching…" : "Dispatch — issue from finished goods"}</button></>}>
      <div className="dsk-form-grid">
        <Field label="How it goes"><select className="input" value={f.mode} onChange={set("mode")}><option value="TRANSPORTER">Transporter</option><option value="OWN_VEHICLE">Own vehicle</option><option value="CUSTOMER_PICKUP">Customer pickup</option></select></Field>
        <Field label="Transporter"><TextInput value={f.transporter} onChange={set("transporter")} /></Field>
        <Field label="Vehicle no. *"><TextInput value={f.vehicleNumber} onChange={(e) => setF({ ...f, vehicleNumber: e.target.value.toUpperCase() })} aria-required="true" /></Field>
        <Field label="Driver"><TextInput value={f.driverName} onChange={set("driverName")} /></Field>
        <Field label="Driver's phone"><TextInput inputMode="tel" value={f.driverPhone} onChange={set("driverPhone")} /></Field>
        <Field label="LR no."><TextInput value={f.lrNumber} onChange={set("lrNumber")} /></Field>
        <Field label="LR date & time"><TextInput type="datetime-local" value={f.lrDate} onChange={set("lrDate")} /></Field>
        <Field label="E-way bill no." hint="12 digits"><TextInput inputMode="numeric" value={f.ewayBillNumber} onChange={set("ewayBillNumber")} /></Field>
        {!f.ewayBillNumber && <Field label="No e-way bill because…" hint="only when none is needed"><TextInput value={f.ewayExemptReason} onChange={set("ewayExemptReason")} /></Field>}
        <Field label="Freight (₹)"><TextInput inputMode="decimal" value={f.freightCost} onChange={set("freightCost")} /></Field>
      </div>
      <fieldset className="dsk-checks"><legend>Dispatch checks</legend>
        {checks.map((c) => <label key={c} className="dp-check"><input type="checkbox" checked={Boolean(ticked[c])} onChange={(e) => setTicked({ ...ticked, [c]: e.target.checked })} /> {c}</label>)}
      </fieldset>
      <Field label="Remarks"><TextArea rows={2} value={f.remarks} onChange={set("remarks")} /></Field>
      {missing.length > 0 && <p className="muted cr-small" role="status">Still needed: {missing.join(", ")}.</p>}
    </Modal>
  );
}

function TrackModal({ busy, onClose, onSubmit }) {
  const [f, setF] = useState({ status: "IN_TRANSIT", location: "", note: "" });
  return (
    <Modal open onClose={onClose} title="Update tracking" footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || (!f.location && !f.note)} onClick={() => onSubmit(f)}>Save</button></>}>
      <Field label="Status"><select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="IN_TRANSIT">In transit</option><option value="DELAYED">Delayed</option><option value="AT_DESTINATION">At destination</option></select></Field>
      <Field label="Location"><TextInput value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} /></Field>
      <Field label="Note"><TextArea rows={2} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
    </Modal>
  );
}

/** What became of the customer's delivery mail (round 122). */
function deliveryMailText(m) {
  if (!m?.status) return "Not sent";
  if (m.status === "SENT") return `Sent ${fmtDateTime(m.at)}${m.byName ? ` by ${m.byName}` : ""}${m.to?.length ? ` to ${m.to.join(", ")}` : ""}${m.auto ? " (on confirming the delivery)" : ""}`;
  return `Not sent — ${m.reason || m.status.toLowerCase()}`;
}

/* "Now" for a datetime-local box, in the desk's own clock. (toISOString() is UTC: in India it put the
   default 5½ hours back, so a delivery confirmed the day it left was refused as "before the dispatch".) */
const localNow = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };

function DeliverModal({ s, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ receivedBy: "", deliveredAt: localNow(), remarks: "", mailCustomer: true });
  return (
    <Modal open onClose={onClose} title={`Confirm delivery — ${s.number}`} footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || f.receivedBy.trim().length < 2} onClick={() => onSubmit({ ...f, deliveredAt: new Date(f.deliveredAt).toISOString() })}>Confirm delivered</button></>}>
      <Field label="Received by *" hint="name and designation at the customer"><TextInput value={f.receivedBy} onChange={(e) => setF({ ...f, receivedBy: e.target.value })} aria-required="true" /></Field>
      <Field label="Delivered at"><TextInput type="datetime-local" value={f.deliveredAt} onChange={(e) => setF({ ...f, deliveredAt: e.target.value })} /></Field>
      <Field label="Remarks"><TextArea rows={2} value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} /></Field>
      <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14, margin: "6px 0" }}>
        <input type="checkbox" checked={f.mailCustomer} onChange={(e) => setF({ ...f, mailCustomer: e.target.checked })} style={{ marginTop: 3, width: 16, height: 16 }} />
        <span>Email the customer that the goods were delivered{s.customer?.name ? ` (${s.customer.name})` : ""} — from your Gmail, copy to the sales owner.</span>
      </label>
      <p className="muted cr-small">Attach the signed POD under Documents → Proof of delivery.</p>
    </Modal>
  );
}

function CancelModal({ busy, onClose, onSubmit }) {
  const [reason, setReason] = useState("");
  return (
    <Modal open onClose={onClose} title="Cancel this dispatch plan" footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--danger" disabled={busy || reason.trim().length < 3} onClick={() => onSubmit({ reason })}>Cancel plan</button></>}>
      <p className="muted">The quantities go back to available on the order. Goods that already left cannot be cancelled here — that is a sales return.</p>
      <Field label="Reason *"><TextArea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} aria-required="true" /></Field>
    </Modal>
  );
}
