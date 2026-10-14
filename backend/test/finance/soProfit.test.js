import test from 'node:test';
import assert from 'node:assert/strict';
import { soFigures, taxableOf, orderValueOf } from '../../src/services/soProfit.js';
import { woInvoiceShare } from '../../src/services/bomEngineering.js';

const id = (n) => `6a${String(n).padStart(22, '0')}`;
const WO_A = id(1); const WO_B = id(2); const LINE = id(10); const OTHER_LINE = id(11); const SHIP = id(20); const ITEM = id(30);

test('an invoice is revenue only of its own order line and work order', () => {
  const invoices = [
    { number: 'INV-1', lines: [{ item: ITEM, quantity: 2, rate: 60000 }], soBilling: { lines: [{ soLine: LINE, quantity: 2 }], shipment: SHIP } },
    { number: 'INV-2', lines: [{ item: id(31), quantity: 1, rate: 120000 }], soBilling: { lines: [{ soLine: OTHER_LINE, quantity: 1 }] } },
  ];
  const shipments = new Map([[SHIP, { lines: [{ salesOrderLine: LINE, allocations: [{ workOrder: WO_A, quantity: 2 }] }] }]]);
  const a = woInvoiceShare({ woId: WO_A, soLineId: LINE, soLines: [{ _id: LINE, item: ITEM, rate: 60000 }], invoices, shipments });
  assert.equal(a.amount, 120000);
  assert.deepEqual(a.invoices, ['INV-1']);
  /* Another work order on the same line got none of that shipment. */
  const b = woInvoiceShare({ woId: WO_B, soLineId: LINE, soLines: [{ _id: LINE, item: ITEM, rate: 60000 }], invoices, shipments });
  assert.equal(b.amount, 0);
  /* A work order with no sales-order line gets nothing from order invoices. */
  assert.equal(woInvoiceShare({ woId: id(3), soLineId: null, invoices, shipments }).amount, 0);
});

test('a shipment line without allocations is not guessed when two work orders share the line', () => {
  const invoices = [{ number: 'INV-3', lines: [{ item: ITEM, quantity: 3, rate: 1000 }], soBilling: { lines: [{ soLine: LINE, quantity: 3 }] } }];
  const shared = woInvoiceShare({ woId: WO_A, soLineId: LINE, invoices, soleWoOnLine: false });
  assert.equal(shared.amount, 0);
  assert.equal(shared.unattributed, 3000);
  assert.equal(woInvoiceShare({ woId: WO_A, soLineId: LINE, invoices, soleWoOnLine: true }).amount, 3000);
});

test('a work-order invoice counts for that work order only', () => {
  const invoices = [{ number: 'INV-W', taxableValue: 5000, lines: [{ item: ITEM, quantity: 5 }], woBilling: { workOrder: WO_A } }];
  assert.equal(woInvoiceShare({ woId: WO_A, itemId: ITEM, invoices }).amount, 5000);
  assert.equal(woInvoiceShare({ woId: WO_B, itemId: ITEM, invoices }).amount, 0);
});

test('sales order: invoices are revenue once fully invoiced; costs of all its work orders add up', () => {
  const f = soFigures({ orderValue: 240000, invoiced: 240000, fullyInvoiced: true, workOrders: [{ plannedCost: 73426.46, actualCost: 70000 }, { plannedCost: 73603.54, actualCost: 0 }] });
  assert.equal(f.revenue, 240000);
  assert.equal(f.revenueBasis, 'INVOICED');
  assert.equal(f.plannedCost, 147030);
  assert.equal(f.plannedProfit, 92970);
  assert.equal(f.actualCost, 70000);
  assert.equal(f.profit, 170000);
  assert.equal(f.costedWorkOrders, 1);
});

test('sales order partly invoiced: revenue stays the order value', () => {
  const f = soFigures({ orderValue: 240000, invoiced: 120000, fullyInvoiced: false, workOrders: [{ plannedCost: 100000, actualCost: 0 }] });
  assert.equal(f.revenue, 240000);
  assert.equal(f.revenueBasis, 'ORDER');
  assert.equal(f.invoiced, 120000);
  assert.equal(f.profit, null);
  assert.equal(f.plannedProfit, 140000);
});

test('before-GST values', () => {
  assert.equal(taxableOf({ taxableValue: 1000, grandTotal: 1180 }), 1000);
  assert.equal(taxableOf({ soBilling: { taxableValue: 900 }, grandTotal: 1062 }), 900);
  assert.equal(taxableOf({ lines: [{ quantity: 2, rate: 100, discountPct: 10 }] }), 180);
  assert.equal(taxableOf({ grandTotal: 1180, taxTotal: 180 }), 1000);
  assert.equal(orderValueOf({ lines: [{ quantity: 10, rate: 650 }, { quantity: 1, rate: 1000, discountPct: 5 }] }), 7450);
});
