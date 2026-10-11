import { useEffect, useState } from "react";
import { Truck, Printer } from "lucide-react";
import { api } from "../api/client.js";
import { useToast } from "../context/ToastContext.jsx";
import "../styles/mrp.css";

/**
 * Dispatch a released work order: transport details, packages and the dispatch
 * checks, then it is recorded (Shipment), the invoice's transport block is
 * completed and the work order closes. Once dispatched: the record and the
 * printable dispatch note.
 */
const unwrap = (r) => r?.data?.data ?? r?.data;
const errText = (e) => { const er = e?.response?.data?.error; return er?.details?.blockers ? `${er.message}` : er?.message || e?.message || "That did not work."; };

export default function DispatchPanel({ workOrderId, canDispatch, onDone }) {
  const toast = useToast();
  const [shipment, setShipment] = useState(undefined);
  const [checks, setChecks] = useState([]);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ mode: "TRANSPORTER", transporter: "", vehicleNumber: "", driverName: "", driverPhone: "", lrNumber: "", lrDate: "", ewayBillNumber: "", ewayExemptReason: "", freightCost: "", packages: [{ packageNo: "1", contents: "", dimensions: "", weightKg: "" }], remarks: "" });
  const [ticked, setTicked] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const load = () => api.get(`/dispatch/work-orders/${workOrderId}`).then((r) => setShipment(unwrap(r))).catch(() => setShipment(null));
  useEffect(() => { load(); api.get("/dispatch/checklist").then((r) => setChecks(unwrap(r) || [])).catch(() => {}); }, [workOrderId]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const print = async (id) => {
    const res = await api.get(`/print/shipments/${id}`, { responseType: "blob" });
    window.open(URL.createObjectURL(res.data instanceof Blob ? res.data : new Blob([res.data], { type: "application/pdf" })), "_blank", "noopener");
  };
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      const out = unwrap(await api.post(`/dispatch/work-orders/${workOrderId}`, { ...f, lrDate: f.lrDate || undefined, checklist: checks.map((label) => ({ label, done: Boolean(ticked[label]) })) }));
      toast.success(`Dispatched as ${out.shipment.number} — the work order is closed`);
      setOpen(false); load(); onDone?.();
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  if (shipment === undefined) return null;
  if (shipment) {
    return (
      <div className="dp-form">
        <div><Truck size={14} /> <strong>Dispatched</strong> {shipment.number} · {new Date(shipment.dispatchedAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
        <div className="muted" style={{ fontSize: 12.5 }}>{shipment.transporter} · {shipment.vehicleNumber}{shipment.lrNumber ? ` · LR ${shipment.lrNumber}` : ""}{shipment.ewayBillNumber ? ` · e-way bill ${shipment.ewayBillNumber}` : ""}</div>
        <div><button className="btn btn--sm" onClick={() => print(shipment._id).catch((e) => toast.error(errText(e)))}><Printer size={13} /> Dispatch note</button></div>
      </div>
    );
  }
  if (!canDispatch) return null;
  if (!open) return <button className="btn btn--primary btn--sm" onClick={() => setOpen(true)}><Truck size={13} /> Dispatch</button>;
  const allTicked = checks.every((c) => ticked[c]);
  return (
    <div className="dp-form">
      <strong><Truck size={14} /> Dispatch</strong>
      <div className="dp-grid">
        <label>How it goes<select className="input" value={f.mode} onChange={set("mode")}><option value="TRANSPORTER">Transporter</option><option value="OWN_VEHICLE">Own vehicle</option><option value="CUSTOMER_PICKUP">Customer pickup</option></select></label>
        <label>Transporter<input className="input" value={f.transporter} onChange={set("transporter")} /></label>
        <label>Vehicle no.<input className="input" value={f.vehicleNumber} onChange={(e) => setF({ ...f, vehicleNumber: e.target.value.toUpperCase() })} /></label>
        <label>Driver<input className="input" value={f.driverName} onChange={set("driverName")} /></label>
        <label>Driver's phone<input className="input" value={f.driverPhone} onChange={set("driverPhone")} /></label>
        <label>LR no.<input className="input" value={f.lrNumber} onChange={set("lrNumber")} /></label>
        <label>LR date & time<input className="input" type="datetime-local" value={f.lrDate} onChange={set("lrDate")} /></label>
        <label>E-way bill no.<input className="input" inputMode="numeric" value={f.ewayBillNumber} onChange={set("ewayBillNumber")} /></label>
        {!f.ewayBillNumber && <label>No e-way bill because…<input className="input" value={f.ewayExemptReason} onChange={set("ewayExemptReason")} placeholder="only if none is needed" /></label>}
        <label>Freight (₹)<input className="input" inputMode="decimal" value={f.freightCost} onChange={set("freightCost")} /></label>
      </div>
      <div className="dp-grid">
        {f.packages.map((p, i) => (
          <label key={i}>Package {i + 1}<input className="input" placeholder="contents" value={p.contents} onChange={(e) => setF({ ...f, packages: f.packages.map((x, j) => (j === i ? { ...x, contents: e.target.value, packageNo: String(i + 1) } : x)) })} />
            <input className="input" placeholder="weight kg" value={p.weightKg} onChange={(e) => setF({ ...f, packages: f.packages.map((x, j) => (j === i ? { ...x, weightKg: e.target.value } : x)) })} /></label>
        ))}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setF({ ...f, packages: [...f.packages, { packageNo: String(f.packages.length + 1), contents: "", weightKg: "" }] })}>+ package</button>
      </div>
      <div>{checks.map((c) => <label key={c} className="dp-check"><input type="checkbox" checked={Boolean(ticked[c])} onChange={(e) => setTicked({ ...ticked, [c]: e.target.checked })} /> {c}</label>)}</div>
      <label className="dp-check" style={{ display: "grid" }}>Remarks<textarea className="input" rows={2} value={f.remarks} onChange={set("remarks")} /></label>
      {error && <div className="dp-error" role="alert">{error}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
        <button className="btn btn--primary" disabled={busy || !allTicked || !f.vehicleNumber} onClick={submit}>{busy ? "Dispatching…" : "Dispatch and close the work order"}</button>
      </div>
    </div>
  );
}
