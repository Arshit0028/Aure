/**
 * CSV export.
 *
 * The brief asks for export across every list, and a spreadsheet is what people actually do
 * with sales data — a manager takes the pipeline into a meeting, finance reconciles against
 * their own numbers. CSV rather than XLSX because it opens everywhere and adds no dependency.
 */

const pick = (row, path) => path.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), row);

/**
 * Escapes one value.
 *
 * The leading-character guard is not decoration: a value beginning with `=`, `+`, `-` or `@`
 * is executed as a formula when the file is opened in Excel, which turns an exported customer
 * name into an attack on whoever opens it. Prefixing a quote neutralises that and is invisible
 * in the cell.
 */
function cell(value) {
  if (value === null || value === undefined) return '';

  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';

  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;

  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Builds a CSV from rows and a column map of `[path, header]` pairs.
 * The BOM makes Excel open a UTF-8 file correctly; without it rupee signs arrive as mojibake.
 */
export function toCsv(rows, columns) {
  const header = columns.map(([, label]) => cell(label)).join(',');
  const body = rows.map((row) => columns.map(([path]) => cell(pick(row, path))).join(','));
  return `\uFEFF${[header, ...body].join('\r\n')}`;
}

export default toCsv;
