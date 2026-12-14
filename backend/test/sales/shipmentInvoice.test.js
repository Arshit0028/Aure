import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { cleanDetails, missingDetails, missingForInvoice, missingForDispatch, draftNumber, DETAIL_KEYS, TRANSPORT_KEYS } from '../../src/services/shipmentInvoice.js';
import { renderTaxInvoice, dispatchRows, DEFAULT_COPIES } from '../../src/services/pdf/taxInvoicePdf.js';

/*
 * Round 107: Dispatch posts the plan; the sales invoice is generated with it; Sales enters the
 * dispatch details and posts it; the tax invoice prints in three copies with every dispatch detail.
 */

mongoose.set('bufferCommands', false); // no database here: the logo lookup fails at once instead of waiting

test('Sales\' dispatch details are cleaned: vehicle, e-way bill, transporter ID, dates', () => {
  const d = cleanDetails({ vehicleNumber: ' hr 26-ax 0001 ', ewayBillNumber: '1234 5678 9012', transporterGstin: '06aaacb1234c1z5', driverPhone: '98100 00001', mode: 'NONSENSE', freightCost: '4500', freightTerms: 'TO_PAY', unknown: 'x' });
  assert.equal(d.vehicleNumber, 'HR26AX0001');
  assert.equal(d.ewayBillNumber, '123456789012');
  assert.equal(d.transporterGstin, '06AAACB1234C1Z5');
  assert.equal(d.mode, 'TRANSPORTER', 'an unknown mode falls back to transporter');
  assert.equal(d.freightCost, 4500);
  assert.equal(d.freightTerms, 'TO_PAY');
  assert.ok(!('unknown' in d), 'only the known fields are kept');
  assert.throws(() => cleanDetails({ ewayBillNumber: '12345' }), /12 digits/);
  assert.throws(() => cleanDetails({ transporterGstin: 'ABC' }), /15 letters and digits/);
  assert.throws(() => cleanDetails({ lrDate: new Date(Date.now() + 86400000).toISOString() }), /future/);
  assert.throws(() => cleanDetails({ freightCost: -1 }), /zero or more/);
  assert.throws(() => cleanDetails({ placeOfSupplyCode: '99' }), /not a GST state code/);
  assert.deepEqual(cleanDetails({ transporter: '' }, { transporter: 'Old' }).transporter, null, 'a cleared field is cleared');
  assert.ok(DETAIL_KEYS.includes('ewayBillDate') && DETAIL_KEYS.includes('customerPoNumber'));
});

test('Accounts posts with the PO and place of supply; vehicle and LR come before clearance, the e-way bill at the gate', () => {
  const base = { customerPoNumber: 'PO-1', customerPoDate: new Date(), placeOfSupplyCode: '06' };
  assert.deepEqual(missingForInvoice({ ...base, mode: 'TRANSPORTER' }), [], 'no transport needed to post the invoice');
  assert.ok(missingForInvoice({}).includes("Customer's PO number") && missingForInvoice({}).includes('Place of supply'));
  const t = missingForDispatch({ mode: 'TRANSPORTER' }, { value: 424800 });
  assert.ok(t.includes('Vehicle number') && t.includes('Transporter') && t.includes('LR number and LR date'));
  assert.ok(!t.some((m) => /E-way/.test(m)), 'where the dispatch controls apply the e-way bill is checked at the gate');
  assert.ok(missingForDispatch({ mode: 'OWN_VEHICLE', vehicleNumber: 'X' }, { value: 424800, ewayAtGate: false }).some((m) => /E-way/.test(m)), 'without them, at the challan');
  assert.deepEqual(TRANSPORT_KEYS.filter((k) => ['customerPoNumber', 'customerPoDate', 'placeOfSupplyCode', 'remarks'].includes(k)), [], 'after posting only the transport can change');
});

test('what a complete invoice carries', () => {
  const base = { customerPoNumber: 'PO-1', customerPoDate: new Date(), placeOfSupplyCode: '06' };
  const t = missingDetails({ ...base, mode: 'TRANSPORTER' }, { value: 10000 });
  assert.ok(t.includes('Vehicle number') && t.includes('Transporter') && t.includes('LR number and LR date'));
  const own = missingDetails({ ...base, mode: 'OWN_VEHICLE', vehicleNumber: 'HR26AX0001' }, { value: 10000 });
  assert.deepEqual(own, [], 'own vehicle: no transporter or LR needed');
  const big = missingDetails({ ...base, mode: 'OWN_VEHICLE', vehicleNumber: 'HR26AX0001' }, { value: 424800 });
  assert.ok(big.some((m) => /E-way bill number/.test(m)), 'above ₹50,000 the e-way bill is needed');
  assert.deepEqual(missingDetails({ ...base, mode: 'OWN_VEHICLE', vehicleNumber: 'X', ewayExemptReason: 'Exempt goods under rule 138(14)' }, { value: 424800 }), [], 'or the reason none is');
  assert.ok(missingDetails({ ...base, mode: 'OWN_VEHICLE', vehicleNumber: 'X', ewayBillNumber: '123456789012' }, { value: 424800 }).includes('E-way bill date'));
  assert.ok(missingDetails({ mode: 'OWN_VEHICLE', vehicleNumber: 'X' }).includes("Customer's PO number"));
  assert.ok(missingDetails({ ...base, mode: 'OWN_VEHICLE', vehicleNumber: 'X' }, { gstinError: 'bad check digit' }).some((m) => /GSTIN/.test(m)));
  assert.equal(draftNumber('SHP/2026/00003-2'), 'DRAFT-SHP/2026/00003-2');
});

const view = {
  number: 'INV/2026/00009', date: new Date('2026-11-27T05:30:00Z'), status: 'POSTED',
  placeOfSupply: { code: '06', name: 'Haryana' }, supplyType: 'INTRA', reverseCharge: false,
  customerPoNumber: 'PO-1', customerPoDate: new Date('2026-11-10'), salesOrderNumber: 'SO/2026/00009',
  shipmentNumber: 'SHP/2026/00009', challanNumber: 'DC/2026/00009', gatePassNumber: 'GPO/2026/00009', dispatchedAt: new Date('2026-11-27T05:30:00Z'),
  transportMode: 'TRANSPORTER', transporter: 'Blue Dart Express', transporterGstin: '06AAACB1234C1Z5', vehicleNumber: 'HR26AX0001',
  driverName: 'Ramesh', driverPhone: '9810000001', lrNumber: 'LR-77', lrDate: new Date('2026-11-27T04:00:00Z'),
  ewayBillNumber: '123456789012', ewayBillDate: new Date('2026-11-27'), freightCost: 4500, freightTerms: 'PAID', destination: 'Site, Solan',
  packages: { count: 2, weightKg: 258, packingListNo: 'PKL/2026/00009' },
  billTo: { name: 'Buyer Ltd', addressLines: ['Plot 1'], gstin: '06AABCC1111E1ZL', stateCode: '06', stateName: 'Haryana' }, shipTo: null,
  lines: [{ sno: 1, description: 'Belt conveyor', sku: 'FG-1', hsn: '8428', qty: 2, uom: 'NOS', rate: 180000, discountPct: 0, taxable: 360000, taxRate: 18, total: 424800 }],
  totals: { taxable: 360000, cgst: 32400, sgst: 32400, igst: 0, taxTotal: 64800, roundOff: 0, grandTotal: 424800 },
  hsnSummary: [{ hsn: '8428', taxable: 360000, rate: 18, cgst: 32400, sgst: 32400, igst: 0, tax: 64800 }], terms: null, remarks: null, advances: [],
};
const lh = () => ({
  company: { legalName: 'Test Works Pvt Ltd', address: {}, gstin: '06AAACG1234A1ZI', bank: null, signatoryName: 'Plant Head' },
  settings: { accentColor: '#0E2557', titles: {}, showHsnSummary: true, showBankOnInvoice: false, showSignature: false },
  quotationContent: {}, logo: null, signature: null, stamp: null,
});
const pages = (buf) => (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;

test('the tax invoice prints the three Rule 48 copies unless fewer are asked for', async () => {
  assert.deepEqual(DEFAULT_COPIES, ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER']);
  assert.equal(pages(await renderTaxInvoice(lh(), view)), 3, 'by default: original, duplicate, triplicate');
  assert.equal(pages(await renderTaxInvoice(lh(), view, { copies: 1 })), 1, 'copies=1: the original only');
  const two = lh(); two.settings.invoiceCopies = ['ORIGINAL FOR RECIPIENT', 'TRIPLICATE FOR SUPPLIER'];
  assert.equal(pages(await renderTaxInvoice(two, view)), 2, 'a plant that prints two copies gets two');
});

test('every dispatch detail is on the invoice', () => {
  const rows = Object.fromEntries(dispatchRows(view));
  assert.equal(rows['Shipment no.'], 'SHP/2026/00009');
  assert.equal(rows['Delivery challan no.'], 'DC/2026/00009');
  assert.equal(rows['Mode of transport'], 'By road — transporter');
  assert.match(rows.Transporter, /Blue Dart Express · ID 06AAACB1234C1Z5/);
  assert.equal(rows['Vehicle no.'], 'HR26AX0001');
  assert.equal(rows['LR no.'], 'LR-77');
  assert.match(rows['E-way bill no. & date'], /^123456789012 · /);
  assert.match(rows.Driver, /Ramesh · 9810000001/);
  assert.match(rows.Packages, /^2 · 258 kg · packing list PKL\/2026\/00009$/);
  assert.match(rows.Freight, /4,500.*\(paid\)/);
  assert.equal(rows.Destination, 'Site, Solan');
  assert.equal(rows['Gate pass no.'], 'GPO/2026/00009');
  const exempt = Object.fromEntries(dispatchRows({ ...view, ewayBillNumber: null, ewayExemptReason: 'value below limit' }));
  assert.equal(exempt['E-way bill no. & date'], 'Not required — value below limit');
});

test('invoice-specific site is validated and cannot become a post-approval transport field', () => {
  const site = { shipToAddress: 'Project A\r\nPlot 20, Solan', shipToStateCode: '02', shipToPincode: '173212' };
  const d = cleanDetails(site, { placeOfSupplyCode: '06', destination: 'Original' });
  assert.equal(d.shipToAddress, 'Project A\nPlot 20, Solan');
  assert.equal(d.placeOfSupplyCode, '06');
  assert.equal(d.destination, 'Original');
  for (const key of Object.keys(site)) {
    assert.ok(DETAIL_KEYS.includes(key));
    assert.ok(!TRANSPORT_KEYS.includes(key));
  }
  assert.throws(() => cleanDetails({ ...site, shipToPincode: '123' }), /PIN code/);
  assert.throws(() => cleanDetails({ ...site, shipToStateCode: 'XX' }), /valid GST state/);
  assert.throws(() => cleanDetails({ ...site, shipToAddress: { line1: 'x' } }), /must be text/);
  assert.throws(() => cleanDetails({ shipToAddress: 'Partial site' }), /valid GST state/);
  assert.equal(cleanDetails({ shipToAddress: '', shipToStateCode: '', shipToPincode: '' }, d).shipToAddress, null);
});
