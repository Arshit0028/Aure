import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import sift from 'sift';
import { openSalesFilter, openWorkFilter, activeWorkFilter } from '../src/services/orderCounts.js';
import { buildContext, databaseOverview } from '../src/services/copilotTools.js';
import { checkPanelLines, assertPanelVoltage } from '../src/services/panelVoltage.js';

test('confirmation and outstanding obligations determine open sales, not approval alone', () => {
  const open = sift(openSalesFilter());
  const sale = { status: 'CONFIRMED', invoiceStatus: 'NOT_INVOICED' };
  for (const status of ['CONFIRMED', 'IN_PRODUCTION', 'READY', 'RELEASED']) assert.ok(open({ status }));
  assert.ok(open({ status: 'DRAFT', confirmedAt: new Date() }));
  assert.ok(open({ ...sale, invoiceStatus: 'INVOICED' }));
  assert.ok(open({ ...sale, dispatchStatus: 'DISPATCHED' }));
  for (const doc of [{ status: 'DRAFT' }, { status: 'APPROVED' }, { ...sale, deletedAt: new Date() },
    { status: 'CANCELLED', confirmedAt: new Date() }, { status: 'CLOSED', confirmedAt: new Date() },
    { status: 'READY', invoiceStatus: 'INVOICED', dispatchStatus: 'DISPATCHED' }]) assert.ok(!open(doc));
});

test('pending Design is open, not active, with counts independent of sample length and permission', async t => {
  const rows = Array.from({length: 127}, () => ({status:'DRAFT'}));
  rows.push({status:'RELEASED'}, {status:'COMPLETED'}, {status:'CANCELLED'}, {status:'CLOSED'});
  assert.equal(rows.filter(sift(openWorkFilter())).length, 128);
  assert.equal(rows.filter(sift(activeWorkFilter())).length, 1);
  const work = {
    countDocuments: async filter => rows.filter(sift(filter)).length,
    find: filter => ({
      populate() {return this;}, select() {return this;},
      limit(n) {return {lean: async () => rows.filter(sift(filter)).slice(0,n)};},
    }),
  };
  const original = mongoose.models.WorkOrder;
  mongoose.models.WorkOrder = work;
  t.after(() => { if (original) mongoose.models.WorkOrder = original; else delete mongoose.models.WorkOrder; });
  const user = {permissionSet: new Set(['production.read'])};
  const ctx = await buildContext(user, ['production']);
  assert.equal(ctx.workOrders.length, 100);
  assert.deepEqual(ctx.counts, {openWorkOrders:128,activeWorkOrders:1});
  assert.deepEqual((await databaseOverview({},user)).modules.production, ctx.counts);
  assert.deepEqual((await buildContext({permissionSet:new Set()}, ['production'])).counts,{});
});

test('mixed voltage BOQ rejects the wrong catalogue link, including when a snapshot appears correct', async () => {
  const products = [{_id: 'a', name: '33kV MV Panel'}, {_id: 'b', name: '11kV MV Panel'}];
  const Item = {find: () => ({select(){return this;}, session(){return this;}, lean: async()=>products})};
  const utility = {item:'a', productName:'11kV MV Panel', panel:{title:'11 kV VCB PANEL FOR UTILITY'}};
  const dg = {...utility, panel:{title:'11kV VCB PANEL FOR DG SYNCHRONISING'}};
  for (const line of [utility,dg]) await assert.rejects(checkPanelLines([line], Item), {code:'PANEL_VOLTAGE_MISMATCH'});
  await checkPanelLines([{item:'a', panel:{title:'33 kV VCB'}}, {...utility,item:'b'}, {...dg,item:'b'}], Item);
  assert.doesNotThrow(()=>assertPanelVoltage({description:'11 kV to 0.433 kV'}, {name:'33 kV transformer'}));
});
