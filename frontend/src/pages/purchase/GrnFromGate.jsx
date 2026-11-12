import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, CircleAlert, ScanLine, Search, ShieldCheck, Truck } from "lucide-react";
import { get } from "../../api/client.js";
import { useToast } from "../../context/ToastContext.jsx";
import { PageHeader, Panel, Field, TextInput, EmptyState, fmtDate, fmtNum } from "../../components/primitives.jsx";
import { P2P, errText, idOf, r3 } from "./p2p.js";
import "../../styles/dispatch.css";
import "../../styles/procurement.css";

/**
 * Purchase › Goods receipt from a gate entry.
 *
 * The store's gate entry records only that the vehicle arrived and what its
 * documents say — no GRN, no stock. Purchase looks the arrival up by its gate
 * entry NUMBER and creates the GRN: counted quantity per line (a part of the
 * delivery may be counted now and the rest later), and for lines that do not
 * go to quality inspection, what was rejected on receipt and why.
 *
 * Lines that need inspection are accepted / rejected by Quality. Only accepted
 * quantity reaches stock, and only when the GRN is posted.
 */
export default function GrnFromGate() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const reduce = useReducedMotion();
  const [number, setNumber] = useState(params.get("number") || "");
  const [gate, setGate] = useState(null);
  const [lookErr, setLookErr] = useState(null);
  const [looking, setLooking] = useState(false);
  const [warehouses, setWarehouses] = useState([]);
  const [warehouse, setWarehouse] = useState("");
  const [rows, setRows] = useState({}); // gateLineId → { counted, rejected, reason, batchNo }
  const [saveErr, setSaveErr] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { get("/masters/warehouses", undefined, { silent: true }).then((r) => setWarehouses(r.data || [])).catch(() => {}); }, []);
  const lookup = async (n = number) => {
    if (!n.trim()) return;
    setLooking(true); setLookErr(null); setGate(null); setSaveErr(null);
    try {
      const { data } = await P2P.gateLookup(n.trim());
      setGate(data);
      setWarehouse(idOf(data.warehouse) || "");
      setRows(Object.fromEntries((data.lines || []).filter((l) => l.toCount > 0).map((l) => [idOf(l._id), { counted: String(l.toCount), rejected: "", reason: "", batchNo: "" }])));
    } catch (e) { setLookErr(errText(e)); } finally { setLooking(false); }
  };
  useEffect(() => { if (params.get("number")) lookup(params.get("number")); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (gate?.lines || []).filter((l) => l.toCount > 0);
  const issues = [];
  for (const l of open) {
    const r = rows[idOf(l._id)] || {};
    const c = Number(r.counted || 0); const rej = Number(r.rejected || 0);
    if (c < 0) issues.push(`${l.item?.sku}: counted cannot be negative.`);
    if (!l.inspectionRequired && rej > 0 && rej > c) issues.push(`${l.item?.sku}: rejected is more than counted.`);
    if (!l.inspectionRequired && rej > 0 && String(r.reason || "").trim().length < 3) issues.push(`${l.item?.sku}: say why ${rej} is rejected.`);
  }
  const counted = open.filter((l) => Number(rows[idOf(l._id)]?.counted) > 0);
  if (gate && !counted.length) issues.push("Enter the counted quantity for at least one line.");
  if (gate && !warehouse) issues.push("Choose the store the material goes into.");

  const save = async () => {
    setBusy(true); setSaveErr(null);
    try {
      const { data } = await P2P.grnFromGate({
        gateEntryNumber: gate.number, warehouse,
        lines: open.map((l) => {
          const r = rows[idOf(l._id)] || {};
          return { gateEntryLine: l._id, countedQty: r3(r.counted || 0), rejectedQty: l.inspectionRequired ? 0 : r3(r.rejected || 0), rejectionReason: r.reason || undefined };
        }),
      });
      const grn = data?.grn || data;
      toast.success(`${grn.number} created from ${gate.number}${grn.qcStatus === "PENDING" ? " — waiting on quality inspection" : ""}`);
      navigate(`/inventory/grns/${grn._id}`);
    } catch (e) { setSaveErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <Link to="/inventory/grns" className="dsk-back muted"><ArrowLeft size={14} /> Goods receipts</Link>
      <PageHeader eyebrow="Purchase" title="Goods receipt from gate entry"
        subtitle="The store records the arrival at the gate. Purchase creates the GRN from the gate entry number; only accepted quantity reaches stock, when the GRN is posted." />

      <Panel>
        <form className="queue-bar" style={{ padding: 0 }} onSubmit={(e) => { e.preventDefault(); lookup(); }}>
          <label className="queue-search" style={{ flex: 1 }}><ScanLine size={14} aria-hidden="true" /><span className="sr-only">Gate entry number</span>
            <input className="input" placeholder="Gate entry number, e.g. GE/2026/00006" value={number} onChange={(e) => setNumber(e.target.value)} autoFocus /></label>
          <button className="btn btn-signal" type="submit" disabled={looking || !number.trim()} style={{ minHeight: 40 }}><Search size={14} /> {looking ? "Looking…" : "Find"}</button>
        </form>
        {lookErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {lookErr}</div>}
      </Panel>

      {gate && (
        <motion.div initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }} className="stack" style={{ marginTop: 14 }}>
          <Panel title={<span><Truck size={15} style={{ verticalAlign: -2 }} /> {gate.number}</span>}>
            <dl className="kv">
              <dt>Supplier</dt><dd>{gate.supplier?.name || "—"}</dd>
              <dt>Purchase order</dt><dd>{gate.purchaseOrder?._id ? <Link className="mono" to={`/purchase/orders/${gate.purchaseOrder._id}`}>{gate.purchaseOrder.number}</Link> : "—"}</dd>
              <dt>Arrived</dt><dd>{fmtDate(gate.inAt || gate.date || gate.createdAt)}{gate.vehicleNumber ? ` · ${gate.vehicleNumber}` : ""}</dd>
              <dt>Supplier invoice / DC</dt><dd>{[gate.supplierInvoiceNo, gate.supplierDcNumber].filter(Boolean).join(" · ") || "—"}</dd>
            </dl>
            <Field label="Into store *">
              <select className="select" aria-label="Into store" value={warehouse} onChange={(e) => setWarehouse(e.target.value)} style={{ maxWidth: 360 }}>
                <option value="">Choose…</option>
                {warehouses.map((w) => <option key={w._id} value={w._id}>{w.code} — {w.name}</option>)}
              </select>
            </Field>
          </Panel>

          <Panel title="Count" padded={false}>
            {!open.length && <EmptyState title="Nothing left to count" body={`Everything on ${gate.number} has been received.`} />}
            {open.length > 0 && (
              <div className="table-wrap"><table className="grid-table dsk-table">
                <thead><tr><th>Item</th><th className="num">On documents</th><th className="num">Already received</th><th className="num">Counted now</th><th className="num">Rejected</th><th>Rejection reason</th></tr></thead>
                <tbody>{open.map((l) => {
                  const id = idOf(l._id); const r = rows[id] || {};
                  const set = (k, v) => setRows((x) => ({ ...x, [id]: { ...x[id], [k]: v } }));
                  const rejBad = !l.inspectionRequired && Number(r.rejected || 0) > Number(r.counted || 0);
                  return (
                    <tr key={id}>
                      <td data-label="Item"><b className="mono-xs">{l.item?.sku}</b> {l.item?.name}
                        {l.inspectionRequired && <div><span className="pc-tag pc-tag--warn"><ShieldCheck size={11} /> goes to quality inspection</span></div>}</td>
                      <td data-label="On documents" className="num">{fmtNum(l.documentQty)}</td>
                      <td data-label="Already received" className="num">{fmtNum(l.receivedQty || 0)}</td>
                      <td data-label="Counted now" className="num"><input className="input pc-num" type="number" min="0" step="any" inputMode="decimal" value={r.counted ?? ""} onChange={(e) => set("counted", e.target.value)} aria-label={`Counted ${l.item?.sku}`} /></td>
                      <td data-label="Rejected" className="num">
                        {l.inspectionRequired ? <span className="muted cr-small">at QC</span>
                          : <input className={`input pc-num${rejBad ? " is-invalid" : ""}`} type="number" min="0" step="any" inputMode="decimal" value={r.rejected ?? ""} onChange={(e) => set("rejected", e.target.value)} aria-label={`Rejected ${l.item?.sku}`} aria-invalid={rejBad || undefined} />}
                      </td>
                      <td data-label="Rejection reason">
                        {!l.inspectionRequired && Number(r.rejected) > 0 ? <input className="input" placeholder="Why rejected *" value={r.reason || ""} onChange={(e) => set("reason", e.target.value)} /> : <span className="muted cr-small">—</span>}
                      </td>
                    </tr>
                  );
                })}</tbody>
              </table></div>
            )}
            <div style={{ padding: "10px 14px" }}>
              {issues.length > 0 && <ul className="pc-issues">{issues.map((i) => <li key={i}>{i}</li>)}</ul>}
              {saveErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {saveErr}</div>}
              <div className="dsk-actions" style={{ justifyContent: "flex-end", marginTop: 10 }}>
                <button className="btn btn-signal" style={{ minHeight: 44 }} disabled={busy || issues.length > 0 || !open.length} onClick={save}>{busy ? "Creating…" : "Create GRN"}</button>
              </div>
              <p className="hint">Batch numbers are assigned automatically: each line's batch is the GRN number (GRN/2026/00008; a repeated item gets -2, -3). Issues then draw from the oldest batch first (FIFO). Short now? Count what is here; the rest stays open on the gate entry. Cancelling undelivered quantity is done on the purchase order.</p>
            </div>
          </Panel>
        </motion.div>
      )}
    </>
  );
}
