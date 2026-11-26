/* =============================================================================
   Formatting helpers. Indian locale throughout — lakh/crore grouping on
   numbers, ₹ on money, 24-hour clock on times.

   Every function is null-safe: a missing value renders an em dash rather than
   "NaN" or "undefined", because a blank cell in an ERP is information and a
   NaN is a bug report.
   ============================================================================= */

import { numberFormat } from "./intl.js";

const DASH = "—";

/* One formatter per precision, reused (lib/intl.js). */
const nf = (min, max) =>
  numberFormat({
    minimumFractionDigits: min,
    maximumFractionDigits: max,
  });

const isBlank = (v) =>
  v === null || v === undefined || v === "" || Number.isNaN(Number(v));

export const fmt = {
  /** 1234.5 → "1,234.5"  ·  fmt.number(1234.5, 2) → "1,234.50" */
  number(value, decimals = 0) {
    if (isBlank(value)) return DASH;
    return nf(decimals, decimals === 0 ? 2 : decimals).format(Number(value));
  },

  /** 125000 → "₹1,25,000.00" */
  money(value, { symbol = "₹", decimals = 2 } = {}) {
    if (isBlank(value)) return DASH;
    return `${symbol}${nf(decimals, decimals).format(Number(value))}`;
  },

  /** Large figures on tiles: 4500000 → "₹45.0 L", 12500000 → "₹1.25 Cr" */
  moneyShort(value, { symbol = "₹" } = {}) {
    if (isBlank(value)) return DASH;
    const n = Number(value);
    const abs = Math.abs(n);
    if (abs >= 1e7) return `${symbol}${nf(0, 2).format(n / 1e7)} Cr`;
    if (abs >= 1e5) return `${symbol}${nf(0, 1).format(n / 1e5)} L`;
    if (abs >= 1e3) return `${symbol}${nf(0, 1).format(n / 1e3)} K`;
    return `${symbol}${nf(0, 2).format(n)}`;
  },

  /** 418 → "418 pcs" */
  qty(value, uom, decimals = 0) {
    if (isBlank(value)) return DASH;
    const n = nf(0, decimals || 3).format(Number(value));
    return uom ? `${n} ${uom}` : n;
  },

  /** 0.062 → "6.2%"  ·  pass isRatio:false if the value is already 6.2 */
  percent(value, { decimals = 1, isRatio = false } = {}) {
    if (isBlank(value)) return DASH;
    const n = isRatio ? Number(value) * 100 : Number(value);
    return `${nf(0, decimals).format(n)}%`;
  },

  /** "2026-08-25" → "25 Aug 2026" */
  date(value) {
    if (!value) return DASH;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return DASH;
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  },

  /** "25 Aug 2026, 14:04" */
  datetime(value) {
    if (!value) return DASH;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return DASH;
    return `${fmt.date(d)}, ${d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  },

  /** Alias — several screens call fmt.dateTime */
  dateTime(value) { return fmt.datetime(value); },

  /** "2d 4h ago" — for approval queues, where waiting time is the point */
  ago(value) {
    if (!value) return DASH;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return DASH;
    const secs = Math.floor((Date.now() - d.getTime()) / 1000);
    if (secs < 60) return "just now";
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ${mins % 60}m ago`;
    const days = Math.floor(hrs / 24);
    return days < 30 ? `${days}d ${hrs % 24}h ago` : fmt.date(d);
  },

  /** "2d 4h" — a duration, not a point in time */
  duration(minutes) {
    if (isBlank(minutes)) return DASH;
    const m = Math.round(Number(minutes));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  },

  /** "work_order" / "WORK-ORDER" → "Work order" */
  label(value) {
    if (!value) return DASH;
    const s = String(value).replace(/[_-]+/g, " ").trim().toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
  },

  /** "Admin User" → "AU", for avatars */
  initials(name = "") {
    return (
      name
        .trim()
        .split(/\s+/)
        .map((w) => w[0])
        .slice(0, 2)
        .join("")
        .toUpperCase() || "?"
    );
  },
};

export default fmt;
