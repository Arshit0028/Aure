import test from 'node:test';
import assert from 'node:assert/strict';
import { engineeringFindings } from '../../src/seed/lib/integrity.js';

const id = (n) => `6a00000000000000000000${String(n).padStart(2, '0')}`;
const P1 = id(1); const P2 = id(2); const C1 = id(3); const C2 = id(4);
const codes = (f) => f.map((x) => x.code).sort();

const clean = () => ({
  orders: [{ _id: id(10), number: 'SO/1', lines: [{ _id: id(11), item: P1, quantity: 2 }] }],
  boms: [{ _id: id(20), number: 'BOM/1', version: 1, item: P1, status: 'APPROVED', isDefault: true }],
  designs: [{ _id: id(30), number: 'DES/1', item: P1, customer: C1, orderPackage: id(40), currentRevision: id(31) }],
  revisions: [{ _id: id(31), package: id(30), revisionNo: 'R1', sequence: 1, status: 'APPROVED' }],
  packages: [{ _id: id(40), ref: 'PKG/1-1', salesOrder: id(10), salesOrderLine: id(11), item: P1, boms: [{ bom: id(20), role: 'PRIMARY' }], designs: [{ package: id(30) }], workOrders: [id(50)] }],
  wos: [{ _id: id(50), number: 'WO/1', item: P1, customer: C1, status: 'APPROVED', productionStage: 'IN_PRODUCTION', quantity: 2, bom: id(20), bomVersion: 1, designPackage: id(30), designRevision: id(31), salesOrder: id(10), salesOrderLine: id(11), orderPackage: id(40), packageRef: 'PKG/1-1' }],
});

test('a consistent order raises nothing', () => {
  assert.deepEqual(engineeringFindings(clean()), []);
});

test('wrong references from a work order are each named', () => {
  const d = clean();
  d.boms.push({ _id: id(21), number: 'BOM/2', version: 1, item: P2, status: 'APPROVED' });
  d.wos[0].bom = id(21);
  d.designs.push({ _id: id(32), number: 'DES/2', item: P2 });
  d.wos[0].designPackage = id(32);
  d.wos[0].packageRef = 'PKG/9-9';
  const f = engineeringFindings(d);
  assert.ok(codes(f).includes('WO_BOM_OTHER_PRODUCT'));
  assert.ok(codes(f).includes('WO_DESIGN_OTHER_PRODUCT'));
  assert.ok(codes(f).includes('WO_REVISION_NOT_IN_DESIGN'), 'its revision belongs to DES/1, not DES/2');
  assert.ok(codes(f).includes('WO_PACKAGE_REF'));
  assert.ok(f.find((x) => x.code === 'WO_BOM_OTHER_PRODUCT').text.includes('WO/1'));
});

test('a work order on the floor with an unapproved drawing is an error', () => {
  const d = clean();
  d.revisions[0].status = 'PENDING_APPROVAL';
  assert.ok(codes(engineeringFindings(d)).includes('WO_ON_UNAPPROVED_DRAWING'));
  d.wos[0].productionStage = 'ENGINEERING';
  assert.ok(!codes(engineeringFindings(d)).includes('WO_ON_UNAPPROVED_DRAWING'), 'still in engineering: allowed');
});

test('order lines: missing, other product, over-planned', () => {
  const d = clean();
  d.wos.push({ ...d.wos[0], _id: id(51), number: 'WO/1-2', quantity: 1, orderPackage: id(40) });
  d.packages[0].workOrders.push(id(51));
  assert.ok(codes(engineeringFindings(d)).includes('LINE_OVERPLANNED'), '2 + 1 on a line of 2');
  d.wos[1].salesOrderLine = id(99);
  assert.ok(codes(engineeringFindings(d)).includes('WO_LINE_MISSING'));
});

test('another customer on an order-specific drawing is flagged; a shared library drawing is noted', () => {
  const d = clean();
  d.wos.push({ ...d.wos[0], _id: id(52), number: 'WO/2', customer: C2, orderPackage: id(41), packageRef: 'PKG/2-1', salesOrder: null });
  d.packages.push({ _id: id(41), ref: 'PKG/2-1', salesOrder: id(12), salesOrderLine: id(13), item: P1, boms: [], designs: [], workOrders: [] });
  const f = engineeringFindings(d);
  assert.ok(codes(f).includes('WO_ON_OTHER_CUSTOMERS_DESIGN'));
  assert.ok(codes(f).includes('DESIGN_SHARED_BY_CUSTOMERS'));
});

test('packages: duplicate line or reference, foreign BOM, work order that does not point back', () => {
  const d = clean();
  d.packages.push({ ...d.packages[0], _id: id(42), workOrders: [id(50)] });
  d.boms.push({ _id: id(22), number: 'BOM/3', version: 1, item: P2, status: 'APPROVED' });
  d.packages[1].boms = [{ bom: id(22), role: 'PRIMARY' }, { bom: id(20), role: 'PRIMARY' }];
  const c = codes(engineeringFindings(d));
  for (const k of ['PKG_DUPLICATE_LINE', 'PKG_DUPLICATE_REF', 'PKG_BOM_OTHER_PRODUCT', 'PKG_WO_NOT_BACK', 'PKG_MANY_PRIMARY']) assert.ok(c.includes(k), k);
});

test('revision control: two defaults, a broken chain, a current revision of another design', () => {
  const d = clean();
  d.boms.push({ _id: id(23), number: 'BOM/1', version: 2, item: P1, status: 'APPROVED', isDefault: true, supersedes: id(99) });
  d.boms[0].supersededBy = id(23);
  d.designs.push({ _id: id(33), number: 'DES/3', item: P1, currentRevision: id(31) });
  d.revisions.push({ _id: id(34), package: id(30), revisionNo: 'R1b', sequence: 1, status: 'DRAFT' });
  const c = codes(engineeringFindings(d));
  for (const k of ['BOM_MANY_DEFAULT', 'BOM_CHAIN_BROKEN', 'DESIGN_CURRENT_FOREIGN', 'REVISION_DUPLICATE']) assert.ok(c.includes(k), k);
});

test('a work order on an order without a package is a to-do, not an error', () => {
  const d = clean();
  delete d.wos[0].orderPackage; delete d.wos[0].packageRef;
  d.packages[0].workOrders = [];
  const f = engineeringFindings(d);
  assert.deepEqual(f.map((x) => [x.level, x.code]), [['info', 'WO_NO_PACKAGE']]);
});
