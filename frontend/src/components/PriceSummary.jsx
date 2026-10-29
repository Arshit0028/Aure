import { Link, useLocation } from "react-router-dom";
import { TrendingUp } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { Panel, Skeleton, fmtMoney } from "./primitives.jsx";
import "../styles/costing.css";

/**
 * "At what rates are we selling this?" — from live quotations and sales orders:
 * lowest, highest, quantity-weighted average and last net rate (after line
 * discount), by customer, against the list price, the latest costing and its
 * floor. Server: GET /api/costing/products/:id/price-summary.
 */
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }) : "");

export default function PriceSummary({ itemId, compact = false }) {
  const { data: s, loading } = useResource(itemId ? `/costing/products/${itemId}/price-summary` : null);
  /* Seen from Sales, the costing opens on Sales' own screen rather than the costing desk's. */
  const costingPath = useLocation().pathname.startsWith("/sales") ? "/sales/costing-requests" : "/costing/requests";
  if (loading && !s) return <Panel title="Selling rates"><Skeleton height={80} /></Panel>;
  if (!s) return null;
  const o = s.orders;
  const q = s.quotations;
  const Stat = ({ label, value, hint }) => <div className="ps-stat"><dt>{label}</dt><dd>{value}</dd>{hint && <small>{hint}</small>}</div>;
  return (
    <Panel title={<><TrendingUp size={15} /> Selling rates</>}>
      <dl className="ps-grid">
        <Stat label="List price" value={s.product.listPrice ? fmtMoney(s.product.listPrice) : "not set"} />
        <Stat label="Latest costing" value={s.latestCosting ? fmtMoney(s.latestCosting.unitPrice) : "—"} hint={s.latestCosting ? <>floor {fmtMoney(s.latestCosting.minimumPrice)} · <Link to={`${costingPath}/${s.latestCosting._id}`}>{s.latestCosting.number}</Link></> : null} />
        <Stat label="Sold — average" value={o ? fmtMoney(o.avg) : "no orders yet"} hint={o ? `${o.deals} order(s), ${o.qty} units` : null} />
        <Stat label="Sold — range" value={o ? `${fmtMoney(o.min)} – ${fmtMoney(o.max)}` : "—"} />
        <Stat label="Last sold" value={o ? fmtMoney(o.last.rate) : "—"} hint={o ? `${o.last.number} · ${day(o.last.date)}` : null} />
        <Stat label="Quoted — average" value={q ? fmtMoney(q.avg) : "—"} hint={q ? `${q.deals} quotation(s)` : null} />
        {s.marginOnOrdersPct != null && <Stat label="Margin on orders" value={`${s.marginOnOrdersPct}%`} hint="average sold rate over latest cost" />}
        {s.belowFloor > 0 && <Stat label="Below floor" value={<span className="cr-late">{s.belowFloor} line(s)</span>} hint="quoted or sold under the costing floor" />}
      </dl>
      {!compact && s.byCustomer.length > 0 && (
        <table className="grid-table ps-table">
          <thead><tr><th>Customer</th><th className="right">Orders</th><th className="right">Units</th><th className="right">Average</th><th className="right">Last</th></tr></thead>
          <tbody>{s.byCustomer.map((c) => <tr key={c.customer}><td>{c.customer}</td><td className="right">{c.deals}</td><td className="right">{c.qty}</td><td className="right cell-num">{fmtMoney(c.avg)}</td><td className="right cell-num">{fmtMoney(c.last.rate)}</td></tr>)}</tbody>
        </table>
      )}
      {!compact && s.recent.length > 0 && (
        <table className="grid-table ps-table">
          <thead><tr><th>Document</th><th>Customer</th><th className="right">Qty</th><th className="right">Rate</th><th className="right">Disc</th><th className="right">Net</th><th>Costing</th></tr></thead>
          <tbody>{s.recent.map((r, i) => <tr key={i}><td>{r.docType} <span className="mono-xs">{r.number}</span><div className="muted cr-small">{day(r.date)} · {r.status}</div></td><td>{r.customer}</td><td className="right">{r.qty}</td><td className="right cell-num">{fmtMoney(r.rate)}</td><td className="right">{r.discountPct ? `${r.discountPct}%` : ""}</td><td className="right cell-num">{fmtMoney(r.net)}</td><td className="mono-xs">{r.costingNumber || ""}</td></tr>)}</tbody>
        </table>
      )}
    </Panel>
  );
}
