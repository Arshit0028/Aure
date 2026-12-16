import XLSX from 'xlsx';

/**
 * A workbook laid out like the plant's comparative sheets (the photographs of 29-10-2026 and
 * 10-11-2026): a title row, the Vendor / Location / Contact / Capacity / Date block, supplier names
 * merged over their columns, LP · Quoted price · Total per supplier (or Quoted price · Total), totals
 * written as formulas, an 18 % GST cell, and Freight / Delivery / Warranty / Payment terms rows.
 * The second sheet has an empty fourth supplier column, as on the screen.
 */

const SWITCHGEAR = [
  ['1000Amp, 800V, 50kA TP ACB with LSIG MP Release (OL/SC/EF) Protection MF', 1, 140582.4, 122000, 122560],
  ['Digital Multifunction Meter, CL.1.0', 7, 3897.6, 3898, 2970],
  ['6A, 10kA 1P MCB - Control', 40, 142, 142, 105],
  ['250Amp, 800V, 25kA TP MCCB with TMD Release (OL/SC/EF)', 12, 32255.8, 30000, 10200],
  ['Extended Rotary Handle', 12, 2774.4, 2774, 1920],
  ['Phase Spreader (Set of 6) rated for 250A', 12, 3019.2, 3019.2, 2970],
  ['3P+E - Surge Protection Device, Class: 2, Rated for 800V', 7, 8625, 8625, 7530],
];

const AUX = [
  ['1500VA 3Phase Auxiliary Transformer TR 800V/415V', 3, 18000, 12900, 20000],
  ['5KVAR 800V/415V AC 3Phase Auxiliary Transformer', 3, 40000, 36000, 42000],
  ['3KVAR 800V/415V AC 3Phase Auxiliary Transformer', 1, 30000, 23000, 32000],
];

// Write the same merged headings, numeric formats, cached formulas and values directly.
function cell(ws, r, c, value, format) {
  const pos = typeof r === 'string' ? XLSX.utils.decode_cell(r) : { r: r - 1, c: c - 1 };
  if (typeof r === 'string') { format = value; value = c; }
  const address = XLSX.utils.encode_cell(pos);
  const current = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
  current.e.r = Math.max(current.e.r, pos.r);
  current.e.c = Math.max(current.e.c, pos.c);
  ws['!ref'] = XLSX.utils.encode_range(current);
  if (value == null) return;
  const valueCell = typeof value === 'object' ? { t: 'n', f: value.formula, v: value.result } : { t: typeof value === 'number' ? 'n' : 's', v: value };
  if (format) valueCell.z = format;
  ws[address] = valueCell;
}
function row(ws, r, values) { values.forEach((value, i) => cell(ws, r, i + 1, value)); }
function merge(ws, range) { (ws['!merges'] ||= []).push(XLSX.utils.decode_range(range)); }
function sheet(wb, name) { const ws = {}; XLSX.utils.book_append_sheet(wb, ws, name); return ws; }

function header(ws, { title, date, vendors, withLp }) {
  cell(ws, 'B1', title);
  merge(ws, 'B1:N1');
  cell(ws, 'A2', 'Vendor');
  cell(ws, 'A3', 'Location');
  cell(ws, 'A4', 'Contact Person Name:');
  cell(ws, 'A5', 'CAPACITY');
  cell(ws, 'A6', `Date :  ${date}`);
  const per = withLp ? 3 : 2;
  vendors.forEach((v, i) => {
    const from = 5 + i * per;
    merge(ws, XLSX.utils.encode_range({ s: { r: 1, c: from - 1 }, e: { r: 2, c: from + per - 2 } }));
    cell(ws, 2, from, v);
  });
  const head = ['S.No', 'Description', 'Qty', 'UOM'];
  vendors.forEach(() => head.push(...(withLp ? ['LP', 'Quoted price (INR)', 'Total'] : ['Quoted price (INR)', 'Total'])));
  row(ws, 8, head);
}

export async function comparativeWorkbook() {
  const wb = XLSX.utils.book_new();

  /* Sheet 1: SWITCHGEAR — LP, Quoted price, Total for three suppliers. */
  const s1 = sheet(wb, 'HPSB CS');
  const v1 = ['ABB HIMALAYA', 'MAGNA METAL ABB', 'EATON'];
  header(s1, { title: 'Comparative Sheet SWITCHGEAR', date: '29-10-2026', vendors: v1, withLp: true });
  SWITCHGEAR.forEach(([desc, qty, ...rates], i) => {
    const r = 9 + i;
    row(s1, r, [i + 1, desc, qty, 'NOS']);
    rates.forEach((rate, j) => {
      const c = 5 + j * 3;
      cell(s1, r, c, rate);
      cell(s1, r, c + 1, rate);
      s1[XLSX.utils.encode_cell({ r: r - 1, c })].z = '"₹"#,##0.0';
      cell(s1, r, c + 2, { formula: `${XLSX.utils.encode_col(c)}${r}*C${r}`, result: Math.round(rate * qty * 100) / 100 });
    });
  });
  const end1 = 9 + SWITCHGEAR.length;
  cell(s1, end1 + 1, 2, 'Total of Basic Price');
  cell(s1, end1 + 2, 2, 'GST %');
  cell(s1, end1 + 2, 4, 0.18);
  s1[XLSX.utils.encode_cell({r: end1+1,c:3})].z = '0%';
  v1.forEach((_, j) => {
    const basic = SWITCHGEAR.reduce((t, l) => t + Math.round(l[2 + j] * l[1] * 100) / 100, 0);
    cell(s1, end1 + 1, 7 + j * 3, Math.round(basic * 100) / 100);
    cell(s1, end1 + 2, 7 + j * 3, Math.round(basic * 0.18 * 100) / 100);
  });

  /* Sheet 2: Auxiliary transformer — Quoted price, Total; an empty fourth supplier; terms. */
  const s2 = sheet(wb, 'Aux. trf YARG DUVEDI INTER');
  const v2 = ['Unikon Transformer', 'Grid components', 'Alliance Engineering', ''];
  header(s2, { title: 'Comparative Sheet Auxiliary Transformer', date: '10-11-2026', vendors: v2, withLp: false });
  AUX.forEach(([desc, qty, ...rates], i) => {
    const r = 9 + i;
    row(s2, r, [i + 1, desc, qty, 'NOS']);
    rates.forEach((rate, j) => {
      const c = 5 + j * 2;
      cell(s2, r, c, `₹ ${rate.toLocaleString('en-IN')}`);
      cell(s2, r, c + 1, { formula: `C${r}*${rate}`, result: rate * qty });
    });
    cell(s2, r, 12, 0);
  });
  const end2 = 9 + AUX.length + 1;
  const rows = [['Total of Basic Price'], ['GST %'], ['Total Amount with TAX'], [], ['Freight', 'EXTRA', 'EXTRA', 'EXTRA', 'Extra'], ['Delivery', '', '', '', '10 DAYS'], ['WARRANTY PERIOD'], ['PAYMENT TERMS', 'ADVANCE', 'One month PDC', '100% ADVANCE']];
  rows.forEach((cells, k) => {
    const r = end2 + k;
    cell(s2, r, 2, cells[0] || null);
    cells.slice(1).forEach((v, j) => { if (v) cell(s2, r, 5 + j * 2, v); });
  });
  cell(s2, end2 + 1, 4, '18%');
  [0, 1, 2].forEach((j) => {
    const basic = AUX.reduce((t, l) => t + l[2 + j] * l[1], 0);
    cell(s2, end2, 6 + j * 2, basic);
    cell(s2, end2 + 1, 6 + j * 2, Math.round(basic * 0.18));
    cell(s2, end2 + 2, 6 + j * 2, Math.round(basic * 1.18));
  });
  cell(s2, end2 + 9, 2, 'Prepared By\n(MANOJ KUMAR)');
  cell(s2, end2 + 9, 8, 'Approved By\n(MR. AMARDEEP SINGH)');

  /* A sheet that is not a comparison. */
  cell(sheet(wb, 'Sheet10'), 'A1', 'Notes');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

export const EXPECTED = { SWITCHGEAR, AUX };
export default comparativeWorkbook;
