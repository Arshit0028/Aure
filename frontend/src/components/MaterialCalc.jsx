import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, XCircle, Info, Calculator } from "lucide-react";
import { post } from "../api/client.js";
import { fmtNum } from "./primitives.jsx";
import "../styles/material-plan.css";

/**
 * How a work-order component's required quantity was reached, and whether the
 * work order still matches its BOM. Both read figures the server worked out
 * (services/bomRequirement.js, services/woMaterialPlan.js); nothing here
 * recalculates a quantity — a screen that does its own arithmetic is a second
 * answer that can disagree with the first.
 */

const n = (v, d = 6) => fmtNum(v, d);

/** The steps: BOM quantity → per unit → × work order → + scrap → unit conversion → rounded up. */
export function CalcBreakdown({ calc, uom, requiredQty }) {
  if (!calc) return null;
  if (calc.basis === "LEGACY") {
    return (
      <div className="mp-calc">
        <div className="mp-calc__note">
          Worked out before exact scaling (BOM quantity × {n(calc.woQty, 4)}
          {calc.scrapPct ? ` + ${n(calc.scrapPct, 3)}% scrap` : ""}, rounded to 2 decimals). The work-order screen shows whether it still
          matches the BOM, and can recalculate it exactly while nothing is issued.
        </div>
      </div>
    );
  }
  const bomUnit = calc.bomUom || uom || "";
  const converted = calc.uomFactor != null && Number(calc.uomFactor) !== 1;
  return (
    <div className="mp-calc">
      <div className="mp-calc__steps" aria-label="How the requirement was worked out">
        <span className="mp-calc__step">BOM line {Number(calc.bomLine ?? 0) + 1}: <b>{n(calc.bomQty)}</b> {bomUnit}{Number(calc.bomOutputQty) !== 1 ? ` per ${n(calc.bomOutputQty)}` : " per unit"}</span>
        {Number(calc.bomOutputQty) !== 1 && (<><span className="mp-calc__op">=</span><span className="mp-calc__step"><b>{n(calc.perUnitQty)}</b> {bomUnit} per unit</span></>)}
        <span className="mp-calc__op">×</span>
        <span className="mp-calc__step">WO qty <b>{n(calc.woQty, 4)}</b></span>
        <span className="mp-calc__op">=</span>
        <span className="mp-calc__step"><b>{n(calc.netQty)}</b> {bomUnit}</span>
        {Number(calc.scrapPct) > 0 && (
          <>
            <span className="mp-calc__op">+</span>
            <span className="mp-calc__step">scrap {n(calc.scrapPct, 3)}% <b>{n(calc.scrapQty)}</b></span>
            <span className="mp-calc__op">=</span>
            <span className="mp-calc__step"><b>{n(calc.grossQty)}</b> {bomUnit}</span>
          </>
        )}
        {converted && (
          <>
            <span className="mp-calc__op">×</span>
            <span className="mp-calc__step">{bomUnit}→{uom} <b>{n(calc.uomFactor, 9)}</b>{calc.uomVia === "ITEM" ? " (this item)" : ""}</span>
          </>
        )}
        <span className="mp-calc__op">→</span>
        <span className="mp-calc__step">required <b>{n(requiredQty)}</b> {uom}</span>
      </div>
      {Number(calc.roundingQty) > 0 ? (
        <div className="mp-calc__note">Rounded up by {n(calc.roundingQty, 9)} {uom} to the precision {uom || "this unit"} is kept in — never down, so the floor is not issued short.</div>
      ) : (
        <div className="mp-calc__note">Exact — no rounding.</div>
      )}
    </div>
  );
}

/**
 * The reconciliation of a work order against its locked BOM revision. With
 * `canRecalculate`, offers to re-explode the BOM when the work order drifted
 * and nothing has been issued (the server refuses otherwise, and logs it).
 */
export function ReconciliationBanner({ recon, workOrderId, canRecalculate = false, onChanged, compact = false }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState(null);
  if (!recon) return null;
  const ok = recon.ok;
  const legacy = (recon.lines || []).filter((l) => l.status === "LEGACY_ROUNDING").length;
  const mismatched = (recon.lines || []).some((l) => l.status === "MISMATCH");
  const conversions = recon.conversions || [];
  /* The conversion problems are answered in the form below; the list keeps everything else. */
  const blockers = conversions.length ? (recon.blockers || []).filter((b) => !/no conversion from/.test(b)) : recon.blockers || [];

  const recalc = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await post(`/workflow/work-orders/${workOrderId}/recalculate`, { reason }, { notify: "Requirement recalculated from the BOM" });
      setAsking(false);
      setReason("");
      onChanged?.();
    } catch (e) {
      setProblem(e.message || "Could not recalculate.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`mp-recon ${ok ? "mp-recon--ok" : "mp-recon--bad"}`} role={ok ? "status" : "alert"}>
      <div className="mp-recon__head">
        {ok ? <CheckCircle2 size={16} color="var(--s-good)" aria-hidden="true" /> : <XCircle size={16} color="var(--s-bad)" aria-hidden="true" />}
        <strong>{ok ? "Material reconciles with the BOM" : "Material does not reconcile with the BOM"}</strong>
        {recon.bom && (
          <span className="s-chip s-chip--neutral s-chip--sm">
            {recon.bom.number || recon.bom.code} v{recon.bom.version}{recon.bom.superseded ? " · locked (superseded)" : " · locked"}
          </span>
        )}
        {recon.basis === "ORDER_CHANGE" && <span className="s-chip s-chip--info s-chip--sm">changed for this order (approved)</span>}
        {recon.workOrder && <span className="s-muted">× {fmtNum(recon.workOrder.quantity, 4)} {recon.workOrder.uom || ""} · {(recon.lines || []).length} line(s)</span>}
        {recon.line && (
          <span className="s-muted">
            · order line {fmtNum(recon.line.planned, 4)} of {fmtNum(recon.line.ordered, 4)} on {recon.line.workOrders.length} work order{recon.line.workOrders.length === 1 ? "" : "s"}
          </span>
        )}
      </div>
      {!ok && conversions.length > 0 && (compact
        ? <div className="mp-conv__lead">{conversions.length} BOM line{conversions.length === 1 ? " is" : "s are"} in a unit the item is not stocked in — the work order screen asks for the conversion.</div>
        : <ConversionFix conversions={conversions} onSaved={onChanged} />)}
      {!ok && blockers.length > 0 && (
        <ul>
          {blockers.slice(0, compact ? 3 : 20).map((b, i) => <li key={i}>{b}</li>)}
          {compact && blockers.length > 3 && <li>…and {blockers.length - 3} more</li>}
        </ul>
      )}
      {!compact && (recon.notes || []).length > 0 && (
        <div className="mp-recon__notes">
          {recon.notes.map((t, i) => <div key={i}><Info size={12} aria-hidden="true" /> {t}</div>)}
        </div>
      )}
      {!compact && canRecalculate && !conversions.length && (mismatched || legacy > 0) && (
        <div className="mp-recon__actions">
          {!asking ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAsking(true)}>
              <Calculator size={13} /> Recalculate from BOM v{recon.bom?.version}
            </button>
          ) : (
            <>
              <input className="input" style={{ maxWidth: 320 }} placeholder="Why (kept on the audit trail)" value={reason} onChange={(e) => setReason(e.target.value)} />
              <button type="button" className="btn btn-sm btn-signal" disabled={busy || reason.trim().length < 5} onClick={recalc}>{busy ? "Recalculating…" : "Recalculate"}</button>
              <button type="button" className="btn btn-sm" onClick={() => { setAsking(false); setProblem(null); }}>Cancel</button>
            </>
          )}
          {problem && <span className="s-muted" role="alert" style={{ color: "var(--s-bad)" }}>{problem}</span>}
        </div>
      )}
      {compact && !ok && workOrderId && (
        <div className="mp-recon__actions"><Link to={`/workflow/work-orders/${workOrderId}`}>Open the work order to resolve it</Link></div>
      )}
    </div>
  );
}

/**
 * "1 NOS of RM-TRF-0055 = __ KG" for each BOM line whose unit the item is not
 * stocked in. Saved on the item (logged) and used by every BOM for it — it is
 * a fact about the item, not about this work order.
 */
function ConversionFix({ conversions, onSaved }) {
  const [vals, setVals] = useState({});
  const [busy, setBusy] = useState(null);
  const [problem, setProblem] = useState(null);
  const keyOf = (c) => `${c.item}:${c.from?._id}`;
  const save = async (c) => {
    const k = keyOf(c);
    setBusy(k);
    setProblem(null);
    try {
      await post(`/workflow/items/${c.item}/uom-conversions`, { uom: c.from?._id, factor: vals[k], note: "Set from the work order reconciliation" }, { notify: `1 ${c.from?.code} of ${c.sku} = ${vals[k]} ${c.to?.code}` });
      onSaved?.();
    } catch (e) {
      setProblem(e.message || "Could not save the conversion.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="mp-conv">
      <div className="mp-conv__lead">
        <strong>{conversions.length} BOM line{conversions.length === 1 ? " is" : "s are"} in a unit the item is not stocked in.</strong>{" "}
        Say what one of each is in the stock unit — it is saved on the item and used for every BOM. If the BOM's unit is simply a slip
        (the figure is already in the stock unit), enter 1.
      </div>
      <ul className="mp-conv__list">
        {conversions.map((c) => {
          const k = keyOf(c);
          const v = vals[k] ?? "";
          const valid = Number(v) > 0;
          return (
            <li key={k} className="mp-conv__row">
              <span className="mp-conv__what">1 <b>{c.from?.code}</b> of <span className="mono">{c.sku}</span> {c.name} =</span>
              <span className="mp-conv__input">
                <input className="input" inputMode="decimal" aria-label={`${c.to?.code} in one ${c.from?.code} of ${c.sku}`} value={v} placeholder="0.000" onChange={(e) => setVals({ ...vals, [k]: e.target.value })} />
                <b>{c.to?.code}</b>
              </span>
              <button type="button" className="btn btn-sm btn-signal" disabled={!valid || busy === k} onClick={() => save(c)}>{busy === k ? "Saving…" : "Save"}</button>
            </li>
          );
        })}
      </ul>
      {problem && <div role="alert" style={{ color: "var(--s-bad)", fontSize: 13 }}>{problem}</div>}
    </div>
  );
}

export default CalcBreakdown;
