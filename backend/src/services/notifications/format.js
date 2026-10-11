/**
 * Plain formatters for email bodies.
 *
 * Separate from the frontend's `fmt*` helpers because email has no CSS to lean
 * on and no locale from the browser — everything has to read correctly as text
 * in a client that stripped the styling.
 */

export const fmtMoneyPlain = (n, currency = "INR") => {
  if (n == null || Number.isNaN(Number(n))) return null;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(Number(n));
};

export const fmtNumPlain = (n, d = 2) => {
  if (n == null || Number.isNaN(Number(n))) return null;
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  }).format(Number(n));
};

export const fmtDatePlain = (d) => {
  if (!d) return null;
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

export const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

export default { fmtMoneyPlain, fmtNumPlain, fmtDatePlain, esc };
