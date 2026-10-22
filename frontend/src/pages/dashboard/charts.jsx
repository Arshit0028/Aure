import { useEffect, useRef, useState } from "react";

/**
 * Small SVG charts for the management dashboard — no chart library.
 *
 * Categorical colours are the validated reference order (slots 1–6, light and dark steps,
 * see styles/admin-dashboard.css --viz-1…6); a colour follows the category, never its rank.
 * Every chart has a legend with the values, a hover tooltip per mark, and a table view, so
 * identity is never colour alone and the three light slots under 3:1 contrast have relief.
 */

export const SERIES = ["var(--viz-1)", "var(--viz-2)", "var(--viz-3)", "var(--viz-4)", "var(--viz-5)", "var(--viz-6)"];

function Tip({ tip }) {
  if (!tip) return null;
  return <div className="mgd-tip" role="status" style={{ left: tip.x, top: tip.y }}>{tip.content}</div>;
}

/** Donut with the total in the middle; 2px surface gaps between segments. */
export function Donut({ segments = [], center, centerSub, label, format = (v) => v, size = 168 }) {
  const [active, setActive] = useState(null);
  const [tip, setTip] = useState(null);
  const total = segments.reduce((t, s) => t + (Number(s.value) || 0), 0);
  const r = 62; const w = 22; const c = 2 * Math.PI * r;
  const shown = segments.filter((s) => s.value > 0);
  const gap = shown.length > 1 ? 2 : 0;
  let offset = 0;
  return (
    <div className="mgd-donut" style={{ width: size, height: size }}>
      <svg viewBox="0 0 168 168" width={size} height={size} role="img" aria-label={`${label}: ${segments.map((s) => `${s.label} ${format(s.value)}`).join(", ")}`}>
        <circle cx="84" cy="84" r={r} fill="none" stroke="var(--surface-3)" strokeWidth={w} />
        {total > 0 && shown.map((s) => {
          const len = (s.value / total) * c;
          const dash = Math.max(0, len - gap);
          const el = (
            <circle key={s.key} cx="84" cy="84" r={r} fill="none" stroke={s.color} strokeWidth={active === s.key ? w + 6 : w}
              strokeDasharray={`${dash} ${c - dash}`} strokeDashoffset={-offset} transform="rotate(-90 84 84)"
              style={{ transition: "stroke-width .15s ease", cursor: s.onClick ? "pointer" : "default" }}
              onMouseEnter={(e) => { setActive(s.key); const b = e.currentTarget.ownerSVGElement.getBoundingClientRect(); setTip({ x: e.clientX - b.left + 12, y: e.clientY - b.top + 12, content: <><b>{s.label}</b><br />{format(s.value)} · {Math.round((s.value / total) * 100)}%{s.extra ? <><br />{s.extra}</> : null}</> }); }}
              onMouseMove={(e) => { const b = e.currentTarget.ownerSVGElement.getBoundingClientRect(); setTip((t) => t && { ...t, x: e.clientX - b.left + 12, y: e.clientY - b.top + 12 }); }}
              onMouseLeave={() => { setActive(null); setTip(null); }} onClick={s.onClick} />
          );
          offset += len;
          return el;
        })}
      </svg>
      <div className={`mgd-donut__center${String(center).length > 7 ? " is-long" : ""}`} aria-hidden="true"><b>{center}</b><span>{centerSub}</span></div>
      <Tip tip={tip} />
    </div>
  );
}

export function Legend({ items = [], format = (v) => v, total }) {
  return (
    <ul className="mgd-legend">
      {items.map((s) => (
        <li key={s.key} title={s.hint || undefined}>
          <span className="mgd-legend__sw" style={{ background: s.color }} aria-hidden="true" />
          <span className="mgd-legend__label">{s.onClick ? <button type="button" className="mgd-linkish" onClick={s.onClick}>{s.label}</button> : s.label}</span>
          <span className="mgd-legend__val">{format(s.value)}{total ? <span className="mgd-legend__pct"> ({total ? Math.round((s.value / total) * 100) : 0}%)</span> : null}</span>
        </li>
      ))}
    </ul>
  );
}

/* Four even steps from zero; whole-number steps for whole-number data (counts, units). */
const niceTop = (m, whole) => {
  if (!(m > 0)) return 4;
  const raw = m / 4; const p = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 2.5, 5, 10].map((f) => f * p).find((v) => v >= raw);
  if (whole) step = Math.max(1, Math.ceil(step));
  return step * 4;
};
const topRounded = (x, y, w, h, r) => { const rr = Math.min(r, h, w / 2); return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`; };

/** Grouped bars (one axis, from zero): each category's series side by side, 2px apart. */
/** The element's width in CSS pixels, kept current — so a chart draws at its real size and its text stays legible. */
function useWidth(fallback = 520) {
  const ref = useRef(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(220, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function GroupedBars({ data = [], series = [], label, format = (v) => v, onSelect }) {
  const [tip, setTip] = useState(null);
  const [box, W] = useWidth();
  const H = 220; const L = 34; const B = 34; const T = 10; const R = 8;
  const values = data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0));
  const max = niceTop(Math.max(0, ...values), values.every((v) => Number.isInteger(v)));
  const plotW = W - L - R; const plotH = H - T - B;
  const groupW = data.length ? plotW / data.length : plotW;
  const barW = Math.max(8, Math.min(30, (groupW * 0.62) / Math.max(1, series.length)));
  const y = (v) => T + plotH - (v / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  return (
    <div className="mgd-bars" ref={box}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label}: ${data.map((d) => `${d.label} ${series.map((s) => `${s.label} ${format(d[s.key])}`).join(", ")}`).join("; ")}`} preserveAspectRatio="xMidYMid meet">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? "mgd-axis" : "mgd-grid"} />
            <text x={L - 6} y={y(t) + 3.5} textAnchor="end" className="mgd-tick">{Number.isInteger(t) ? t : t.toFixed(1)}</text>
          </g>
        ))}
        {data.map((d, i) => {
          const gx = L + i * groupW + (groupW - (barW * series.length + 2 * (series.length - 1))) / 2;
          return (
            <g key={d.key}>
              {series.map((s, j) => {
                const v = Number(d[s.key]) || 0;
                const h = Math.max(0, (v / max) * plotH);
                const x = gx + j * (barW + 2);
                return (
                  <g key={s.key}>
                    {h > 0 && <path d={topRounded(x, y(v), barW, h, 4)} fill={s.color} />}
                    {/* hit target bigger than the mark */}
                    <rect x={x - 2} y={T} width={barW + 4} height={plotH} fill="transparent" style={onSelect ? { cursor: "pointer" } : undefined}
                      onClick={onSelect ? () => onSelect(d, s) : undefined}
                      onMouseEnter={(e) => { const b = e.currentTarget.ownerSVGElement.getBoundingClientRect(); setTip({ x: e.clientX - b.left + 10, y: e.clientY - b.top - 10, content: <><b>{d.label}</b><br />{s.label}: {format(v)}</> }); }}
                      onMouseLeave={() => setTip(null)} />
                  </g>
                );
              })}
              <text x={L + i * groupW + groupW / 2} y={H - B + 16} textAnchor="middle" className="mgd-xlabel">{(() => { const fit = Math.max(4, Math.floor(groupW / 7)); return d.label.length > fit ? `${d.label.slice(0, fit - 1)}…` : d.label; })()}</text>
            </g>
          );
        })}
      </svg>
      <Tip tip={tip} />
    </div>
  );
}

/** The same numbers as a table — for screen readers, print and anyone who prefers it. */
export function DataTable({ columns, rows, caption }) {
  return (
    <div className="table-wrap"><table className="grid-table mgd-datatable">
      {caption && <caption className="sr-only">{caption}</caption>}
      <thead><tr>{columns.map((c) => <th key={c.key} className={c.num ? "num" : undefined}>{c.label}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r.key || i}>{columns.map((c) => <td key={c.key} className={c.num ? "num" : undefined}>{c.format ? c.format(r[c.key], r) : r[c.key]}</td>)}</tr>)}</tbody>
    </table></div>
  );
}
