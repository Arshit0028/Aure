import { ArrowDownRight, ArrowUpRight, Equal } from "lucide-react";
import { Link } from "react-router-dom";
import { fmtMoney, fmtDate } from "../primitives.jsx";
import "../../styles/price-trend.css";

/**
 * A purchase line's rate against the last price paid for the item (round 65):
 *   dearer than last time   red, ▲ and the rise in %
 *   cheaper                 green, ▼ and the saving in %
 *   the same                neutral
 *   never bought before     muted "no comparable rate"
 * Colour is never the only signal: the arrow, the sign and the words say it too.
 * The figures come from the server (GET /workflow/items/last-purchase, or the PO's own lines).
 */

const SAME = 0.005;

/** Pure: mirrors services/purchasePriceHistory.js rateTrend. */
export function rateTrend(rate, last) {
  const now = Number(rate);
  const before = Number(last?.rate ?? last);
  if (!(now > 0) || !(before > 0)) return { trend: "NONE", delta: null, deltaPct: null };
  if (Math.abs(now - before) < SAME) return { trend: "SAME", delta: 0, deltaPct: 0 };
  const delta = Math.round((now - before) * 100) / 100;
  return { trend: now > before ? "HIGHER" : "LOWER", delta, deltaPct: Math.round(((now - before) / before) * 1000) / 10 };
}

/** The row class for a line: red tint when dearer, green when cheaper. */
export const trendClass = (trend) => (trend === "HIGHER" ? "pt-row--higher" : trend === "LOWER" ? "pt-row--lower" : "");

/**
 * `compact`: the % and the last price, on one line (an order's lines). `mini`: the arrow and the %
 * only, the rest in the tooltip (a narrow summary column).
 */
export default function RateVsLast({ rate, last, trend: given, deltaPct: givenPct, compact = false, mini = false }) {
  const t = given ? { trend: given, deltaPct: givenPct } : rateTrend(rate, last);
  if (!last) return <span className="pt pt--none" title="No comparable earlier supplier PO">{mini || compact ? "First PO" : "No comparable earlier supplier PO"}</span>;
  const where = last.poNumber ? (last.poId ? <Link to={`/purchase/orders/${last.poId}`}>{last.poNumber}</Link> : last.poNumber) : last.reference || "goods receipt";
  const when = last.date ? fmtDate(last.date) : null;
  const tip = `Prior supplier PO net rate ${fmtMoney(last.rate)}${last.supplierName ? ` from ${last.supplierName}` : ""}${when ? ` on ${when}` : ""}`;
  if (t.trend === "NONE") return <span className="pt pt--none" title={tip}>Last {fmtMoney(last.rate)}</span>;
  const Icon = t.trend === "HIGHER" ? ArrowUpRight : t.trend === "LOWER" ? ArrowDownRight : Equal;
  const word = t.trend === "HIGHER" ? "dearer" : t.trend === "LOWER" ? "cheaper" : "same price";
  if (mini) {
    return (
      <span className={`pt pt--mini pt--${t.trend.toLowerCase()}`} title={tip} aria-label={`${t.trend === "SAME" ? "Same as last" : `${t.deltaPct > 0 ? "+" : ""}${t.deltaPct}% ${word}`} — ${tip}`}>
        <Icon size={12} aria-hidden="true" />{t.trend === "SAME" ? "same" : `${t.deltaPct > 0 ? "+" : ""}${t.deltaPct}%`}
      </span>
    );
  }
  return (
    <span className={`pt pt--${t.trend.toLowerCase()}${compact ? " pt--compact" : ""}`} title={tip}>
      <Icon size={12} aria-hidden="true" />
      {t.trend === "SAME" ? <b>Same as last</b> : <b>{t.deltaPct > 0 ? "+" : ""}{t.deltaPct}% {word}</b>}
      {!compact && <span className="pt__last"> · last {fmtMoney(last.rate)}{last.supplierName ? ` (${last.supplierName})` : ""} · {where}</span>}
      {compact && <span className="pt__last"> · last {fmtMoney(last.rate)}</span>}
    </span>
  );
}

/** One line under a table: what the colours mean. */
export function RateLegend() {
  return (
    <p className="pt-legend">
      Net rate before GST against the same supplier's earlier PO, same unit: <span className="pt pt--higher"><ArrowUpRight size={12} aria-hidden="true" /> dearer</span>{" "}
      <span className="pt pt--lower"><ArrowDownRight size={12} aria-hidden="true" /> cheaper</span>{" "}
      <span className="pt pt--same"><Equal size={12} aria-hidden="true" /> same</span>
    </p>
  );
}
