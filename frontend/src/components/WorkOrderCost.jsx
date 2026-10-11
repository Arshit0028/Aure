import { useEffect, useState } from "react";
import { Calculator, Lock, Unlock, Save } from "lucide-react";
import { api } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Panel, Skeleton, fmtMoney, fmtDateTime } from "./primitives.jsx";
import "../styles/costing.css";

/**
 * The work order's cost, as the costing and purchase desks state it.
 *
 * Production decides the material (the BOM on the work order) — the quantities
 * here are read from it and are not editable. Purchase enters the rate of each
 * material; costing enters every other cost and finalises. Renders nothing for
 * someone who may not see costs.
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

export default function WorkOrderCost({ woId, showHeader = false }) {
  const { can } = useAuth();
  const toast = useToast();
  const mayRead = can("costing.read", "purchase.read", "accounts.read", "profit.read");
  const mayRate = can("purchase.update", "costing.update");
  const mayHeads = can("costing.update");
  const mayReopen = can("costing.approve");
  const { data: v, loading, reload } = useResource(mayRead && woId ? `/wo-costing/work-orders/${woId}` : null);
  const [rates, setRates] = useState({});
  const [heads, setHeads] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!v) return;
    setRates(Object.fromEntries(v.lines.map((l) => [l.item, l.rate == null ? "" : String(l.rate)])));
    setHeads(v.heads.map((h) => ({ ...h, value: String(h.value ?? 0) })));
  }, [v]);

  if (!mayRead) return null;
  if (loading && !v) return <Panel title="Work order cost"><Skeleton height={120} /></Panel>;
  if (!v) return null;

  const open = v.status !== "FINAL";
  const call = async (fn, done) => {
    setBusy(true);
    try { await fn(); toast.success(done); await reload(); } catch (e) { toast.error(errOf(e)); } finally { setBusy(false); }
  };
  const dirtyRates = v.lines.filter((l) => (rates[l.item] ?? "") !== (l.rate == null ? "" : String(l.rate)));
  const saveRates = () => call(() => api.put(`/wo-costing/work-orders/${woId}/material-rates`, {
    rates: dirtyRates.map((l) => ({ item: l.item, rate: rates[l.item] === "" ? null : Number(rates[l.item]) })),
  }), "Material rates saved");
  const saveHeads = () => call(() => api.put(`/wo-costing/work-orders/${woId}/heads`, {
    heads: heads.map((h) => ({ key: h.key, basis: h.basis, value: Number(h.value || 0), note: h.note })),
  }), "Costs saved");
  const s = v.summary;

  return (
    <Panel
      title={<><Calculator size={15} /> Work order cost {showHeader ? `— ${v.workOrder.number}` : ""} <CostPill status={v.status} /></>}
      actions={
        <>
          {open && mayHeads && (
            <button className="btn btn--primary btn--sm" disabled={busy || !v.canFinalise || dirtyRates.length > 0}
              title={!v.canFinalise ? "Every material needs a rate first" : dirtyRates.length ? "Save the rates first" : ""}
              onClick={() => { const note = window.prompt("Finalise this work order's cost? Note (optional):", ""); if (note !== null) call(() => api.post(`/wo-costing/work-orders/${woId}/finalise`, { note }), "Cost finalised"); }}>
              <Lock size={13} /> Finalise cost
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
          {v.workOrder.item?.sku} — {v.workOrder.item?.name} · {v.workOrder.quantity} off{v.workOrder.salesOrderNumber ? ` · ${v.workOrder.salesOrderNumber}` : ""}
        </div>
      )}
      {v.stale && <div className="s-nudge s-nudge--warn" style={{ marginBottom: 10 }}>{v.staleNote}</div>}
      {v.final && <div className="muted cr-small" style={{ marginBottom: 8 }}>Finalised by {v.final.by} · {fmtDateTime(v.final.at)}</div>}

      {!v.lines.length ? (
        <div className="s-nudge">No BOM on this work order yet. Production attaches it; then purchase can give the material rates.</div>
      ) : (
        <>
          <h4 className="cr-small" style={{ margin: "4px 0 6px" }}>Material — quantities from production's BOM, rates from purchase</h4>
          <div className="table-wrap">
            <table className="grid-table">
              <thead><tr><th>Material</th><th className="right">Qty</th><th className="right">Rate</th><th className="right">Amount</th><th>Rated by</th></tr></thead>
              <tbody>
                {v.lines.map((l) => {
                  const r = rates[l.item] ?? "";
                  const amount = r === "" ? null : Number(r) * l.qty;
                  return (
                    <tr key={l.item}>
                      <td><span className="mono-xs">{l.sku}</span> {l.name}</td>
                      <td className="right cell-num">{l.qty} {l.uom}</td>
                      <td className="right">
                        {open && mayRate ? (
                          <input className="input num-input" style={{ width: 110 }} inputMode="decimal" aria-label={`Rate for ${l.sku}`}
                            value={r} placeholder={l.suggested ? String(l.suggested.rate) : "rate"}
                            title={l.suggested ? `${l.suggested.source}: ${l.suggested.rate}` : "No rate on record"}
                            onChange={(e) => setRates((x) => ({ ...x, [l.item]: e.target.value }))} />
                        ) : (l.rate == null ? <span className="warn-text">not priced</span> : fmtMoney(l.rate))}
                      </td>
                      <td className="right cell-num">{amount == null ? "—" : fmtMoney(amount)}</td>
                      <td className="muted cr-small">{l.ratedBy || (l.suggested ? `hint: ${l.suggested.source}` : "")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {open && mayRate && (
            <div className="cr-row" style={{ marginTop: 8 }}>
              <button className="btn btn--ghost btn--sm" disabled={busy || !dirtyRates.length} onClick={saveRates}><Save size={13} /> Save rates{dirtyRates.length ? ` (${dirtyRates.length})` : ""}</button>
              <button className="btn btn--ghost btn--sm" disabled={busy || !v.lines.some((l) => l.suggested && (rates[l.item] ?? "") === "")}
                onClick={() => setRates((x) => ({ ...x, ...Object.fromEntries(v.lines.filter((l) => l.suggested && (x[l.item] ?? "") === "").map((l) => [l.item, String(l.suggested.rate)])) }))}>
                Fill blanks from last known rates
              </button>
            </div>
          )}
        </>
      )}

      <h4 className="cr-small" style={{ margin: "14px 0 6px" }}>Other costs — from costing</h4>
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
                    <select className="input" value={h.basis} aria-label={`${h.label} basis`} onChange={(e) => setHeads((x) => x.map((y, j) => (j === i ? { ...y, basis: e.target.value } : y)))}>
                      {BASIS.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
                    </select>
                  ) : BASIS.find((b) => b.value === h.basis)?.label}</td>
                  <td className="right">{edit ? (
                    <input className="input num-input" style={{ width: 110 }} inputMode="decimal" aria-label={`${h.label} value`} value={h.value}
                      onChange={(e) => setHeads((x) => x.map((y, j) => (j === i ? { ...y, value: e.target.value } : y)))} />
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
          <span className="muted cr-small">Totals update after saving.</span>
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
      {open && s.unpricedLines > 0 && <div className="muted cr-small" style={{ marginTop: 6 }}>{s.unpricedLines} material(s) not priced yet — the total is understated until purchase gives every rate.</div>}
    </Panel>
  );
}
