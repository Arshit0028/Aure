/**
 * Reading a holiday list pasted from the company's holiday circular or a spreadsheet.
 * Pure functions — no React — so they can be checked on their own.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const iso = (y, m, d) => {
  const s = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const t = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s ? s : null;
};
/** A date as a holiday circular writes it: 2026-01-26, 26-01-2026, 26/01/2026, 26 Jan 2026, January 26, 2026. */
export function parseHolidayDate(raw) {
  const v = String(raw || "").trim().replace(/(\d)(st|nd|rd|th)\b/gi, "$1").replace(/,/g, " ").replace(/\s+/g, " ");
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(v);
  if (m) return iso(m[1], m[2], m[3]);
  m = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})$/.exec(v);
  if (m) return iso(m[3], m[2], m[1]);
  m = /^(\d{1,2})[-/. ]([a-z]{3,})[-/. ](\d{4})$/i.exec(v);
  if (m && MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) >= 0) return iso(m[3], MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, m[1]);
  m = /^([a-z]{3,}) (\d{1,2}) (\d{4})$/i.exec(v);
  if (m && MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) >= 0) return iso(m[3], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, m[2]);
  return null;
}
export const kindOf = (raw) => {
  const v = String(raw || "").toLowerCase();
  if (/national|gazett|public/.test(v)) return "NATIONAL";
  if (/optional|restricted/.test(v)) return "OPTIONAL";
  return "FESTIVAL";
};
const WEEKDAY_RX = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?$/i;
const splitLine = (line) => {
  if (line.includes("\t")) return line.split("\t");
  if (/[;|]/.test(line)) return line.split(/[;|]/);
  if (line.includes(",")) return line.split(",");
  return line.split(/\s{2,}/);
};
/**
 * Lines pasted from a spreadsheet or typed: date, holiday, type — tab, comma, semicolon or
 * two spaces between. A serial number before the date and a weekday after it are skipped, as
 * holiday circulars carry both.
 */
export function parseHolidayList(text) {
  return String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line, i) => {
    const cells = splitLine(line).map((c) => c.trim()).filter(Boolean);
    let day = null;
    let rest = [];
    for (let k = 0; k < cells.length && !day; k += 1) {
      if ((day = parseHolidayDate(cells[k]))) rest = cells.slice(k + 1);
      else if (k + 1 < cells.length && (day = parseHolidayDate(`${cells[k]} ${cells[k + 1]}`))) rest = cells.slice(k + 2);
      else {
        /* "26 Jan 2026 Republic Day" — the date is the first words of the cell. */
        const words = cells[k].split(/\s+/);
        for (let n = Math.min(4, words.length - 1); n >= 1 && !day; n -= 1) {
          if ((day = parseHolidayDate(words.slice(0, n).join(" ")))) rest = [words.slice(n).join(" "), ...cells.slice(k + 1)];
        }
      }
    }
    rest = rest.filter((c) => !WEEKDAY_RX.test(c));
    const name = (rest[0] || "").slice(0, 80);
    /* Only the first line can be a heading row ("S.No  Date  Day  Holiday"). */
    const header = i === 0 && !day && /date|holiday/i.test(line);
    return { line: i + 1, raw: line, day, name, kind: kindOf(rest.slice(1).join(" ")), header, ok: Boolean(day && name) };
  }).filter((r) => !r.header);
}
