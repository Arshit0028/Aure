import { Link } from "react-router-dom";
import { ArrowRight, LayoutGrid } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { fmtNum } from "./primitives.jsx";
import "../styles/panel-orders.css";

/**
 * On the control tower and the sales order (round 114): for an order with HT / LT panel lines, where
 * its panels stand — BOMs, work orders, built, dispatched — and the way to the panels board.
 * Shows nothing for an order without panel lines, or for someone who may not read it.
 */
export default function PanelOrderCard({ orderId }) {
  const { data } = useResource(orderId ? `/panel-orders/orders/${orderId}` : null, null, { live: ["WorkOrder", "Bom"] });
  if (!data || !data.summary?.panelLines) return null;
  const s = data.summary;
  const pct = (v) => (s.units ? Math.round((Math.min(v, s.units) / s.units) * 100) : 0);
  return (
    <section className="pnl-next" aria-label="Panels of this order" style={{ background: "var(--surface, #fff)", borderColor: "var(--line)" }}>
      <LayoutGrid size={16} aria-hidden="true" />
      <span className="pnl-next__label">Panels: {s.panelLines} line(s), {fmtNum(s.units, 0)} panel(s)</span>
      <span className="pnl-next__who">BOMs {s.withBom}/{s.panelLines} · on work orders {s.linesWithWo}/{s.lines} · built {fmtNum(s.built, 0)} ({pct(s.built)}%) · dispatched {fmtNum(s.dispatched, 0)}</span>
      <span className="pnl-next__who">Next: {data.next.label}</span>
      <Link className="btn btn-sm" to={`/production/panel-orders/${orderId}`}>Open the panels board <ArrowRight size={13} /></Link>
    </section>
  );
}
