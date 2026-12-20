import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/*
 * Handing out a shared sales-order number used to be "ask if it is free, then return it", which is
 * not atomic: two people creating a work order for the same order at the same moment — or one
 * person double-clicking — were both told the same number. The unique index still refused the
 * second insert, so nothing duplicate was ever stored, but the second caller got a duplicate-key
 * error instead of a number. The number is now claimed in its own uniquely-indexed collection, so
 * exactly one caller wins it and the rest move to the next suffix.
 *
 * This needs a real database to mean anything — a stubbed driver cannot race. It runs when one is
 * configured and skips otherwise, so it never fails a run that has no MongoDB.
 */
const URI = process.env.MONGO_URI || process.env.MONGODB_URI;

test('a shared sales-order number is never handed to two callers at once', async (t) => {
  if (!URI) return t.skip('no MONGO_URI — needs a real database to race against');
  try { await mongoose.connect(URI, { serverSelectionTimeoutMS: 4000 }); }
  catch { return t.skip('MongoDB not reachable'); }
  try {
    await import('../../src/models/index.js');
    const { numberFromSalesOrder } = await import('../../src/services/numberSeries.js');
    const order = `SO/2026/T${Date.now() % 100000}`;
    const N = 40;
    const out = await Promise.all(Array.from({ length: N }, () => numberFromSalesOrder('WorkOrder', order)));
    assert.equal(new Set(out).size, N, `${N} parallel callers must get ${N} distinct numbers`);
    assert.ok(out.some((v) => !v.includes('-')), 'exactly the first caller gets the unsuffixed number');
    assert.equal(out.filter((v) => !v.includes('-')).length, 1, 'and only one of them');
  } finally { await mongoose.disconnect().catch(() => {}); }
});

test('plant counters survive parallel allocations, period changes and split dispatch', async t => {
  if (!URI) return t.skip('needs real MongoDB');
  await mongoose.connect(URI,{serverSelectionTimeoutMS:4000});
  const counters=mongoose.connection.db.collection('test_sequences_'+new mongoose.Types.ObjectId());
  try {
    const {reserveOperationalNumber,numberFromSalesOrder}=await import('../../src/services/numberSeries.js');
    const series={prefix:'SO',nextNumber:31,lastResetKey:'2026',padding:5};
    const code='TEST'+String(new mongoose.Types.ObjectId()).toUpperCase();
    const allocate=(plant,period='2026')=>reserveOperationalNumber(series,plant,period,counters);
    for (const [original, renamed] of [['NEMR001','NEMR'], ['NILS002','NILS']]) {
      assert.equal(await allocate(original), 'SO/'+original+'/2026/00031');
      assert.equal(await allocate(original), 'SO/'+original+'/2026/00032');
      const after = await Promise.all(Array.from({length:8}, () => allocate(renamed)));
      assert.deepEqual(after.sort(), Array.from({length:8}, (_, i) => 'SO/'+renamed+'/2026/000'+(33+i)));
      assert.equal(await allocate(renamed), 'SO/'+renamed+'/2026/00041');
      assert.equal(await allocate(renamed, '2027'), 'SO/'+renamed+'/2027/00001');
      await allocate(original+'/DIRECT');
      assert.equal(await allocate(renamed+'/DIRECT'), 'SO/'+renamed+'/DIRECT/2026/00032');
    }
    const batch=await Promise.all(Array.from({length:80},(_,i)=>allocate(code+i%2)));
    assert.equal(new Set(batch).size,80);
    for(const plant of [code+'0',code+'1']){
      const so='SO/'+plant+'/2026/00031';
      assert.ok(batch.includes(so));
      assert.equal(await allocate(plant,'2027'),'SO/'+plant+'/2027/00001');
      assert.equal(await allocate(plant),'SO/'+plant+'/2026/00071');
      assert.equal(await numberFromSalesOrder('WorkOrder',so),'WO/'+plant+'/2026/00031');
      const shipments=await Promise.all([1,2].map(()=>numberFromSalesOrder('Shipment',so)));
      assert.deepEqual(shipments.sort(),['SHP/'+plant+'/2026/00031','SHP/'+plant+'/2026/00031-2']);
      const R=mongoose.model("NumberReservation");
      await R.insertMany(Array.from({length:498},(_,i)=>({documentType:"Shipment",number:shipments[0]+"-"+(i+3)})));
      assert.equal(await numberFromSalesOrder("Shipment",so),shipments[0]+"-501");
    }
  } finally {
    await counters.drop().catch(()=>{});
    await mongoose.disconnect();
  }
});
