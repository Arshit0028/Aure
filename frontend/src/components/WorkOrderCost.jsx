import { Fragment, useEffect, useState } from "react";
import { Calculator, Lock, Unlock, Save } from "lucide-react";
import { api } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton, fmtMoney, fmtDateTime } from "./primitives.jsx";
import ItemCell from "./ItemCell.jsx";
import "../styles/costing.css";

/**
 * The work order's cost, as the costing and purchase desks state it.
 *
 * Production decides the material (the BOM on the work order) — the quantities
 * here are read from it and are not editable. Material prices itself
 * automatically and keeps moving with the plant: what was issued (batch cost),
 * batches in stock (oldest first), then the open PO or latest purchase price.
 * Purchase can override a rate; costing enters every other cost and finalises.
 * Renders nothing for someone who may not see costs.
 */
export const COST_STATUS = {
  NOT_STARTED: ["Not started", "cr-pill--new"],
  OPEN: ["Being costed", "cr-pill--work"],
  FINAL: ["Finalised", "cr-pill--done"],
};
export const CostPill = ({ status }) => <span className={`cr-pill ${COST_STATUS[status]?.[1] || ""}`}>{COST_STATUS[status]?.[0] || status}</span>;

const BASIS = [
  { value: "AMOUNT", label: "Amount (₹)" },
  { value: "PCT_OF_MATERIAL", label: "% of material" },
  { value: "PCT_OF_WORKS_COST", label: "% of works cost" },
];
const errOf = (e) => e?.response?.data?.error?.message || e?.message || "Something went wrong";

export default function WorkOrderCost({ woId, showHeader = false, onSaved }) {
  const { can } = useAuth();
  const toast = useToast();
  const mayRead = can("costing.read", "purchase.read", "accounts.read", "profit.read");
  const mayRate = can("purchase.update", "costing.update");
  const mayHeads = can("costing.update");
  const mayReopen = can("costing.approve");
  const { data: v, loading, reload } = useResource(mayRead && woId ? `/wo-costing/work-orders/${woId}` : null);
  const [rates, setRates] = useState({});
  const [editingHeads, editHeads] = useState(false);
  const [editingRates, editRates] = useState(false);
  const [heads, setHeads] = useState([]);
  const [busy, setBusy] = useState(false);
  const [openLine, setOpenLine] = useState(null);

  /* Prices follow stock and purchases, so the sheet re-prices itself while it is open. */
  useEffect(() => {
    if (!mayRead || !woId) return undefined;
    const t = setInterval(() => { if (document.visibilityState === "visible") reload(); }, 60000);
    return () => clearInterval(t);
  }, [mayRead, woId, reload]);

  useEffect(() => {
    if (!v) return;
    /* The input holds only a manual override; blank means "priced automatically". */
    if (!editingRates) setRates(Object.fromEntries(v.lines.map((l) => [l.item, l.manualRate == null ? "" : String(l.manualRate)])));
    if (!editingHeads) setHeads(v.heads.map((h) => ({ ...h, value: String(h.value ?? 0) })));
  }, [v, editingHeads, editingRates]);

  if (!mayRead) return null;
  if (loading && !v) return <Panel title="Work order cost"><Skeleton height={120} /></Panel>;
  if (!v || String(v.workOrder._id) !== String(woId)) return null;

  const open = v.status !== "FINAL";
  const call = async (fn, done, reset) => {
    setBusy(true);
    try { await fn(); toast.success(done); await reload(); reset?.(false); onSaved?.(); } catch (e) { toast.error(errOf(e)); } finally { setBusy(false); }
  };
  const dirtyRates = v.lines.filter((l) => (rates[l.item] ?? "") !== (l.manualRate == null ? "" : String(l.manualRate)));
  const saveRates = () => call(() => api.put(`/wo-costing/work-orders/${woId}/material-rates`, {
    rates: dirtyRates.map((l) => ({ item: l.item, rate: rates[l.item] === "" ? null : Number(rates[l.item]) })),
  }), "Rates saved", editRates);
  const useAuto = (item) => call(() => api.put(`/wo-costing/work-orders/${woId}/material-rates`, { rates: [{ item, rate: null }] }), "Back to the automatic price");
  const saveHeads = () => call(() => api.put(`/wo-costing/work-orders/${woId}/heads`, {
    heads: heads.map((h) => ({ key: h.key, basis: h.basis, value: Number(h.value || 0), note: h.note })),
  }), "Costs saved", editHeads);
  const s = v.summary;

  return (
    <Panel
      title={<><Calculator size={15} /> WO estimate / approved baseline {showHeader ? `— ${v.workOrder.number}` : ""} <CostPill status={v.status} /></>}
      actions={
        <>
          {open && mayHeads && (
            <button className="btn btn--primary btn--sm" disabled={busy || editingHeads || !v.canFinalise || dirtyRates.length > 0}
              title={!v.canFinalise ? "Every material needs a rate first" : dirtyRates.length ? "Save the rates first" : ""}
              onClick={() => { const note = window.prompt("Finalise this work order's estimate? Note (optional):", ""); if (note !== null) call(() => api.post(`/wo-costing/work-orders/${woId}/finalise`, { note }), "Cost finalised"); }}>
              <Lock size={13} /> Finalise estimate
            </button>
          )}
          {!open && mayReopen && (
            <button className="btn btn--ghost btn--sm" disabled={busy}
              onClick={() => { const reason = window.prompt("Why reopen the finalised cost? (kept in the audit log)"); if (reason && reason.trim().length >= 5) call(() => api.post(`/wo-costing/work-orders/${woId}/reopen`, { reason }), "Cost reopened"); else if (reason !== null) toast.error("Give a reason of at least 5 characters."); }}>
              <Unlock size={13} /> Reopen
            </button>
          )}
        </>
      }
    >
      {showHeader && (
        <div className="muted cr-small" style={{ marginBottom: 8 }}>
          {v.workOrder.item?.name} — {v.workOrder.item?.sku} · {v.workOrder.quantity} off{v.workOrder.salesOrderNumber ? ` · ${v.workOrder.salesOrderNumber}` : ""}
        </div>
      )}
      {v.ledgerCheck&&<div className={v.ledgerCheck.ok?'s-nudge':'s-nudge s-nudge--warn'} style={{marginBottom:10}}>Posted actual material: <b>{fmtMoney(v.ledgerCheck.actual)}</b> · {v.ledgerCheck.ok?'Matches WO recorded cost':`Reconciliation difference ${fmtMoney(v.ledgerCheck.difference)} — review before finalising`}</div>}
      {v.stale && <div className="s-nudge s-nudge--warn" style={{ marginBottom: 10 }}>{v.staleNote}</div>}
      {v.final && (
        <div className="muted cr-small" style={{ marginBottom: 8 }}>
          Finalised by {v.final.by} · {fmtDateTime(v.final.at)} at {fmtMoney(v.final.summary.totalCost)}.
          {" "}Live now {fmtMoney(v.final.liveTotal)}
          {v.final.drift ? <strong className={v.final.drift > 0 ? "cr-late" : "ok-text"}> ({v.final.drift > 0 ? "+" : ""}{fmtMoney(v.final.drift)} since finalising)</strong> : " (no change)"}
        </div>
      )}
      <div className="muted cr-small" style={{ marginBottom: 8 }}>
        Priced {fmtDateTime(v.pricedAt)} from issued batches, stock batches, open POs and the latest purchases · updates every minute{" "}
        <button className="btn btn--ghost btn--sm" disabled={loading} onClick={() => reload()}>Refresh now</button>
      </div>

      {!v.lines.length ? (
        <div className="s-nudge">No BOM on this work order yet. Production attaches it; then purchase can give the material rates.</div>
      ) : (
        <>
          <h4 className="cr-small" style={{ margin: "4px 0 6px" }}>Estimated completion cost — actual issued value plus remaining estimate</h4>
          <div className="table-wrap">
            <table className="grid-table">
              <thead><tr><th>Material</th><th className="right">Qty</th><th className="right">Estimated rate</th><th className="right">Estimated amount</th><th>Priced from</th>{open && mayRate && <th className="right">Override rate</th>}</tr></thead>
              <tbody>
                {v.lines.map((l) => (
                  <Fragment key={l.item}>
                    <tr className="is-clickable" onClick={() => setOpenLine(openLine === l.item ? null : l.item)}>
                      <td><ItemCell name={l.name} sku={l.sku} /></td>
                      <td className="right cell-num">{l.qty} {l.uom}</td>
                      <td className="right cell-num">{l.rate == null ? <span className="warn-text">not priced</span> : fmtMoney(l.rate)}</td>
                      <td className="right cell-num">{l.amount == null ? "—" : fmtMoney(l.amount)}</td>
                      <td className="cr-small">
                        {l.source === "MANUAL" ? <><span className="cr-pill cr-pill--warn">Manual</span> {l.ratedBy}{l.auto.rate != null ? <span className="muted"> · auto {fmtMoney(l.auto.rate)}</span> : null}</>
                          : l.source === "AUTO" ? <><span className="cr-pill cr-pill--done">Auto</span> <span className="muted">{[...new Set(l.auto.parts.map((p) => p.part === "IN_STOCK" && !p.source.startsWith("Unvalued") ? "stock batches" : p.part === "ISSUED" ? "issued batches" : p.source))].join(" + ")}</span></>
                          : <span className="warn-text">No verified rate{l.auto.unpricedQty ? ` for ${l.auto.unpricedQty}` : ""}</span>}
                      </td>
                      {open && mayRate && (
                        <td className="right" onClick={(e) => e.stopPropagation()}>
                          <input className="input num-input" style={{ width: 100 }} inputMode="decimal" aria-label={`Override rate for ${l.sku}`}
                            value={rates[l.item] ?? ""} placeholder={l.auto.rate != null ? String(l.auto.rate) : "rate"}
                            onChange={(e) => { editRates(true); setRates({ ...rates, [l.item]: e.target.value }); }} />
                          {l.source === "MANUAL" && <button className="btn btn--ghost btn--sm" disabled={busy || dirtyRates.length > 0} onClick={() => useAuto(l.item)}>Use auto</button>}
                        </td>
                      )}
                    </tr>
                    {openLine === l.item && (l.auto.parts.length > 0 || l.issuedMovements?.length>0) && (
                      <tr>
                        <td colSpan={open && mayRate ? 6 : 5} className="muted cr-small">
                          {l.auto.parts.map((p,i)=><div key={i}>{p.qty} {l.uom} × {fmtMoney(p.rate)} = {fmtMoney(p.value)} — {p.source}</div>)}
                          <div><b>Posted material cost: {fmtMoney(l.actualIssuedValue??0)}</b> · net posted rate {l.actualIssuedRate==null?"—":l.actualIssuedRate} · manual rates affect unissued quantity only</div>
                          {(l.issuedMovements||[]).map((m,i)=><div key={i}>{m.issue} · {m.batchNo||"Unbatched"} · {m.qty} × {fmtMoney(m.unitCost)} · {fmtMoney(m.value)} · {m.origin?.status==="VERIFIED"?m.origin.supplier?.name||"Verified supplier":`Supplier attribution ${m.origin?.status||"UNKNOWN"}`}</div>)}
                          {l.auto.unpricedQty > 0 && <div className="warn-text">{l.auto.unpricedQty} {l.uom} has no price anywhere yet</div>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          {open && mayRate && (
            <div className="cr-row" style={{ marginTop: 8 }}>
              <button className="btn btn--ghost btn--sm" disabled={busy || !dirtyRates.length} onClick={saveRates}><Save size={13} /> Save overrides{dirtyRates.length ? ` (${dirtyRates.length})` : ""}</button>
              <span className="muted cr-small">Leave blank to keep the automatic price. Click a row to see how it was priced.</span>
            </div>
          )}
        </>
      )}

      <h4 className="cr-small" style={{ margin: "14px 0 6px" }}>Labour, machine and overheads · per work order</h4>
      <div className="table-wrap">
        <table className="grid-table">
          <thead><tr><th>Cost</th><th>Basis</th><th className="right">Value</th><th className="right">Amount</th></tr></thead>
          <tbody>
            {heads.map((h, i) => {
              const amount = s.heads?.find((x) => x.key === h.key)?.amount ?? 0;
              const edit = open && mayHeads;
              return (
                <tr key={h.key}>
                  <td>{h.label}</td>
                  <td>{edit ? (
                    <select className="input" value={h.basis} aria-label={`${h.label} basis`} onChange={(e) => { editHeads(true); setHeads(heads.map((y, j) => j === i ? { ...y, basis: e.target.value } : y)); }}>
                      {BASIS.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
                    </select>
                  ) : BASIS.find((b) => b.value === h.basis)?.label}</td>
                  <td className="right">{edit ? (
                    <input className="input num-input" style={{ width: 110 }} inputMode="decimal" aria-label={`${h.label} value`} value={h.value}
                      onChange={(e) => { editHeads(true); setHeads(heads.map((y, j) => j === i ? { ...y, value: e.target.value } : y)); }} />
                  ) : h.value}</td>
                  <td className="right cell-num">{fmtMoney(amount)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {open && mayHeads && (
        <div className="cr-row" style={{ marginTop: 8 }}>
          <button className="btn btn--ghost btn--sm" disabled={busy} onClick={saveHeads}><Save size={13} /> Save costs</button>
          {mayReopen && v.hasSavedHeads && <button type="button" className="btn btn--ghost btn--sm"
            disabled={busy || editingHeads}
            onClick={() => {
              if (window.confirm("Use this work order’s saved labour and overhead values for all estimates without saved charges in this plant? Existing saved and final costs stay unchanged.")) {
                call(() => api.put(`/wo-costing/work-orders/${woId}/plant-defaults`, {}), "Plant defaults saved");
              }
            }}>Set as plant defaults</button>}
          <span className="muted cr-small">{v.usingDefaults ? "Using plant defaults. Save costs to override them for this work order." : "Save costs before finalising."}</span>
        </div>
      )}

      <table className="grid-table" style={{ marginTop: 14 }}>
        <tbody>
          <tr><td>Material</td><td className="right cell-num">{fmtMoney(s.material)}</td></tr>
          <tr><td>Other costs</td><td className="right cell-num">{fmtMoney(s.other)}</td></tr>
          <tr className="is-strong"><td>Total work order cost</td><td className="right cell-num">{fmtMoney(s.totalCost)}</td></tr>
          <tr><td>Cost per unit ({v.workOrder.quantity} off)</td><td className="right cell-num">{fmtMoney(s.unitCost)}</td></tr>
        </tbody>
      </table>
      {open && s.unpricedLines > 0 && <div className="muted cr-small" style={{ marginTop: 6 }}>{s.unpricedLines} material(s) have no stock, open PO or purchase history to price them — the total is understated until purchase enters a rate.</div>}
    </Panel>
  );
}
