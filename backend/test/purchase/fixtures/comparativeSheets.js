import ExcelJS from 'exceljs';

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

function header(ws, { title, date, vendors, withLp }) {
  ws.getCell('B1').value = title;
  ws.mergeCells('B1:N1');
  ws.getCell('A2').value = 'Vendor';
  ws.getCell('A3').value = 'Location';
  ws.getCell('A4').value = 'Contact Person Name:';
  ws.getCell('A5').value = 'CAPACITY';
  ws.getCell('A6').value = `Date :  ${date}`;
  const per = withLp ? 3 : 2;
  vendors.forEach((v, i) => {
    const from = 5 + i * per;
    ws.mergeCells(2, from, 3, from + per - 1);
    ws.getCell(2, from).value = v;
  });
  const head = ['S.No', 'Description', 'Qty', 'UOM'];
  vendors.forEach(() => head.push(...(withLp ? ['LP', 'Quoted price (INR)', 'Total'] : ['Quoted price (INR)', 'Total'])));
  ws.getRow(8).values = head;
}

export async function comparativeWorkbook() {
  const wb = new ExcelJS.Workbook();

  /* Sheet 1: SWITCHGEAR — LP, Quoted price, Total for three suppliers. */
  const s1 = wb.addWorksheet('HPSB CS');
  const v1 = ['ABB HIMALAYA', 'MAGNA METAL ABB', 'EATON'];
  header(s1, { title: 'Comparative Sheet SWITCHGEAR', date: '29-10-2026', vendors: v1, withLp: true });
  SWITCHGEAR.forEach(([desc, qty, ...rates], i) => {
    const r = 9 + i;
    s1.getRow(r).values = [i + 1, desc, qty, 'NOS'];
    rates.forEach((rate, j) => {
      const c = 5 + j * 3;
      s1.getCell(r, c).value = rate;
      s1.getCell(r, c + 1).value = rate;
      s1.getCell(r, c + 1).numFmt = '"₹"#,##0.0';
      s1.getCell(r, c + 2).value = { formula: `${s1.getColumn(c + 1).letter}${r}*C${r}`, result: Math.round(rate * qty * 100) / 100 };
    });
  });
  const end1 = 9 + SWITCHGEAR.length;
  s1.getCell(end1 + 1, 2).value = 'Total of Basic Price';
  s1.getCell(end1 + 2, 2).value = 'GST %';
  s1.getCell(end1 + 2, 4).value = 0.18;
  s1.getCell(end1 + 2, 4).numFmt = '0%';
  v1.forEach((_, j) => {
    const basic = SWITCHGEAR.reduce((t, l) => t + Math.round(l[2 + j] * l[1] * 100) / 100, 0);
    s1.getCell(end1 + 1, 7 + j * 3).value = Math.round(basic * 100) / 100;
    s1.getCell(end1 + 2, 7 + j * 3).value = Math.round(basic * 0.18 * 100) / 100;
  });

  /* Sheet 2: Auxiliary transformer — Quoted price, Total; an empty fourth supplier; terms. */
  const s2 = wb.addWorksheet('Aux. trf YARG DUVEDI INTER');
  const v2 = ['Unikon Transformer', 'Grid components', 'Alliance Engineering', ''];
  header(s2, { title: 'Comparative Sheet Auxiliary Transformer', date: '10-11-2026', vendors: v2, withLp: false });
  AUX.forEach(([desc, qty, ...rates], i) => {
    const r = 9 + i;
    s2.getRow(r).values = [i + 1, desc, qty, 'NOS'];
    rates.forEach((rate, j) => {
      const c = 5 + j * 2;
      s2.getCell(r, c).value = `₹ ${rate.toLocaleString('en-IN')}`;
      s2.getCell(r, c + 1).value = { formula: `C${r}*${rate}`, result: rate * qty };
    });
    s2.getCell(r, 12).value = 0;
  });
  const end2 = 9 + AUX.length + 1;
  const rows = [['Total of Basic Price'], ['GST %'], ['Total Amount with TAX'], [], ['Freight', 'EXTRA', 'EXTRA', 'EXTRA', 'Extra'], ['Delivery', '', '', '', '10 DAYS'], ['WARRANTY PERIOD'], ['PAYMENT TERMS', 'ADVANCE', 'One month PDC', '100% ADVANCE']];
  rows.forEach((cells, k) => {
    const r = end2 + k;
    s2.getCell(r, 2).value = cells[0] || null;
    cells.slice(1).forEach((v, j) => { if (v) s2.getCell(r, 5 + j * 2).value = v; });
  });
  s2.getCell(end2 + 1, 4).value = '18%';
  [0, 1, 2].forEach((j) => {
    const basic = AUX.reduce((t, l) => t + l[2 + j] * l[1], 0);
    s2.getCell(end2, 6 + j * 2).value = basic;
    s2.getCell(end2 + 1, 6 + j * 2).value = Math.round(basic * 0.18);
    s2.getCell(end2 + 2, 6 + j * 2).value = Math.round(basic * 1.18);
  });
  s2.getCell(end2 + 9, 2).value = 'Prepared By\n(MANOJ KUMAR)';
  s2.getCell(end2 + 9, 8).value = 'Approved By\n(MR. AMARDEEP SINGH)';

  /* A sheet that is not a comparison. */
  wb.addWorksheet('Sheet10').getCell('A1').value = 'Notes';
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const EXPECTED = { SWITCHGEAR, AUX };
export default comparativeWorkbook;
