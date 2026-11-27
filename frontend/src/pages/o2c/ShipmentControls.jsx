import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { get, post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { Panel, Modal, Field, TextInput, TextArea, StatusPill, fmtDateTime, fmtNum } from "../../components/primitives.jsx";
import { ChecklistDialog, useRunner } from "./common.jsx";

/**
 * The shipment's order-to-cash control points (services/o2c/logistics.js):
 *   O2C-505 packing list · O2C-601 dispatch clearance · O2C-602 delivery challan and outward
 *   gate pass (numbered when the shipment is posted) · O2C-603/604 gate-out with the tax invoice
 *   and the e-way bill above the limit.
 * For orders under the controls the challan is not the vehicle leaving: the gate checks it out.
 */
export default function ShipmentControls({ s, onChanged }) {
  const { can } = useAuth();
  const [view, setView] = useState(null);
  const [dlg, setDlg] = useState(null);
  const { busy, run } = useRunner(() => { onChanged?.(); loadView(); });
  const loadView = () => get(`/dispatch/shipments/${s._id}/clearance`, undefined, { silent: true }).then(({ data }) => setView(data)).catch(() => setView(null));
  useEffect(() => { if (s.salesOrder) loadView(); }, [s._id, s.status, s.packing?.at, s.clearance?.at]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s.salesOrder) return null;
  const controls = view?.controlsApply;
  const desk = can("dispatch.update");
  const gate = can("gate.update", "dispatch.update");
  const preChallan = ["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(s.status);
  return (
    <Panel title="Packing, clearance and gate">
      {!controls && view && <p className="o2c-muted o2c-small" style={{ marginTop: 0 }}>This order runs without the dispatch controls (confirmed before go-live, or the policy is off): posting is the vehicle leaving. Packing and clearance can still be recorded.</p>}
      <dl className="kv">
        <dt>Packing (O2C-505)</dt>
        <dd>{s.packing?.at ? <>{s.packing.packingListNo} · {(s.packages || []).length} package(s) · {s.packing.byName} {fmtDateTime(s.packing.at)}</> : <span className="o2c-muted">not recorded</span>}</dd>
        <dt>Clearance (O2C-601)</dt>
        <dd>{s.clearance?.at ? <><StatusPill value="Cleared" tone="ok" /> {s.clearance.byName} {fmtDateTime(s.clearance.at)}</> : view && !view.systemReady ? <span className="o2c-muted">waiting: {view.checks.filter((c) => c.auto && c.result !== "OK").map((c) => c.label).join("; ")}</span> : <span className="o2c-muted">not given</span>}</dd>
        <dt>Delivery challan (O2C-602)</dt><dd className="mono-xs">{s.challanNumber || "—"}</dd>
        <dt>Outward gate pass</dt><dd className="mono-xs">{s.gatePass?.number || "—"}</dd>
        <dt>Tax invoice (O2C-603)</dt><dd className="mono-xs">{s.invoice ? (s.invoice.status === "POSTED" ? s.invoice.number : <span className="o2c-muted">with Accounts — not posted yet</span>) : s.salesInvoiceNumber || "—"}</dd>
        <dt>Left the gate (O2C-604)</dt>
        <dd>{s.gateOut?.at ? <>{fmtDateTime(s.gateOut.at)} · {s.gateOut.vehicleNumber} · {s.gateOut.byName}{s.gateOut.remarks ? ` — ${s.gateOut.remarks}` : ""}</> : s.status === "POSTED" && controls ? <span className="o2c-muted">waiting at the gate</span> : "—"}</dd>
      </dl>
      <div className="dsk-actions" style={{ marginTop: 8 }}>
        {desk && preChallan && <button className="btn" disabled={busy} onClick={() => setDlg("pack")}>{s.packing?.at ? "Re-record packing" : "Record packing"}</button>}
        {desk && s.status === "APPROVED" && !s.clearance?.at && view && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg("clear")}>Dispatch clearance…</button>}
        {gate && s.status === "POSTED" && !s.gateOut?.at && <button className="btn btn--primary" disabled={busy} onClick={() => setDlg("gate")}>Check out at the gate…</button>}
      </div>
      {dlg === "pack" && <PackingDialog s={s} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`/dispatch/shipments/${s._id}/packing`, b, { notify: "Packing recorded" }), { close: () => setDlg(null) })} />}
      {dlg === "clear" && view && <ChecklistDialog title={`Dispatch clearance — ${s.number}`}
        intro={view.issuesChallan ? "The system checks come first (invoice posted by Accounts, packing, QC…); then confirm the desk's own checks. Clearing issues the delivery challan and gate pass — the shipment is then ready for the gate." : "The system checks come first; then confirm the desk's own checks. Not applicable needs a reason."}
        items={view.checks} naNeedsRemark remarksLabel="Note" confirmLabel={view.issuesChallan ? "Clear — issue the challan" : "Clear for dispatch"} busy={busy} onClose={() => setDlg(null)}
        onSubmit={({ checklist, remarks }) => run(() => post(`/dispatch/shipments/${s._id}/clearance`, { checks: checklist, note: remarks }, { notify: view.issuesChallan ? "Cleared — challan issued, ready for the gate" : "Cleared for dispatch" }), { close: () => setDlg(null) })} />}
      {dlg === "gate" && <GateOutDialog s={s} busy={busy} onClose={() => setDlg(null)} onSubmit={(b) => run(() => post(`/dispatch/shipments/${s._id}/gate-out`, b, { notify: "Checked out at the gate" }), { close: () => setDlg(null) })} />}
    </Panel>
  );
}

function PackingDialog({ s, busy, onClose, onSubmit }) {
  const start = (s.packages || []).length ? s.packages.map((p) => ({ packageNo: p.packageNo || "", contents: p.contents || "", weightKg: p.weightKg ?? "", dimensions: p.dimensions || "" }))
    : (s.lines || []).map((l, i) => ({ packageNo: String(i + 1), contents: `${l.sku || l.name || "Item"} × ${fmtNum(l.quantity, 3)}`, weightKg: "", dimensions: "" }));
  const [rows, setRows] = useState(start.length ? start : [{ packageNo: "1", contents: "", weightKg: "", dimensions: "" }]);
  const [note, setNote] = useState(s.packing?.note || "");
  const set = (i, k, v) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const ok = rows.length > 0 && rows.every((r) => r.contents.trim());
  return (
    <Modal open onClose={onClose} width={820} title={`Packing list — ${s.number} (O2C-505)`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !ok} onClick={() => onSubmit({ note: note.trim() || undefined, packages: rows.map((r) => ({ ...r, weightKg: r.weightKg === "" ? undefined : Number(r.weightKg) })) })}>Save packing</button></>}>
      <div className="table-wrap"><table className="grid-table o2c-table">
        <thead><tr><th>Package</th><th>Contents *</th><th className="num">Weight kg</th><th>Dimensions</th><th /></tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i}>
            <td data-label="Package"><TextInput aria-label={`Package ${i + 1} number`} style={{ width: 70 }} value={r.packageNo} onChange={(e) => set(i, "packageNo", e.target.value)} /></td>
            <td data-label="Contents"><TextInput aria-label={`Package ${i + 1} contents`} value={r.contents} onChange={(e) => set(i, "contents", e.target.value)} /></td>
            <td data-label="Weight kg" className="num"><TextInput numeric inputMode="decimal" aria-label={`Package ${i + 1} weight`} style={{ width: 90 }} value={r.weightKg} onChange={(e) => set(i, "weightKg", e.target.value)} /></td>
            <td data-label="Dimensions"><TextInput aria-label={`Package ${i + 1} dimensions`} value={r.dimensions} onChange={(e) => set(i, "dimensions", e.target.value)} /></td>
            <td><button type="button" className="btn btn--ghost btn--sm" aria-label={`Remove package ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))} disabled={rows.length === 1}><Trash2 size={14} /></button></td>
          </tr>
        ))}</tbody>
      </table></div>
      <button type="button" className="btn btn--sm" onClick={() => setRows([...rows, { packageNo: String(rows.length + 1), contents: "", weightKg: "", dimensions: "" }])}><Plus size={14} /> Add a package</button>
      <Field label="Note"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

function GateOutDialog({ s, busy, onClose, onSubmit }) {
  const [f, setF] = useState({ vehicleNumber: s.vehicleNumber || "", ewayBillNumber: s.ewayBillNumber || "", ewayExemptReason: "", remarks: "" });
  const changedVehicle = s.vehicleNumber && f.vehicleNumber.replace(/\s+/g, "").toUpperCase() !== s.vehicleNumber;
  return (
    <Modal open onClose={onClose} title={`Gate-out — ${s.challanNumber || s.number}`}
      footer={<><button className="btn" onClick={onClose}>Back</button><button className="btn btn--primary" disabled={busy || !f.vehicleNumber.trim() || (changedVehicle && f.remarks.trim().length < 10)} onClick={() => onSubmit({ ...f, ewayBillNumber: f.ewayBillNumber || undefined, ewayExemptReason: f.ewayExemptReason || undefined, remarks: f.remarks || undefined })}>Let it out</button></>}>
      <p className="o2c-muted" style={{ marginTop: 0 }}>The vehicle leaves only with the posted tax invoice{s.salesInvoiceNumber ? ` (${s.salesInvoiceNumber})` : ""} and, above the e-way bill limit, the e-way bill number.</p>
      <Field label="Vehicle at the gate *"><TextInput value={f.vehicleNumber} onChange={(e) => setF({ ...f, vehicleNumber: e.target.value.toUpperCase() })} aria-required="true" /></Field>
      <Field label="E-way bill no." hint="12 digits"><TextInput inputMode="numeric" value={f.ewayBillNumber} onChange={(e) => setF({ ...f, ewayBillNumber: e.target.value })} /></Field>
      {!f.ewayBillNumber && <Field label="No e-way bill because…" hint="only when none is needed"><TextInput value={f.ewayExemptReason} onChange={(e) => setF({ ...f, ewayExemptReason: e.target.value })} /></Field>}
      <Field label={changedVehicle ? "Why the vehicle changed *" : "Remarks"} hint={changedVehicle ? `The challan names ${s.vehicleNumber} — at least 10 characters` : undefined}><TextInput value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} /></Field>
    </Modal>
  );
}
