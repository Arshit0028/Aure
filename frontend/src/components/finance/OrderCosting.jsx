import { Link } from "react-router-dom";
import { AlertTriangle, Info } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { fmtDate, fmtMoney, fmtNum } from "../primitives.jsx";
import "../../styles/costing.css";

/**
 * One sales order's cost, estimated against actual, by bucket — and the documents behind it.
 * Finance › Profit by sales order (profit.read). Every figure is the server's (services/orderCosting.js).
 */
const BUCKETS = [
  ["material", "Material", "issued to the work orders at batch cost, net of returns"],
  ["labour", "Labour / machine", "run time on posted production entries"],
  ["overhead", "Overheads", "cost-sheet heads on actual cost"],
  ["services", "Services (service POs)", "completed work at PO rate, or the bill"],
  ["freight", "Freight", "outward freight on dispatched shipments"],
  ["expenses", "Order expenses", "posted expenses booked to the order"],
];
const signed = (n) => (n == null ? "—" : `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmtMoney(Math.abs(n))}`);
const tone = (n) => (n == null || Math.abs(n) < 0.005 ? "" : n > 0 ? "oc-over" : "oc-under");

/** The bucket table and missing data — from the report row, no extra request. */
export function CostBuckets({ row }) {
  const b = row.costing?.buckets;
  if (!b) return null;
  return (
    <div className="oc-wrap">
      <div className="table-wrap">
        <table className="grid-table compact oc-buckets grid-table--stack">
          <caption className="oc-cap">Cost by bucket — before GST</caption>
          <thead><tr><th>Bucket</th><th className="right">Estimated</th><th className="right">Actual</th><th className="right">Variance</th></tr></thead>
          <tbody>
            {BUCKETS.map(([k, label, hint]) => (
              <tr key={k}>
                <td data-label="Bucket">{label}<div className="muted cr-small">{hint}</div></td>
                <td data-label="Estimated" className="right cell-num">{b[k].estimated == null ? <span className="muted">no estimate</span> : fmtMoney(b[k].estimated)}</td>
                <td data-label="Actual" className="right cell-num">{fmtMoney(b[k].actual)}</td>
                <td data-label="Variance" className={`right cell-num ${tone(b[k].variance)}`}>{signed(b[k].variance)}</td>
              </tr>
            ))}
            <tr className="is-strong">
              <td data-label="Bucket"><b>Total cost</b></td>
              <td data-label="Estimated" className="right cell-num"><b>{fmtMoney(b.total.estimated)}</b></td>
              <td data-label="Actual" className="right cell-num"><b>{fmtMoney(b.total.actual)}</b></td>
              <td data-label="Variance" className={`right cell-num ${tone(b.total.variance)}`}><b>{signed(b.total.variance)}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="muted cr-small oc-note">
        Wastage {fmtMoney(row.costing.wastage?.value)} — already inside material, shown not added.
        {" "}Estimated = the work orders' cost sheets plus the service POs' order value{row.designBasis === "APPROVED" ? `; Design's approved cost for the whole order is ${fmtMoney(row.designCost)}` : ""}.
        {row.costing.overheadBasis?.includes("FLAT_PCT") ? " Overheads on some work orders are the flat overhead % (no cost-sheet heads)." : ""}
      </p>
      <MissingData items={row.costing.missing} />
    </div>
  );
}

export function MissingData({ items = [] }) {
  if (!items.length) return <p className="oc-ok cr-small">Nothing missing: every cost source for this order is recorded.</p>;
  return (
    <ul className="oc-missing" aria-label="Missing cost data">
      {items.map((m, i) => (
        <li key={`${m.code}-${i}`} className={m.severity === "warn" ? "is-warn" : ""}>
          {m.severity === "warn" ? <AlertTriangle size={14} aria-hidden="true" /> : <Info size={14} aria-hidden="true" />}
          <span><b className="oc-code">{m.code.replace(/_/g, " ").toLowerCase()}</b> {m.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** The documents behind the cost, loaded when the order is opened. */
export function CostDocuments({ soId }) {
  const { can } = useAuth();
  const { data, loading, error } = useResource(`/bom-engineering/profit/sales-orders/${soId}/costing`);
  if (loading && !data) return <p className="muted cr-small">Loading the documents behind the cost…</p>;
  if (error && !data) return <div className="dsk-error" role="alert">{error.message}</div>;
  if (!data) return null;
  const L = data.links;
  return (
    <div className="oc-docs">
      <h4 className="cr-small">Documents behind the cost</h4>
      <section>
        <h5>Work orders — material, production, quality</h5>
        {!L.workOrders.length ? <p className="muted cr-small">No work order.</p> : L.workOrders.map((w) => (
          <div key={w._id} className="oc-wo">
            <div className="oc-wo__head">
              <Link to={`/production/work-orders/${w._id}`} className="mono-xs">{w.number}</Link>
              <span className="muted cr-small">{String(w.status).toLowerCase().replace(/_/g, " ")} · {fmtNum(w.producedQty)} of {fmtNum(w.quantity)} built · sheet {String(w.sheetStatus || "—").toLowerCase().replace(/_/g, " ")}</span>
              {can("costing.read") && <Link to={`/costing/work-orders/${w._id}`} className="cr-small">WO costing</Link>}
            </div>
            <dl className="oc-kv">
              <div><dt>Material</dt><dd>{fmtMoney(w.actual.material)} <span className="muted">/ est. {fmtMoney(w.estimated.material)}</span></dd></div>
              <div><dt>Labour</dt><dd>{fmtMoney(w.actual.labour)} <span className="muted">/ est. {fmtMoney(w.estimated.labour)}</span></dd></div>
              <div><dt>Overheads</dt><dd>{fmtMoney(w.actual.overhead)} <span className="muted">/ est. {fmtMoney(w.estimated.overhead)}</span></dd></div>
              <div><dt>Wastage (memo)</dt><dd>{fmtMoney(w.wastage?.value)}</dd></div>
            </dl>
            <div className="oc-chips">
              {[...w.materialIssues.map((i) => ({ ...i, kind: "Issue" })), ...w.storeRequisitions.map((i) => ({ ...i, kind: "Store req." }))].map((i) => (
                <span key={i._id} className="oc-chip" title={`${i.kind} ${i.number} · ${fmtDate(i.date)} · ${String(i.status).toLowerCase()}`}>{i.number} <b>{fmtMoney(i.value)}</b></span>
              ))}
              {!w.materialIssues.length && !w.storeRequisitions.length && <span className="muted cr-small">No material issued.</span>}
            </div>
            <div className="muted cr-small">
              Production: {w.production.entries} posted entr{w.production.entries === 1 ? "y" : "ies"}, {Math.round(w.production.minutes)} min, {fmtNum(w.production.okQty)} ok / {fmtNum(w.production.scrapQty)} scrap
              {w.inspections.length ? ` · QC: ${w.inspections.map((i) => `${i.number} ${String(i.stage).toLowerCase().replace(/_/g, " ")} ${i.verdict ? String(i.verdict).toLowerCase() : String(i.status).toLowerCase()}`).join(", ")}` : " · no QC inspection yet"}
            </div>
          </div>
        ))}
      </section>
      <section>
        <h5>Purchase orders for this order</h5>
        {!L.purchaseOrders.length ? <p className="muted cr-small">None raised for this order.</p> : (
          <div className="table-wrap"><table className="grid-table compact grid-table--stack">
            <thead><tr><th>PO</th><th>Supplier</th><th className="right">Ordered</th><th className="right">Counted in cost</th><th>How</th></tr></thead>
            <tbody>{L.purchaseOrders.map((p) => (
              <tr key={p._id}>
                <td data-label="PO"><Link to={`/purchase/orders/${p._id}`} className="mono-xs">{p.number}</Link><div className="muted cr-small">{p.poType === "SERVICE" ? "service" : "material"} · {String(p.status).toLowerCase().replace(/_/g, " ")}</div></td>
                <td data-label="Supplier">{p.supplier || "—"}</td>
                <td data-label="Ordered" className="right cell-num">{fmtMoney(p.ordered)}</td>
                <td data-label="Counted" className="right cell-num">{p.counted === "SERVICES" ? fmtMoney(p.actual) : "—"}</td>
                <td data-label="How" className="cr-small">{p.counted === "SERVICES" ? `completed ${fmtMoney(p.completed)} · billed ${fmtMoney(p.billed)}${p.unbilled > 0 ? ` · ${fmtMoney(p.unbilled)} not billed yet (PO rate)` : ""}` : p.counted === "NOT_YET" ? "not approved yet — not counted" : "material: counted when issued to the work order (no double count)"}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="oc-two">
        <div>
          <h5>Shipments (freight)</h5>
          {!L.shipments.length ? <p className="muted cr-small">Nothing dispatched yet.</p> : (
            <ul className="oc-list">{L.shipments.map((s) => <li key={s._id}><span className="mono-xs">{s.number}</span> <span className="muted cr-small">{fmtDate(s.date)}{s.transporter ? ` · ${s.transporter}` : ""}</span> <b>{fmtMoney(s.freight)}</b></li>)}</ul>
          )}
        </div>
        <div>
          <h5>Order expenses</h5>
          {!L.expenses.length ? <p className="muted cr-small">None booked to this order.</p> : (
            <ul className="oc-list">{L.expenses.map((e) => <li key={e._id}><span className="mono-xs">{e.number}</span> <span className="muted cr-small">{e.category || e.account || ""}{e.description ? ` · ${e.description}` : ""}</span> <b>{fmtMoney(e.amount)}</b></li>)}</ul>
          )}
        </div>
        <div>
          <h5>Receipts</h5>
          {!L.receipts.length ? <p className="muted cr-small">Nothing received yet.</p> : (
            <ul className="oc-list">{L.receipts.map((r) => <li key={r._id}><span className="mono-xs">{r.number}</span> <span className="muted cr-small">{fmtDate(r.date)} · {String(r.status).toLowerCase()}</span> <b>{fmtMoney(r.amount)}</b></li>)}</ul>
          )}
        </div>
      </section>
    </div>
  );
}
