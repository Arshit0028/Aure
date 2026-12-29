import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { awaitingHandover, queueFilters, queueOptions } from '../../src/services/o2c/productionAccess.js';
import { checkWrite } from '../../src/middleware/designHandover.js';

const customer = 'a'.repeat(24);
const product = 'b'.repeat(24);
const order = 'c'.repeat(24);
const pending = { enforced: true };
const wo = { salesOrder: order, status: 'DRAFT', productionStage: 'ORDER_RECEIVED' };

test('pending jobs lock and reopening engineering restores the lock', () => {
  assert.equal(awaitingHandover(wo, { salesOrder: order }), true);
  const lc = { ...pending, productionHandover: {} };
  assert.equal(awaitingHandover(wo, lc), true);
  lc.productionHandover.at = new Date();
  assert.equal(awaitingHandover(wo, lc), false);
  delete lc.productionHandover.at;
  assert.equal(awaitingHandover(wo, lc), true);
});

test('stock, historical and already running jobs keep existing controls', () => {
  assert.equal(awaitingHandover({}, pending), false);
  assert.equal(awaitingHandover(wo, { enforced: false }), false);
  assert.equal(awaitingHandover({ ...wo, status: 'RELEASED' }, pending), false);
  assert.equal(awaitingHandover({ ...wo, productionStage: 'IN_PRODUCTION' }, pending), false);
});

test('filters use independent exact IDs and reject malformed values', () => {
  assert.deepEqual(queueFilters({ customer, product }), { customer, item: product });
  assert.deepEqual(queueFilters({ product }), { item: product });
  assert.deepEqual(queueFilters({}), {});
  for (const value of ['invalid', [customer], { $ne: null }]) {
    assert.throws(() => queueFilters({ customer: value }), { status: 400 });
  }
});

test('options use the full visible scope and restrict only products by selected customer', async () => {
  const scope = { status: 'DRAFT', item: { $in: [product] } };
  const jobs = { async distinct(field, filter) {
    assert.deepEqual(filter, field === 'customer' ? scope : { $and: [scope, { customer }] });
    return [null, field === 'customer' ? customer : product];
  } };
  const master = { find(query) {
    return { select() { return this; }, sort() { return this; }, lean() { return query._id.$in; } };
  } };
  assert.deepEqual(await queueOptions(jobs, master, master, scope, customer), { customers: [customer], products: [product] });
});

test('server checks current handover on URL and body writes, even for stale clients', async t => {
  const lifecycle = { enforced: true };
  t.mock.method(mongoose, 'model', name => ({
    findById: id => { assert.equal(id, product); return chain(wo); },
    findOne: query => {
      assert.equal(name, 'OrderLifecycle');
      assert.equal(query.salesOrder, order);
      return chain(lifecycle);
    },
  }));
  function chain(value) { return { select() { return this; }, lean: async () => value }; }
  const req = { baseUrl: '/api/production/work-orders/' + product, params: { woId: product },
    user: { permissionSet: new Set(['production.create']) } };
  await assert.rejects(checkWrite(req), /view-only/);
  await assert.rejects(checkWrite({ ...req, params: {}, body: { workOrder: product } }), /view-only/);
  await assert.rejects(checkWrite({ ...req, params: { soId: order } }), /view-only/);
  await checkWrite({ ...req, baseUrl: '/api/workflow/work-orders/' + product, path: '/engineering',
    user: { permissionSet: new Set(['design.update']) } });
  lifecycle.productionHandover = { at: new Date() };
  await checkWrite(req);
});

test('confirmation opens each remaining product line once, including repeated products', async () => {
  const { openConfirmedLines } = await import('../../src/services/o2c/lifecycle.js');
  const lines = [1, 2, 3].map(_id => ({ _id, item: product, quantity: 3 }));
  const so = { _id: order, lines, status: 'DRAFT' };
  const remaining = new Map([[1, 3], [2, 1], [3, 0]]);
  const calls = [];
  const services = {
    linePlan: async (_, line) => ({ remaining: remaining.get(line._id) }),
    openWorkOrder: async args => {
      assert.equal(args.orderId, order);
      assert.equal(args.payload, undefined);
      calls.push(args.lineId);
      remaining.set(args.lineId, 0);
    },
  };
  await openConfirmedLines(so, {}, services);
  assert.deepEqual(calls, []);
  so.confirmedAt = new Date();
  await openConfirmedLines(so, {}, services);
  await openConfirmedLines(so, {}, services);
  assert.deepEqual(calls, [1, 2]);
});
