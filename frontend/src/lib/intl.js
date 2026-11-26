/* =============================================================================
   Number and date formatters, built once and reused (round 103).

   `new Intl.NumberFormat(...)`, and `toLocaleString("en-IN", …)` /
   `toLocaleDateString("en-IN", …)` with a locale or options, build a fresh ICU
   formatter on every call. That is far slower than the formatting itself. On
   the dashboards it was measurable: at phone speed, ~80–110 ms of each load
   went into rebuilding the same rupee and date formatters for every tile,
   every row and every frame of a counting-up number.

   These helpers return exactly what the call they replace returned — same
   locale, same options — but keep one formatter per (locale, options) pair.

     toNumber(1234.5)                                  // = (1234.5).toLocaleString("en-IN")
     toNumber(v, { maximumFractionDigits: 2 })         // = Number(v).toLocaleString("en-IN", {…})
     toDate(d, { day: "2-digit", month: "short" })     // = new Date(d).toLocaleDateString("en-IN", {…})
     toDateTime(d, { day: "2-digit", hour: "2-digit" }) // = new Date(d).toLocaleString("en-IN", {…})

   The date helpers are for options that name at least one date or time field
   (all of ours do); with those, Intl.DateTimeFormat and toLocale*String add no
   defaults and agree exactly. An unreadable date gives "Invalid Date", as
   toLocale*String does — Intl.DateTimeFormat.format would throw instead.
   ============================================================================= */

const numbers = new Map();
const dates = new Map();
const keyOf = (locale, options) => (options ? `${locale}|${JSON.stringify(options)}` : locale);

export function numberFormat(options, locale = "en-IN") {
  const key = keyOf(locale, options);
  let f = numbers.get(key);
  if (!f) {
    f = new Intl.NumberFormat(locale, options);
    numbers.set(key, f);
  }
  return f;
}

export function dateTimeFormat(options, locale = "en-IN") {
  const key = keyOf(locale, options);
  let f = dates.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    dates.set(key, f);
  }
  return f;
}

/** Number(value).toLocaleString(locale, options), with a reused formatter. */
export const toNumber = (value, options, locale = "en-IN") => numberFormat(options, locale).format(Number(value));

function toWhen(value, options, locale) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "Invalid Date";
  return dateTimeFormat(options, locale).format(d);
}

/** new Date(value).toLocaleDateString(locale, options) — options must name a date field. */
export const toDate = (value, options, locale = "en-IN") => toWhen(value, options, locale);

/** new Date(value).toLocaleString(locale, options) — options must name a date or time field. */
export const toDateTime = (value, options, locale = "en-IN") => toWhen(value, options, locale);

export default { numberFormat, dateTimeFormat, toNumber, toDate, toDateTime };
