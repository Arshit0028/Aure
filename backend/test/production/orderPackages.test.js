import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packageRef, designCodeFor, inferLine, bomProblem, designProblem, foreignOrder, packageChecks,
} from '../../src/services/orderPackages.js';
import { compareToStandard } from '../../src/services/bomEngineering.js';

const id = (n) => `6a00000000000000000000${String(n).padStart(2, '0')}`;

test('package reference follows the sales order and line, like the work orders do', () => {
  assert.equal(packageRef('SO/2026/00031', 1), 'PKG/2026/00031-1');
  assert.equal(packageRef('SO/2026/00031', 3), 'PKG/2026/00031-3');
  assert.equal(packageRef('SO/NEMR001/2026/0007', 2), 'PKG/NEMR001/2026/0007-2');
  assert.equal(packageRef('SO-77', 1), 'PKG/SO-77-1');
  assert.equal(packageRef('', 0), 'PKG/ORDER-1');
});

test("the order's drawing carries the same reference", () => {
  assert.equal(designCodeFor('PKG/2026/00031-1'), 'DSG/2026/00031-1');
});

test('a work order with no line goes to the only line of its product, never a guess', () => {
  const lines = [{ _id: id(1), item: id(10) }, { _id: id(2), item: id(11) }, { _id: id(3), item: id(11) }];
  assert.equal(inferLine(lines, id(10)), id(1));
  assert.equal(inferLine(lines, id(11)), null, 'two lines of the same product cannot be told apart');
  assert.equal(inferLine(lines, id(12)), null);
  assert.equal(inferLine([], id(10)), null);
});

test('a BOM can serve only its own product, approved, with components', () => {
  const ok = { item: id(10), status: 'APPROVED', components: [{}], code: 'B', version: 1 };
  assert.equal(bomProblem(ok, id(10)), null);
  assert.match(bomProblem({ ...ok, item: id(11) }, id(10)), /different product/);
  assert.match(bomProblem({ ...ok, status: 'PENDING_APPROVAL' }, id(10)), /pending approval/);
  assert.match(bomProblem({ ...ok, status: 'OBSOLETE' }, id(10)), /obsolete/);
  assert.match(bomProblem({ ...ok, components: [] }, id(10)), /no components/);
  assert.match(bomProblem(null, id(10)), /does not exist/);
});

test('a drawing can serve only its own product, or the one work order it is pinned to', () => {
  assert.equal(designProblem({ item: id(10), status: 'APPROVED' }, { itemId: id(10) }), null);
  assert.match(designProblem({ item: id(11), code: 'D', status: 'APPROVED' }, { itemId: id(10) }), /different product/);
  assert.equal(designProblem({ workOrder: id(5), status: 'DRAFT' }, { itemId: id(10), workOrderId: id(5) }), null);
  assert.match(designProblem({ workOrder: id(5), code: 'D' }, { itemId: id(10), workOrderId: id(6) }), /another work order/);
  assert.match(designProblem({ item: id(10), code: 'D', status: 'SUPERSEDED' }, { itemId: id(10) }), /superseded/);
  assert.equal(designProblem({ status: 'APPROVED' }, { itemId: id(10) }), null, 'free-standing: adopting it ties it to the product');
});

test("another customer's order BOM or drawing is that customer's", () => {
  const mine = { orderPackage: id(1), customer: id(20), packageRef: 'PKG/2026/00001-1' };
  assert.equal(foreignOrder({ customer: id(20) }, { customerId: id(21) }), null, 'library documents are open to everyone');
  assert.equal(foreignOrder(mine, { customerId: id(20), packageId: id(9) }), null, "the same customer's earlier order");
  assert.equal(foreignOrder(mine, { customerId: id(21), packageId: id(1) }), null, 'its own package, whatever the customer field says');
  assert.match(foreignOrder(mine, { customerId: id(21), packageId: id(9) }), /another customer's order \(PKG\/2026\/00001-1\)/);
  assert.match(bomProblem({ item: id(10), status: 'APPROVED', components: [{}], ...mine }, id(10), { customerId: id(21) }), /another customer/);
  assert.match(designProblem({ item: id(10), status: 'APPROVED', ...mine }, { itemId: id(10), customerId: id(21) }), /another customer/);
});

test('package checks name the work order and the document, and stay quiet when all agree', () => {
  assert.deepEqual(packageChecks({ boms: [], designs: [{}], workOrders: [] }), []);
  const out = packageChecks({
    boms: [
      { label: 'BOM/1 v1', role: 'PRIMARY', superseded: true, usedBy: ['WO/1'], waiting: [], status: 'OBSOLETE' },
      { label: 'BOM/1 v2', role: 'ALTERNATE', superseded: false, usedBy: [], waiting: ['WO/2'], status: 'REJECTED' },
    ],
    designs: [],
    workOrders: [
      { number: 'WO/1', status: 'APPROVED', productionStage: 'IN_PRODUCTION', bom: { _id: id(1) }, design: { _id: id(3) } },
      { number: 'WO/2', status: 'DRAFT', productionStage: 'ENGINEERING', bom: null, pendingBom: { _id: id(2) }, design: { _id: id(4) }, designUpdateAvailable: 'R03' },
      { number: 'WO/3', status: 'DRAFT', productionStage: 'ORDER_RECEIVED', bom: null },
    ],
  });
  const codes = out.map((c) => c.code);
  assert.ok(codes.includes('NO_BOM') && out.find((c) => c.code === 'NO_BOM').text.includes('WO/3'));
  assert.ok(!out.some((c) => c.code === 'NO_BOM' && c.text.includes('WO/2')), 'a BOM waiting for approval is not "no BOM"');
  assert.ok(codes.includes('DESIGN_UPDATE') && codes.includes('BOM_SUPERSEDED') && codes.includes('BOM_REJECTED') && codes.includes('DESIGNS_DIFFER') && codes.includes('NO_DESIGN'));
});

test('the BOM comparison uses the exact planned figure when it has one', () => {
  const standard = { quantity: 1, components: [{ item: id(1), quantity: 0.333, scrapPct: 0 }] };
  const woComponents = [{ item: id(1), requiredQty: 1 }];
  const naive = compareToStandard({ woComponents, standard, woQty: 3 });
  assert.equal(naive[0].change, 'CHANGED', '0.333 × 3 = 0.999, but the engine rounded it up to the unit');
  const exact = compareToStandard({ woComponents, standard, woQty: 3, planned: new Map([[id(1), 1]]) });
  assert.equal(exact[0].change, 'SAME');
});
