import { receiptRows } from "../../components/receiptLines.js";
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
  const [closeShort, setCloseShort] = useState(false);
  const [saveErr, setSaveErr] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { get("/masters/warehouses", undefined, { silent: true }).then((r) => setWarehouses(r.data || [])).catch(() => {}); }, []);
  const lookup = async (n = number) => {
    if (!n.trim()) return;
    setLooking(true); setLookErr(null); setGate(null); setSaveErr(null); setCloseShort(false);
    try {
      const { data } = await P2P.gateLookup(n.trim());
      setGate(data);
      setWarehouse(idOf(data.warehouse) || "");
      setRows(Object.fromEntries((data.lines || []).filter((l) => l.toCount > 0).map((l) => [idOf(l._id), { counted: "", rejected: "", reason: "", batchNo: "" }])));
    } catch (e) { setLookErr(errText(e)); } finally { setLooking(false); }
  };
  useEffect(() => { if (params.get("number")) lookup(params.get("number")); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (gate?.lines || []).filter((l) => l.toCount > 0);
  const issues = [];
  for (const l of open) {
    const r = rows[idOf(l._id)] || {};
    const c = Number(r.counted || 0); const rej = Number(r.rejected || 0);
    if (!Number.isFinite(c) || c > l.toCount) issues.push(`${l.item?.sku}: enter at most ${l.toCount} for this delivery.`);
    if (rej < 0 || !Number.isFinite(rej)) issues.push(`${l.item?.sku}: check the rejected quantity.`);
    if (c < 0) issues.push(`${l.item?.sku}: counted cannot be negative.`);
    if (!l.inspectionRequired && rej > 0 && rej > c) issues.push(`${l.item?.sku}: rejected is more than counted.`);
    if (!l.inspectionRequired && rej > 0 && String(r.reason || "").trim().length < 3) issues.push(`${l.item?.sku}: say why ${rej} is rejected.`);
  }
  const counted = open.filter((l) => Number(rows[idOf(l._id)]?.counted) > 0);
  const hasPartial = open.some((l) => {
    const c = Number(rows[idOf(l._id)]?.counted || 0);
    return c < Number(l.toCount || 0) - 0.0005;
  });
  if (gate && !counted.length && !closeShort) issues.push("Enter the counted quantity for at least one line.");
  if (gate && !warehouse) issues.push("Choose the store the material goes into.");

  const save = async () => {
    setBusy(true); setSaveErr(null);
    try {
      const sendLines = open
        .filter((l) => closeShort || Number(rows[idOf(l._id)]?.counted) > 0)
        .map((l) => {
          const r = rows[idOf(l._id)] || {};
          return {
            gateEntryLine: l._id,
            countedQty: r3(r.counted || 0),
            rejectedQty: l.inspectionRequired ? 0 : r3(r.rejected || 0),
            rejectionReason: r.reason || undefined,
            closeShort,
          };
        });
      const { data, meta } = await P2P.grnFromGate({
        gateEntryNumber: gate.number,
        warehouse,
        closeShort,
        lines: sendLines,
      });
      const grn = data?.grn || data;
      toast.success(meta?.message || (grn?._id ? `${grn.number} created from ${gate.number}${grn.qcStatus === "PENDING" ? " — waiting on quality inspection" : ""}` : `${gate.number} updated`));
      if (grn?._id) navigate(`/inventory/grns/${grn._id}`);
      else navigate("/inventory/gate-entries");
    } catch (e) { setSaveErr(errText(e)); } finally { setBusy(false); }
  };

  const reopenableLines = (gate?.lines || []).filter((l) => Number(l.reopenableQty || 0) > 0);
  const canReopen = Boolean(gate && !open.length && Number(gate.reopenableQty || 0) > 0);

  const reopenGate = async () => {
    if (!gate?._id) return;
    setBusy(true); setSaveErr(null);
    try {
      const { data } = await P2P.reopenGateEntry(gate._id, "Reopened partial balance for GRN receipt");
      toast.success(`${gate.number} reopened (${fmtNum(data?.reopenedQty || gate.reopenableQty)} pending ready for GRN)`);
      await lookup(gate.number);
    } catch (e) { setSaveErr(errText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <Link to="/inventory/grns" className="dsk-back muted"><ArrowLeft size={14} /> Goods receipts</Link>
      <PageHeader eyebrow="Store · Purchase" title="Goods receipt from gate entry"
        subtitle="Record the counted quantity from the gate entry. Partial receipts keep the remaining balance open on the gate entry for subsequent GRNs, or close short to release pending quantity back to the PO for a future truck." />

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
            {!open.length && canReopen && (
              <div style={{ padding: 16 }}>
                <div className="banner tone-warn" style={{ marginBottom: 12 }}>
                  <strong>{gate.number} was closed after a partial receipt, but {fmtNum(gate.reopenableQty)} unit(s) are still pending on {gate.purchaseOrder?.number}.</strong>
                  <div className="cr-small" style={{ marginTop: 4 }}>
                    Reopen this gate entry to receive the pending quantity against {gate.number}, or log a new gate entry if the balance arrived on another vehicle.
                  </div>
                </div>
                <div className="table-wrap" style={{ marginBottom: 12 }}>
                  <table className="grid-table dsk-table">
                    <thead><tr><th>Item</th><th className="num">On documents</th><th className="num">Already received</th><th className="num">Marked short</th><th className="num">Pending on PO (reopenable)</th></tr></thead>
                    <tbody>
                      {reopenableLines.map((l) => (
                        <tr key={idOf(l._id)}>
                          <td><b className="mono-xs">{l.item?.sku}</b> {l.item?.name || l.description}</td>
                          <td className="num">{fmtNum(l.documentQty)}</td>
                          <td className="num">{fmtNum(l.receivedQty || 0)}</td>
                          <td className="num">{fmtNum(l.closedUnreceived || l.discrepancyQty || 0)}</td>
                          <td className="num"><strong>{fmtNum(l.reopenableQty)}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {saveErr && <div className="pc-inline-err" role="alert" style={{ marginBottom: 10 }}><CircleAlert size={15} /> {saveErr}</div>}
                <div className="dsk-actions" style={{ justifyContent: "flex-end", gap: 8 }}>
                  {gate.purchaseOrder?._id && (
                    <Link className="btn" to={`/inventory/gate-entries?po=${encodeURIComponent(gate.purchaseOrder._id)}`}>
                      Log new gate entry for {gate.purchaseOrder.number}
                    </Link>
                  )}
                  <button className="btn btn-signal" disabled={busy} onClick={reopenGate}>
                    {busy ? "Reopening…" : `Reopen ${fmtNum(gate.reopenableQty)} pending qty for GRN`}
                  </button>
                </div>
              </div>
            )}
            {!open.length && !canReopen && (
              <div style={{ padding: 16 }}>
                <EmptyState
                  title="Nothing left to count on this gate entry"
                  body={Number(gate.poReceivableTotal || 0) > 0
                    ? `Everything declared on ${gate.number} has already been counted, and ${gate.purchaseOrder?.number || "the PO"} still has ${fmtNum(gate.poReceivableTotal)} receivable for the next delivery.`
                    : `Everything on ${gate.number} has been received.`}
                  action={Number(gate.poReceivableTotal || 0) > 0 && gate.purchaseOrder?._id ? (
                    <Link className="btn btn-signal" to={`/inventory/gate-entries?po=${encodeURIComponent(gate.purchaseOrder._id)}`}>
                      Log new gate entry for {gate.purchaseOrder.number}
                    </Link>
                  ) : null}
                />
              </div>
            )}
            {Boolean(gate.lines?.length || gate.poLines?.length) && (
              <div className="table-wrap">
                <p>All PO lines are shown. Enter only what you counted on this delivery. Blank quantities stay open unless you close the balance short.</p><table className="grid-table dsk-table">
                <thead><tr><th>PO line / item</th><th>Ordered</th><th>PO accepted</th><th>PO pending</th><th>On documents</th><th>Counted here</th><th>Left here</th><th>Counted now</th><th>Rejected</th><th>Rejection reason</th></tr></thead>
                <tbody>{receiptRows(gate.poLines, gate.lines).map(({ line: l, po, number }) => {
                  const cells = <>
                    <td data-label="Ordered">{po?.ordered ?? "—"}</td>
                    <td data-label="PO accepted">{po?.accepted ?? "—"}</td>
                    <td data-label="PO pending">{po?.pending ?? "—"}</td>
                  </>;
                  if (!l || !(l.toCount > 0)) return (
                    <tr key={l?._id || po._id}>
                      <td data-label="Item">{number} {po?.sku || l?.item?.sku} {po?.description || l?.item?.name}</td>
                      {cells}
                      <td data-label="On documents">{l?.documentQty ?? "—"}</td>
                      <td data-label="Counted here">{l?.receivedQty ?? "—"}</td>
                      <td colSpan={4}>{l ? "No open quantity here" : po.pending > 0 ? "Outside this delivery" : "Settled"}</td>
                    </tr>
                  );
                  const id = idOf(l._id); const r = rows[id] || {};
                  const set = (k, v) => setRows((x) => ({ ...x, [id]: { ...x[id], [k]: v } }));
                  const rejBad = !l.inspectionRequired && Number(r.rejected || 0) > Number(r.counted || 0);
                  return (
                    <tr key={id}>
                      <td data-label="Item">{number} <b className="mono-xs">{l.item?.sku}</b> {l.item?.name}
                        {l.inspectionRequired && <div><span className="pc-tag pc-tag--warn"><ShieldCheck size={11} /> goes to quality inspection</span></div>}</td>
                      {cells}
                      <td data-label="On documents" className="num">{fmtNum(l.documentQty)}</td>
                      <td data-label="Counted here" className="num">{fmtNum(l.receivedQty || 0)}</td>
                      <td data-label="Left here" className="num"><strong>{fmtNum(l.toCount)}</strong></td>
                      <td data-label="Counted now" className="num"><input className="input pc-num" type="number" min="0" max={l.toCount} step="any" inputMode="decimal" value={r.counted ?? ""} onChange={(e) => set("counted", e.target.value)} aria-label={`Counted ${l.item?.sku}`} /></td>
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
            {open.length > 0 && (
              <div style={{ padding: "10px 14px" }}>
                {hasPartial && (
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "8px 10px", marginBottom: 10, borderRadius: 8, background: "var(--surface-2, #f8fafc)", border: "1px solid var(--line)", fontSize: 13, cursor: "pointer" }}>
                    <input type="checkbox" checked={closeShort} onChange={(e) => setCloseShort(e.target.checked)} style={{ marginTop: 2 }} />
                    <span>
                      <strong>Vehicle delivered short — close remaining balance on {gate.number}</strong>
                      <div className="muted cr-small">
                        {closeShort
                          ? "Uncounted quantity will be recorded as a short delivery on this vehicle and released back to the PO so a future truck / new gate entry can receive it."
                          : "Leave unchecked to keep the remaining quantity open on this gate entry so you can create another GRN from it later."}
                      </div>
                    </span>
                  </label>
                )}
                {issues.length > 0 && <ul className="pc-issues">{issues.map((i) => <li key={i}>{i}</li>)}</ul>}
                {saveErr && <div className="pc-inline-err" role="alert"><CircleAlert size={15} /> {saveErr}</div>}
                <div className="dsk-actions" style={{ justifyContent: "flex-end", marginTop: 10 }}>
                  <button className="btn btn-signal" style={{ minHeight: 44 }} disabled={busy || issues.length > 0 || !open.length} onClick={save}>{busy ? "Creating…" : "Create GRN"}</button>
                </div>
                <p className="hint">Batch numbers are assigned automatically: each line&apos;s batch is the GRN number (GRN/2026/00008; a repeated item gets -2, -3). Partial counts keep the pending quantity open on the gate entry for the next GRN unless you tick &ldquo;Vehicle delivered short&rdquo;.</p>
              </div>
            )}
          </Panel>
        </motion.div>
      )}
    </>
  );
}
