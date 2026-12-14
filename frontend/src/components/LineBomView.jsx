import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, CircleAlert, CircleDashed, Layers } from "lucide-react";
import { api } from "../api/client.js";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "../context/ToastContext.jsx";
import { Skeleton, fmtNum } from "./primitives.jsx";
import "../styles/panel-orders.css";

/**
 * One order line's BOM, reconciled (round 115) — opened with the ▼ at the end of a sales-order line
 * or a row of the panels board, and shown on the work order.
 *
 *   a panel line   the BOQ (or quotation) for one panel = the BOM for one panel; the work orders =
 *                  the BOM × the panels on them — item by item, with the BOQ rows not matched yet;
 *   another line   the BOM per unit and for the order, each work order against its BOM;
 *   on a work order   that work order's own column: what it requires against its BOM × its quantity.
 *
 * Read-only: a difference is named for whoever owns it (a BOM revision, a work order, the order line).
 */
const n = (v, d = 6) => (v == null ? "—" : fmtNum(v, Number.isInteger(Number(v)) ? 0 : d));
const STATUS_ICON = { OK: CheckCircle2, DIFF: CircleAlert, UNMATCHED: CircleAlert, NO_BOM: CircleDashed, NONE: CircleDashed };

export const lineBomUrl = ({ soId, lineId, woId }) => (woId ? `/panel-orders/work-orders/${woId}/bom` : soId && lineId ? `/panel-orders/orders/${soId}/lines/${lineId}/bom` : null);

export default function LineBomView({ soId, lineId, woId, compact = false, data: given = null, material = null }) {
  /* `data` given: a parent already read it (the work order's panel shows the status in its title). */
  const { data: fetched, loading, error, reload } = useResource(given ? null : lineBomUrl({ soId, lineId, woId }), null, { live: ["WorkOrder", "Bom", "SalesOrder"], quiet: true });
  const data = given || fetched;
  const { can } = useAuth() || {};
  const toast = useToast();
  const [linking, setLinking] = useState(false);
  /* An approved BOM with exactly this panel's items (round 120): the line takes it — the same
     "Make BOMs" action, which uses an identical approved BOM before making a new one. */
  const useTwin = async () => {
    setLinking(true);
    try {
      const res = await api.post(`/panel-orders/orders/${data.order._id}/boms`, { lineIds: [data.line.lineId] }, { timeout: 120000 });
      const r = (res.data?.data ?? res.data)?.results?.[0];
      if (r?.state === "REUSED" || r?.state === "MADE") toast.success(`Line ${data.line.lineNo} now has ${r.bom?.label}`);
      else toast.error(r?.message || "The BOM could not be linked.");
      reload?.();
    } catch (e) { toast.error(e?.response?.data?.error?.message || e.message); }
    finally { setLinking(false); }
  };
  const [onlyDiff, setOnlyDiff] = useState(false);
  const rows = useMemo(() => (data?.rows || []).filter((r) => material || !onlyDiff || !r.ok || (r.thisWo && r.thisWo.ok === false)), [data, onlyDiff, material]);

  if (loading && !data) return <div className="lbv" aria-busy="true"><Skeleton height={64} /></div>;
  if (error && !data) {
    const status = error?.response?.status;
    return <div className="lbv lbv--empty" role="note">{status === 403 ? "You may not read this line's BOM." : status === 404 ? "This line is no longer on the order." : "The BOM could not be read — try again."}</div>;
  }
  if (!data) return null;

  const panel = data.kind === "PANEL";
  const Icon = STATUS_ICON[data.status?.key] || CircleDashed;
  const diffs = (data.rows || []).filter((r) => !r.ok).length;
  const focus = data.focus;
  const f = data.facts || {};
  const tone = data.status?.key === "OK" ? "ok" : data.status?.key === "DIFF" ? "bad" : "wait";

  return (
    <div className={`lbv${compact ? " lbv--compact" : ""}`}>
      <div className={`lbv-head lbv-head--${tone}`} role="status">
        <Icon size={16} aria-hidden="true" />
        <b>{data.status?.label}</b>
        {data.source && <span className="lbv-chip" title="Where this line's BOM was written">{data.source.label}</span>}
        {data.bom && <Link className="lbv-chip lbv-chip--link" to={`/production/boms/${data.bom._id}`}><Layers size={12} aria-hidden="true" /> {data.bom.label}{data.bom.status ? ` · ${String(data.bom.status).toLowerCase()}` : ""}</Link>}
        {(data.workOrders || []).map((w) => (
          <Link key={w._id} className={`lbv-chip lbv-chip--link${w.focus ? " lbv-chip--focus" : ""}`} to={`/production/work-orders/${w._id}`} title={`${n(w.quantity)} · ${w.stage}${w.hasBom ? (w.sameBom || !data.bom ? "" : " · another BOM") : " · no BOM"}`}>
            {w.number} · {n(w.quantity)}{w.hasBom ? "" : " · no BOM"}
          </Link>
        ))}
        {data.order && !compact && <Link className="lbv-chip lbv-chip--link" to={`/sales/orders/${data.order._id}`}>{data.order.number} · line {data.line?.lineNo}</Link>}
      </div>

      {data.kind !== "NONE" && (
        <div className="lbv-facts">
          {panel ? <>
            <span>Panels: ordered <b>{n(f.quantity)}</b>{f.boqQuantity != null ? <> · in the BOQ <b>{n(f.boqQuantity)}</b></> : null} · on work orders <b>{n(f.planned)}</b></span>
            <span>BOQ rows <b>{n(f.boqRows)}</b>{f.boqRowsInFile != null && f.boqRowsInFile !== f.boqRows ? ` (file ${f.boqRowsInFile})` : ""} → items <b>{n(f.items)}</b></span>
            <span>Units for one panel: BOQ <b>{n(f.perUnit?.boq)}</b> · BOM <b>{n(f.perUnit?.bom)}</b></span>
          </> : <>
            <span>Quantity <b>{n(f.quantity)}</b> · on work orders <b>{n(f.planned)}</b>{f.plannedWithBom != null && f.plannedWithBom !== f.planned ? ` (${n(f.plannedWithBom)} with a BOM)` : ""}</span>
            <span>Items <b>{n(f.items)}</b></span>
          </>}
          {focus && <span>This work order: <b>{focus.number}</b> · {n(focus.quantity)} {focus.bom ? `· ${focus.bom.label}` : "· no BOM"}{focus.differences != null ? (focus.differences ? <b className="lbv-bad"> · {focus.differences} differ</b> : " · agrees") : ""}</span>}
          {!material && diffs > 0 && <label className="lbv-only"><input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> Only the {diffs} that differ</label>}
        </div>
      )}

      {data.suggest && <BomSuggestion s={data.suggest} mayLink={Boolean(can?.("production.create", "design.create", "design.update")) && data.order && !woId} busy={linking} onUse={useTwin} />}

      {data.kind === "NONE" && (
        <p className="lbv-empty-note">
          {data.workOrders?.length ? "The work orders on this line were opened without a BOM." : "Nothing to reconcile yet: this line carries no panel BOM and no BOM."}
          {" "}A BOM made for the line shows here, item by item.
        </p>
      )}

      {rows.length > 0 && (
        <div className="lbv-table-wrap">
          <table className="table pnl-table lbv-table">
            <thead>
              <tr>
                <th>Item</th>
                {panel && <th className="right" title="The BOQ's quantity for one panel, every feeder together">BOQ / panel</th>}
                <th className="right" title="The BOM's quantity for one unit">{panel ? "BOM / panel" : "BOM / unit"}</th>
                <th className="right" title={panel ? "BOQ for one panel × panels ordered" : "BOM × the order quantity"}>Order</th>
                <th className="right" title="What the work orders on this line require (the BOM × their quantity, when it differs)">Work orders</th>
                {focus && <th className="right" title={`What ${focus.number} requires (its BOM × ${focus.quantity}, when it differs)`}>This WO</th>}
                {material && <><th className="right">Issued</th><th className="right">Returned</th><th className="right">Allocated free</th><th className="right">Shortage</th></>}
                <th className="center" aria-label="Agrees" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                /* The BOQ's wording, only where it is not the item's name (round 115: names carry no make). */
                const other = (r.descriptions || []).filter((d) => d.trim().toLowerCase() !== String(r.item.name || "").trim().toLowerCase());
                const unit = r.item.uom || r.boqUnit || "";
                const agrees = r.ok && (!r.thisWo || r.thisWo.ok !== false);
                const stock = material?.get(String(r.item._id));
                return (
                <tr key={String(r.item._id)} className={agrees ? "" : "lbv-diff"}>
                  <td>
                    <span className="lbv-item"><span className="mono-xs">{r.item.sku}</span> {r.item.name}</span>
                    <small className="lbv-sub">
                      {[unit, r.makes?.length ? `${r.makes.length > 1 ? "Makes" : "Make"}: ${r.makes.join("; ")}` : "", r.feeders ? `Feeders ${r.feeders}` : "", r.boqRows > 1 ? `${r.boqRows} BOQ rows` : ""].filter(Boolean).join(" · ")}
                      {other.length > 0 && <><br />BOQ writes: {other.join(" / ")}</>}
                    </small>
                  </td>
                  {panel && <td className="right pnl-mini">{n(r.perUnit.boq)}</td>}
                  <td className={`right pnl-mini${panel && r.perUnit.bom != null && Math.abs((r.perUnit.bom || 0) - (r.perUnit.boq || 0)) > 1e-6 ? " lbv-bad" : ""}`}>{n(r.perUnit.bom)}</td>
                  <td className="right pnl-mini">{n(r.orderTotal)}</td>
                  <td className="right pnl-mini" title={r.wo.required == null ? "No work order with a BOM yet" : `Required ${n(r.wo.required)} · the BOM × ${n(r.wo.panels)} = ${n(r.wo.expected)}`}>
                    {r.wo.required == null ? "—" : <>{n(r.wo.required)}{Math.abs((r.wo.required || 0) - (r.wo.expected || 0)) > 1e-6 ? <small className="lbv-bad"> / {n(r.wo.expected)}</small> : null}</>}
                  </td>
                  {focus && (
                    <td className="right pnl-mini" title={r.thisWo?.expected == null ? "The work order has no BOM" : `Requires ${n(r.thisWo.required)} · its BOM × ${n(focus.quantity)} = ${n(r.thisWo.expected)}`}>
                      {r.thisWo ? <>{n(r.thisWo.required)}{r.thisWo.ok === false ? <small className="lbv-bad"> / {n(r.thisWo.expected)}</small> : null}</> : "—"}
                    </td>
                  )}
                  {material && <><td className="right pnl-mini">{n(stock?.issued)}</td><td className="right pnl-mini">{n(stock?.returned)}</td><td className="right pnl-mini">{n(stock?.allocatedFree)}</td><td className={`right pnl-mini${stock?.shortage > 0 ? " lbv-bad" : ""}`}>{n(stock?.shortage)}</td></>}
                  <td className="center">{agrees ? <CheckCircle2 size={14} className="lbv-ok" aria-label="Agrees" /> : <CircleAlert size={14} className="lbv-bad" aria-label="Differs" />}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {data.unmatched?.length > 0 && (
        <div className="lbv-unmatched" role="note">
          <b>{data.unmatched.length} BOQ row(s) not matched to an item yet</b> — the BOM is made once every row is matched.
          <ul>
            {data.unmatched.slice(0, compact ? 6 : 40).map((u, i) => (
              <li key={i}>{u.description}{u.make ? <span className="pnl-muted"> · {u.make}</span> : null} — {n(u.qty)} {u.unit}{u.feeder ? <span className="pnl-muted"> · {u.feeder}</span> : null}</li>
            ))}
            {data.unmatched.length > (compact ? 6 : 40) && <li className="pnl-muted">… and {data.unmatched.length - (compact ? 6 : 40)} more</li>}
          </ul>
          {data.order && <Link className="btn btn-sm" to={`/production/panel-orders/${data.order._id}/materials`}>Match the materials</Link>}
        </div>
      )}
    </div>
  );
}

/* What the line can take instead of a new BOM — or why there is none to take (round 120). */
function BomSuggestion({ s, mayLink, busy, onUse }) {
  if (s.kind === "TWIN") {
    return (
      <div className="lbv-suggest lbv-suggest--ok" role="note">
        <CheckCircle2 size={15} aria-hidden="true" />
        <span>Approved <Link to={`/production/boms/${s.bom._id}`}><b>{s.bom.label}</b></Link> has exactly these {s.items} items{s.bom.salesOrderNumber ? ` (made for ${s.bom.salesOrderNumber}${s.bom.sameCustomer ? "" : s.bom.customerName ? `, ${s.bom.customerName}` : ""})` : ""} — this line can use it; no new BOM is needed.</span>
        {mayLink ? <button type="button" className="btn btn-signal btn-sm" disabled={busy} onClick={onUse}>{busy ? "Linking…" : "Use this BOM"}</button> : <span className="lbv-muted">Production or Design links it.</span>}
      </div>
    );
  }
  if (s.kind === "NEAR") {
    return (
      <div className="lbv-suggest" role="note">
        <CircleAlert size={15} aria-hidden="true" />
        <span>
          No approved BOM of this product has exactly these {s.items} items.
          {s.nearest && <> Nearest: <Link to={`/production/boms/${s.nearest._id}`}><b>{s.nearest.label}</b></Link>{s.nearest.salesOrderNumber ? ` (${s.nearest.salesOrderNumber})` : ""} — {s.nearest.differences} item(s) differ{s.nearest.examples?.length ? `: ${s.nearest.examples.map((d) => `${d.name} ${n(d.b)} → ${n(d.a)}`).join("; ")}` : ""}.</>}
          {s.otherProduct && <> An identical approved BOM, <Link to={`/production/boms/${s.otherProduct._id}`}><b>{s.otherProduct.label}</b></Link>, is on another product ({s.otherProduct.product}) — put that product on the line to use it.</>}
        </span>
      </div>
    );
  }
  if (s.kind === "UNMATCHED") return <div className="lbv-suggest" role="note"><CircleAlert size={15} aria-hidden="true" /><span>{s.missing} material(s) are not matched to the Store Master yet — match them, and an identical approved BOM is found.</span></div>;
  return null;
}
