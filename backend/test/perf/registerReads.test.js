import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerRead } from '../../src/services/registerReads.js';
import { paginate } from '../../src/utils/http.js';

const refs = ['supplier', 'workOrder', 'salesOrder'].map(path => ({ path, select: 'number' }));

test('the compact profile must match the model and does not accept caller-defined fields', () => {
  for (const key of [undefined, 'boms', { lines: 1 }, ['purchaseOrders'], 'constructor', '__proto__']) {
    assert.deepEqual(registerRead('PurchaseOrder', key, refs), { populate: refs });
  }
  const po = registerRead('PurchaseOrder', 'purchaseOrders', refs);
  assert.deepEqual(po.populate, [refs[0]]);
  assert.equal(po.projection.grandTotal, 1);
  assert.equal(po.projection.materialRequests, 1);
  assert.equal(po.projection.lines, undefined);
  const service = registerRead('PurchaseOrder', 'servicePurchaseOrders', refs);
  assert.deepEqual(service.populate, refs);
  assert.equal(service.projection.workOrder, 1);
  assert.equal(service.projection.salesOrder, 1);
});

test('compact registers retain the same scoped filters, sort, page and counts', async () => {
  const query = { filter: { plant: 'test', status: 'APPROVED' }, sort: { createdAt: -1 }, skip: 25, limit: 25, page: 2 };
  for (const [model, name, expected] of [
    ['Grn', 'grns', 'warehouse'], ['VendorBill', 'vendorBills', 'match.status'],
    ['Shipment', 'shipments', 'vehicleNumber'], ['Bom', 'boms', 'componentCount'],
  ]) {
    let selected;
    const mock = {
      find(filter) { assert.equal(filter, query.filter); return this; },
      sort(value) { assert.equal(value, query.sort); return this; },
      skip(value) { assert.equal(value, query.skip); return this; },
      limit(value) { assert.equal(value, query.limit); return this; },
      select(fields) { selected = fields; return this; },
      lean() { return [{ number: 'ROW' }]; },
      countDocuments(filter) { assert.equal(filter, query.filter); return 62; },
    };
    const full = await paginate(mock, query);
    assert.equal(selected, undefined);
    const view = registerRead(model, name, []);
    const compact = await paginate(mock, query, view.populate, view.projection);
    assert.deepEqual(compact, full);
    assert.equal(compact.meta.pages, 3);
    assert.ok(selected[expected]);
    for (const field of ['lines','components','attachments']) assert.equal(selected[field], undefined);
  }
});
