import crypto from 'node:crypto';
import mongoose from 'mongoose';

/**
 * Report centre — reports that hold up in an annual audit.
 *
 *   One definition per report: what it counts (its "basis", printed on screen
 *   and in every export), its columns with types, which columns total.
 *
 *   Periods are calendar days in India Standard Time, inclusive at both ends:
 *   1 Apr – 31 Mar means 1 Apr 00:00 IST to 31 Mar 23:59:59.999 IST. (The old
 *   reports parsed "2026-10-08" as midnight UTC, so the last day was cut off
 *   and early-morning documents landed on the wrong day.)
 *
 *   Only documents that reached the books count: posted invoices and bills;
 *   drafts, cancelled and withdrawn documents never do. Each document is
 *   counted once — invoices are grouped by their own id before anything else,
 *   lookups never drop a row (an unknown customer shows as such instead of
 *   silently disappearing), and line-level reports are reconciled back to
 *   document totals.
 *
 *   Every run carries: period, plant, generated at / by, row count, totals and
 *   a checksum of the rows, so two people running the same report can show
 *   they got the same figures. The sales register also checks the invoice
 *   number series for gaps and duplicates. Every CSV export is audit-logged.
 */

const IST = '+05:30';
const TZ = 'Asia/Kolkata';
const M = (n) => mongoose.models[n];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const POSTED = ['POSTED', 'PARTIAL', 'CLOSED', 'COMPLETED'];
const oid = (v) => new mongoose.Types.ObjectId(String(v));

/* ------------------------------------------------------------------------ *
 * Periods
 * ------------------------------------------------------------------------ */

/** Pure: an inclusive IST day range. Tested. */
export function period({ from, to } = {}, now = new Date()) {
  const today = new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const f = String(from || '').slice(0, 10) || `${today.slice(0, 8)}01`;
  const t = String(to || '').slice(0, 10) || today;
  for (const d of [f, t]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00${IST}`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) {
      throw E(400, `"${d}" is not a date (YYYY-MM-DD).`, 'BAD_DATE');
    }
  }
  if (f > t) throw E(400, 'The start date is after the end date.', 'BAD_RANGE');
  const start = new Date(`${f}T00:00:00.000${IST}`);
  const end = new Date(`${t}T23:59:59.999${IST}`);
  if (end - start > 5.1 * 365 * 864e5) throw E(400, 'Choose a period of at most five years.', 'BAD_RANGE');
  return { from: f, to: t, start, end };
}

/** Pure: Indian financial year presets for a date. */
export function presets(now = new Date()) {
  const d = new Date(now.getTime() + 5.5 * 3600e3);
  const y = d.getUTCFullYear(); const m = d.getUTCMonth();
  const iso = (Y, M0, D) => new Date(Date.UTC(Y, M0, D)).toISOString().slice(0, 10);
  const fyStart = m >= 3 ? y : y - 1;
  const q = Math.floor(((m + 9) % 12) / 3); // FY quarter 0..3 (Apr–Jun = 0)
  const qStartMonth = (3 + q * 3) % 12; const qYear = qStartMonth >= 3 ? fyStart : fyStart + 1;
  const today = d.toISOString().slice(0, 10);
  return [
    { key: 'THIS_MONTH', label: 'This month', from: iso(y, m, 1), to: today },
    { key: 'LAST_MONTH', label: 'Last month', from: iso(y, m - 1, 1), to: iso(y, m, 0) },
    { key: 'THIS_QUARTER', label: 'This quarter', from: iso(qYear, qStartMonth, 1), to: today },
    { key: 'THIS_FY', label: `FY ${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, from: iso(fyStart, 3, 1), to: today },
    { key: 'LAST_FY', label: `FY ${fyStart - 1}-${String(fyStart % 100).padStart(2, '0')}`, from: iso(fyStart - 1, 3, 1), to: iso(fyStart, 2, 31) },
  ];
}

/* ------------------------------------------------------------------------ *
 * Definitions
 * ------------------------------------------------------------------------ */

const inPeriod = (ctx, field = 'date') => ({ [field]: { $gte: ctx.start, $lte: ctx.end }, ...(ctx.plant ? { plant: ctx.plant } : {}) });
const lineTaxable = { $multiply: [{ $ifNull: ['$lines.quantity', 0] }, { $ifNull: ['$lines.rate', 0] }, { $subtract: [1, { $divide: [{ $ifNull: ['$lines.discountPct', 0] }, 100] }] }] };
const cgstOf = { $ifNull: ['$cgstTotal', { $ifNull: ['$soBilling.gst.cgst', { $ifNull: ['$woBilling.gst.cgst', 0] }] }] };
const sgstOf = { $ifNull: ['$sgstTotal', { $ifNull: ['$soBilling.gst.sgst', { $ifNull: ['$woBilling.gst.sgst', 0] }] }] };
const igstOf = { $ifNull: ['$igstTotal', { $ifNull: ['$soBilling.gst.igst', { $ifNull: ['$woBilling.gst.igst', 0] }] }] };
const taxableOf = { $ifNull: ['$taxableValue', { $ifNull: ['$subTotal', 0] }] };

export const REPORTS = [
  {
    key: 'sales-register', label: 'Sales register', group: 'Sales & GST', dated: true, audit: true,
    basis: 'Every tax invoice dated in the period, in number order — cancelled ones listed with zero value so the number series is complete. Totals count posted invoices only.',
    columns: [
      { key: 'number', label: 'Invoice no.', type: 'text' }, { key: 'date', label: 'Date', type: 'date' }, { key: 'status', label: 'Status', type: 'text' },
      { key: 'customer', label: 'Customer', type: 'text' }, { key: 'gstin', label: 'Customer GSTIN', type: 'text' }, { key: 'placeOfSupply', label: 'Place of supply', type: 'text' },
      { key: 'salesOrder', label: 'Sales order', type: 'text' }, { key: 'taxable', label: 'Taxable value', type: 'money', total: true },
      { key: 'cgst', label: 'CGST', type: 'money', total: true }, { key: 'sgst', label: 'SGST', type: 'money', total: true }, { key: 'igst', label: 'IGST', type: 'money', total: true },
      { key: 'total', label: 'Invoice value', type: 'money', total: true },
    ],
    async run(ctx) {
      const rows = await M('SalesInvoice').aggregate([
        { $match: { ...inPeriod(ctx), status: { $nin: ['DRAFT'] } } },
        { $lookup: { from: 'customers', localField: 'customer', foreignField: '_id', as: 'c' } },
        { $lookup: { from: 'salesorders', localField: 'salesOrder', foreignField: '_id', as: 'so' } },
        { $project: { number: 1, date: 1, status: 1, customer: { $ifNull: [{ $first: '$c.name' }, '(unknown customer)'] }, gstin: { $ifNull: [{ $first: '$c.gstin' }, ''] },
          placeOfSupply: { $ifNull: ['$soBilling.placeOfSupplyCode', { $ifNull: ['$placeOfSupply', ''] }] }, salesOrder: { $ifNull: [{ $first: '$so.number' }, ''] },
          taxable: taxableOf, cgst: cgstOf, sgst: sgstOf, igst: igstOf, total: { $ifNull: ['$grandTotal', 0] } } },
        { $sort: { number: 1 } },
      ]);
      return rows.map((r) => (POSTED.includes(r.status) ? r : { ...r, taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 }));
    },
    integrity: (rows) => numberSeriesCheck(rows),
  },
  {
    key: 'sales-by-customer', label: 'Sales by customer', group: 'Sales & GST', dated: true,
    basis: 'Posted tax invoices dated in the period, grouped by customer. Each invoice counted once; values before GST unless stated.',
    columns: [
      { key: 'code', label: 'Code', type: 'text' }, { key: 'customer', label: 'Customer', type: 'text' }, { key: 'gstin', label: 'GSTIN', type: 'text' },
      { key: 'invoices', label: 'Invoices', type: 'int', total: true }, { key: 'taxable', label: 'Taxable value', type: 'money', total: true },
      { key: 'tax', label: 'GST', type: 'money', total: true }, { key: 'total', label: 'Invoice value', type: 'money', total: true }, { key: 'outstanding', label: 'Outstanding now', type: 'money', total: true },
    ],
    run: (ctx) => M('SalesInvoice').aggregate([
      { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
      { $group: { _id: '$customer', invoices: { $addToSet: '$_id' }, taxable: { $sum: taxableOf }, tax: { $sum: { $ifNull: ['$taxTotal', 0] } }, total: { $sum: { $ifNull: ['$grandTotal', 0] } }, outstanding: { $sum: { $ifNull: ['$outstanding', 0] } } } },
      { $lookup: { from: 'customers', localField: '_id', foreignField: '_id', as: 'c' } },
      { $project: { _id: 0, code: { $ifNull: [{ $first: '$c.code' }, ''] }, customer: { $ifNull: [{ $first: '$c.name' }, '(unknown customer)'] }, gstin: { $ifNull: [{ $first: '$c.gstin' }, ''] }, invoices: { $size: '$invoices' }, taxable: 1, tax: 1, total: 1, outstanding: 1 } },
      { $sort: { total: -1, code: 1 } },
    ]),
  },
  {
    key: 'sales-by-product', label: 'Sales by product', group: 'Sales & GST', dated: true,
    basis: 'Lines of posted tax invoices dated in the period, by product: quantity and taxable value (quantity × rate − line discount). Reconciled to the invoices\' taxable totals.',
    columns: [
      { key: 'sku', label: 'Code', type: 'text' }, { key: 'product', label: 'Product', type: 'text' }, { key: 'hsn', label: 'HSN', type: 'text' },
      { key: 'invoices', label: 'Invoices', type: 'int' }, { key: 'qty', label: 'Quantity', type: 'qty', total: true },
      { key: 'avgRate', label: 'Average net rate', type: 'money' }, { key: 'taxable', label: 'Taxable value', type: 'money', total: true },
    ],
    run: (ctx) => M('SalesInvoice').aggregate([
      { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
      { $unwind: '$lines' },
      { $group: { _id: '$lines.item', invoices: { $addToSet: '$_id' }, qty: { $sum: { $ifNull: ['$lines.quantity', 0] } }, taxable: { $sum: lineTaxable }, hsn: { $first: '$lines.hsnCode' } } },
      { $lookup: { from: 'items', localField: '_id', foreignField: '_id', as: 'i' } },
      { $project: { _id: 0, sku: { $ifNull: [{ $first: '$i.sku' }, ''] }, product: { $ifNull: [{ $first: '$i.name' }, '(unknown item)'] }, hsn: { $ifNull: ['$hsn', ''] }, invoices: { $size: '$invoices' }, qty: 1, taxable: 1, avgRate: { $cond: [{ $gt: ['$qty', 0] }, { $divide: ['$taxable', '$qty'] }, 0] } } },
      { $sort: { taxable: -1, sku: 1 } },
    ]),
    reconcile: async (ctx, totals) => reconcileTaxable(ctx, totals.taxable),
  },
  {
    key: 'hsn-summary', label: 'HSN summary (GSTR-1 table 12)', group: 'Sales & GST', dated: true,
    basis: 'Lines of posted tax invoices dated in the period by HSN and GST rate: quantity, taxable value and tax at the line\'s rate, split CGST+SGST (same state) or IGST (other state). Reconciled to invoice totals.',
    columns: [
      { key: 'hsn', label: 'HSN', type: 'text' }, { key: 'rate', label: 'GST %', type: 'pct' }, { key: 'uqc', label: 'UQC', type: 'text' },
      { key: 'qty', label: 'Quantity', type: 'qty', total: true }, { key: 'taxable', label: 'Taxable value', type: 'money', total: true },
      { key: 'igst', label: 'IGST', type: 'money', total: true }, { key: 'cgst', label: 'CGST', type: 'money', total: true }, { key: 'sgst', label: 'SGST', type: 'money', total: true },
    ],
    run: async (ctx) => {
      const rows = await M('SalesInvoice').aggregate([
        { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
        { $addFields: { inter: { $eq: [{ $ifNull: ['$soBilling.supplyType', '$woBilling.supplyType'] }, 'INTER'] } } },
        { $unwind: '$lines' },
        { $lookup: { from: 'uoms', localField: 'lines.uom', foreignField: '_id', as: 'u' } },
        { $project: { hsn: { $ifNull: ['$lines.hsnCode', ''] }, rate: { $ifNull: ['$lines.taxRate', 0] }, uqc: { $ifNull: [{ $first: '$u.code' }, 'NOS'] }, qty: { $ifNull: ['$lines.quantity', 0] }, taxable: lineTaxable, inter: 1 } },
        { $addFields: { tax: { $divide: [{ $multiply: ['$taxable', '$rate'] }, 100] } } },
        { $group: { _id: { hsn: '$hsn', rate: '$rate', uqc: '$uqc' }, qty: { $sum: '$qty' }, taxable: { $sum: '$taxable' },
          igst: { $sum: { $cond: ['$inter', '$tax', 0] } }, cgst: { $sum: { $cond: ['$inter', 0, { $divide: ['$tax', 2] }] } }, sgst: { $sum: { $cond: ['$inter', 0, { $divide: ['$tax', 2] }] } } } },
        { $project: { _id: 0, hsn: '$_id.hsn', rate: '$_id.rate', uqc: '$_id.uqc', qty: 1, taxable: 1, igst: 1, cgst: 1, sgst: 1 } },
        { $sort: { hsn: 1, rate: 1 } },
      ]);
      return rows;
    },
    reconcile: async (ctx, totals) => reconcileTaxable(ctx, totals.taxable),
  },
  {
    key: 'purchase-register', label: 'Purchase register', group: 'Purchase', dated: true, audit: true,
    basis: 'Posted vendor bills dated in the period, in number order, with the supplier\'s own bill number and date.',
    columns: [
      { key: 'number', label: 'Bill no.', type: 'text' }, { key: 'date', label: 'Date', type: 'date' }, { key: 'supplier', label: 'Supplier', type: 'text' },
      { key: 'gstin', label: 'Supplier GSTIN', type: 'text' }, { key: 'supplierBillNo', label: 'Supplier invoice', type: 'text' }, { key: 'supplierBillDate', label: 'Supplier invoice date', type: 'date' },
      { key: 'taxable', label: 'Taxable value', type: 'money', total: true }, { key: 'tax', label: 'GST', type: 'money', total: true }, { key: 'total', label: 'Bill value', type: 'money', total: true },
    ],
    run: (ctx) => M('VendorBill').aggregate([
      { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
      { $lookup: { from: 'suppliers', localField: 'supplier', foreignField: '_id', as: 's' } },
      { $project: { _id: 0, number: 1, date: 1, supplier: { $ifNull: [{ $first: '$s.name' }, '(unknown supplier)'] }, gstin: { $ifNull: [{ $first: '$s.gstin' }, ''] },
        supplierBillNo: { $ifNull: ['$supplierBillNo', ''] }, supplierBillDate: '$supplierBillDate', taxable: { $ifNull: ['$subTotal', 0] }, tax: { $ifNull: ['$taxTotal', 0] }, total: { $ifNull: ['$grandTotal', 0] } } },
      { $sort: { number: 1 } },
    ]),
  },
  {
    key: 'purchase-by-supplier', label: 'Purchase orders by supplier', group: 'Purchase', dated: true,
    basis: 'Purchase orders dated in the period that were issued (not draft, rejected or cancelled), by supplier. Order value, not billed value.',
    columns: [
      { key: 'code', label: 'Code', type: 'text' }, { key: 'supplier', label: 'Supplier', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'int', total: true }, { key: 'value', label: 'Order value', type: 'money', total: true },
    ],
    run: (ctx) => M('PurchaseOrder').aggregate([
      { $match: { ...inPeriod(ctx), status: { $nin: ['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'] } } },
      { $group: { _id: '$supplier', orders: { $addToSet: '$_id' }, value: { $sum: { $ifNull: ['$grandTotal', 0] } } } },
      { $lookup: { from: 'suppliers', localField: '_id', foreignField: '_id', as: 's' } },
      { $project: { _id: 0, code: { $ifNull: [{ $first: '$s.code' }, ''] }, supplier: { $ifNull: [{ $first: '$s.name' }, '(unknown supplier)'] }, orders: { $size: '$orders' }, value: 1 } },
      { $sort: { value: -1, code: 1 } },
    ]),
  },
  {
    key: 'gst-summary', label: 'GST summary (outward vs input)', group: 'Sales & GST', dated: true,
    basis: 'Outward: posted tax invoices dated in the period. Input: posted vendor bills dated in the period. Net = output tax − input tax (before credit-note and ITC-reversal adjustments).',
    columns: [
      { key: 'side', label: '', type: 'text' }, { key: 'documents', label: 'Documents', type: 'int' }, { key: 'taxable', label: 'Taxable value', type: 'money' },
      { key: 'cgst', label: 'CGST', type: 'money' }, { key: 'sgst', label: 'SGST', type: 'money' }, { key: 'igst', label: 'IGST', type: 'money' }, { key: 'tax', label: 'Total GST', type: 'money' },
    ],
    run: async (ctx) => {
      const [o] = await M('SalesInvoice').aggregate([
        { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
        { $group: { _id: null, documents: { $sum: 1 }, taxable: { $sum: taxableOf }, cgst: { $sum: cgstOf }, sgst: { $sum: sgstOf }, igst: { $sum: igstOf }, tax: { $sum: { $ifNull: ['$taxTotal', 0] } } } },
      ]);
      const [i] = M('VendorBill') ? await M('VendorBill').aggregate([
        { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
        { $group: { _id: null, documents: { $sum: 1 }, taxable: { $sum: { $ifNull: ['$subTotal', 0] } }, cgst: { $sum: { $ifNull: ['$cgstTotal', 0] } }, sgst: { $sum: { $ifNull: ['$sgstTotal', 0] } }, igst: { $sum: { $ifNull: ['$igstTotal', 0] } }, tax: { $sum: { $ifNull: ['$taxTotal', 0] } } } },
      ]) : [];
      const z = { documents: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0 };
      const out = { ...z, ...o }; const inp = { ...z, ...i };
      return [
        { side: 'Outward supplies (output tax)', ...out, _id: undefined },
        { side: 'Inward supplies (input tax)', ...inp, _id: undefined },
        { side: 'Net payable', documents: null, taxable: null, cgst: out.cgst - inp.cgst, sgst: out.sgst - inp.sgst, igst: out.igst - inp.igst, tax: out.tax - inp.tax },
      ];
    },
  },
  {
    key: 'stock-movement', label: 'Stock movement', group: 'Inventory', dated: true,
    basis: 'Stock ledger entries posted in the period, by item and movement type. Quantities and values are signed: receipts +, issues −.',
    columns: [
      { key: 'sku', label: 'Code', type: 'text' }, { key: 'item', label: 'Item', type: 'text' }, { key: 'movement', label: 'Movement', type: 'text' },
      { key: 'entries', label: 'Entries', type: 'int', total: true }, { key: 'qty', label: 'Quantity', type: 'qty' }, { key: 'value', label: 'Value', type: 'money', total: true },
    ],
    run: (ctx) => M('StockLedgerEntry').aggregate([
      { $match: { postedAt: { $gte: ctx.start, $lte: ctx.end }, ...(ctx.plant ? { plant: ctx.plant } : {}) } },
      { $addFields: { sign: { $cond: [{ $eq: ['$direction', 'OUT'] }, -1, 1] } } },
      { $group: { _id: { item: '$item', type: '$movementType' }, entries: { $sum: 1 }, qty: { $sum: { $multiply: ['$sign', { $ifNull: ['$quantity', 0] }] } }, value: { $sum: { $multiply: ['$sign', { $ifNull: ['$value', 0] }] } } } },
      { $lookup: { from: 'items', localField: '_id.item', foreignField: '_id', as: 'i' } },
      { $project: { _id: 0, sku: { $ifNull: [{ $first: '$i.sku' }, ''] }, item: { $ifNull: [{ $first: '$i.name' }, '(unknown item)'] }, movement: '$_id.type', entries: 1, qty: 1, value: 1 } },
      { $sort: { sku: 1, movement: 1 } },
    ]),
  },
  {
    key: 'production-output', label: 'Production output by day', group: 'Production', dated: true,
    basis: 'Posted production entries in the period, by calendar day in India time.',
    columns: [
      { key: 'date', label: 'Day', type: 'text' }, { key: 'entries', label: 'Entries', type: 'int', total: true },
      { key: 'ok', label: 'Good qty', type: 'qty', total: true }, { key: 'scrap', label: 'Scrap', type: 'qty', total: true }, { key: 'rework', label: 'Rework', type: 'qty', total: true },
      { key: 'downtime', label: 'Downtime (min)', type: 'int', total: true },
    ],
    run: (ctx) => M('ProductionEntry').aggregate([
      { $match: { ...inPeriod(ctx), status: 'POSTED' } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: TZ } }, entries: { $sum: 1 }, ok: { $sum: { $ifNull: ['$okQty', 0] } }, scrap: { $sum: { $ifNull: ['$scrapQty', 0] } }, rework: { $sum: { $ifNull: ['$reworkQty', 0] } }, downtime: { $sum: { $ifNull: ['$downtimeMinutes', 0] } } } },
      { $project: { _id: 0, date: '$_id', entries: 1, ok: 1, scrap: 1, rework: 1, downtime: 1 } },
      { $sort: { date: 1 } },
    ]),
  },
];

/* ------------------------------------------------------------------------ *
 * Integrity
 * ------------------------------------------------------------------------ */

/** Pure: duplicates and gaps in invoice numbers, per series ("INV/2026/"). Tested. */
export function numberSeriesCheck(rows) {
  const warnings = [];
  const series = new Map();
  for (const r of rows) {
    const m = /^(.*?)(\d+)$/.exec(String(r.number || ''));
    if (!m) continue;
    const s = series.get(m[1]) || { nums: [], seen: new Map() };
    const n = Number(m[2]);
    s.nums.push(n);
    s.seen.set(n, (s.seen.get(n) || 0) + 1);
    series.set(m[1], s);
  }
  for (const [stem, s] of series) {
    const dups = [...s.seen].filter(([, c]) => c > 1).map(([n]) => n);
    if (dups.length) warnings.push({ code: 'DUPLICATE_NUMBER', message: `${stem}: number(s) ${dups.join(', ')} appear more than once.` });
    const sorted = [...new Set(s.nums)].sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < sorted.length; i += 1) for (let n = sorted[i - 1] + 1; n < sorted[i] && gaps.length < 50; n += 1) gaps.push(n);
    if (gaps.length) warnings.push({ code: 'GAP', message: `${stem}: no invoice numbered ${gaps.join(', ')} in this period — check whether they fall outside it or were never issued.` });
  }
  return warnings;
}

async function reconcileTaxable(ctx, linesTaxable) {
  const [d] = await M('SalesInvoice').aggregate([
    { $match: { ...inPeriod(ctx), status: { $in: POSTED } } },
    { $group: { _id: null, taxable: { $sum: taxableOf } } },
  ]);
  const docs = r2(d?.taxable || 0);
  const diff = r2(docs - r2(linesTaxable));
  return Math.abs(diff) > 1
    ? [{ code: 'RECONCILIATION', message: `Lines add up to ₹${r2(linesTaxable)} but the invoices' taxable total is ₹${docs} (difference ₹${diff}). Usually invoice-level rounding or discounts; check before filing.` }]
    : [{ code: 'RECONCILED', level: 'ok', message: `Reconciled to invoice totals (₹${docs}).` }];
}

/* ------------------------------------------------------------------------ *
 * Running
 * ------------------------------------------------------------------------ */

const ROUND = { money: r2, qty: r3, pct: r2, int: (n) => Math.round(Number(n) || 0) };

/** Pure: rounds, totals and fingerprints the rows. Tested. */
export function finish(def, rawRows) {
  const rows = rawRows.map((r) => Object.fromEntries(def.columns.map((c) => {
    const v = r[c.key];
    if (v == null) return [c.key, null];
    if (c.type === 'date') return [c.key, new Date(v).toISOString()];
    return [c.key, ROUND[c.type] ? ROUND[c.type](v) : String(v)];
  })));
  const totals = {};
  for (const c of def.columns) if (c.total) totals[c.key] = (ROUND[c.type] || r2)(rows.reduce((s, r) => s + (Number(r[c.key]) || 0), 0));
  const checksum = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
  return { rows, totals, checksum };
}

export const catalogue = () => REPORTS.map(({ key, label, group, dated, basis, audit }) => ({ key, label, group, dated: Boolean(dated), basis, audit: Boolean(audit) }));

export async function runReport(key, query = {}, actor) {
  const def = REPORTS.find((r) => r.key === key);
  if (!def) throw E(404, 'No such report.', 'NOT_FOUND');
  const p = def.dated ? period(query) : { from: null, to: null };
  let plant = null; let plantLabel = 'All plants';
  if (query.plant) {
    if (!mongoose.isValidObjectId(query.plant)) throw E(400, 'Unknown plant.', 'BAD_PLANT');
    const pl = await M('Plant')?.findById(query.plant).select('code name').lean();
    if (!pl) throw E(400, 'Unknown plant.', 'BAD_PLANT');
    plant = oid(pl._id); plantLabel = `${pl.code} — ${pl.name}`;
  }
  const ctx = { ...p, plant };
  const { rows, totals, checksum } = finish(def, await def.run(ctx));
  const warnings = [...(def.integrity ? def.integrity(rows) : []), ...(def.reconcile ? await def.reconcile(ctx, totals) : [])];
  return {
    report: { key: def.key, label: def.label, group: def.group, basis: def.basis },
    columns: def.columns,
    rows, totals, warnings,
    meta: { from: p.from, to: p.to, timezone: 'IST (UTC+05:30)', plant: plantLabel, rowCount: rows.length, checksum, generatedAt: new Date().toISOString(), generatedBy: actor?.name || actor?.email || null },
  };
}

/* ------------------------------------------------------------------------ *
 * CSV
 * ------------------------------------------------------------------------ */

const ddmmyyyy = (iso) => (iso ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}` : '');
/** Excel would run a cell starting with = + - @ as a formula; such text is quoted with a leading apostrophe. */
export function csvCell(v, type) {
  if (v == null) return '';
  let s;
  if (type === 'date') s = ddmmyyyy(new Date(new Date(v).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10));
  else if (['money', 'pct'].includes(type)) s = Number(v).toFixed(2);
  else if (type === 'qty') s = String(r3(v));
  else s = String(v);
  if (type === 'text' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(result) {
  const { report, columns, rows, totals, meta, warnings } = result;
  const line = (cells) => cells.join(',');
  const out = [
    line(['Report', csvCell(report.label, 'text')]),
    line(['Period', meta.from ? `${ddmmyyyy(meta.from)} to ${ddmmyyyy(meta.to)} (${meta.timezone})` : 'As of generation time']),
    line(['Plant', csvCell(meta.plant, 'text')]),
    line(['Basis', csvCell(report.basis, 'text')]),
    line(['Generated', csvCell(`${new Date(meta.generatedAt).toLocaleString('en-IN', { timeZone: TZ })} IST${meta.generatedBy ? ` by ${meta.generatedBy}` : ''}`, 'text')]),
    line(['Rows', String(meta.rowCount)]),
    line(['Checksum', meta.checksum]),
    ...(warnings || []).filter((w) => w.level !== 'ok').map((w) => line(['Check', csvCell(w.message, 'text')])),
    '',
    line(columns.map((c) => csvCell(c.label || c.key, 'text'))),
    ...rows.map((r) => line(columns.map((c) => csvCell(r[c.key], c.type)))),
  ];
  if (Object.keys(totals).length) out.push(line(columns.map((c, i) => (i === 0 ? 'TOTAL' : c.key in totals ? csvCell(totals[c.key], c.type) : ''))));
  return `\uFEFF${out.join('\r\n')}\r\n`;
}

export default { REPORTS, catalogue, runReport, toCsv, period, presets, finish, numberSeriesCheck, csvCell };
