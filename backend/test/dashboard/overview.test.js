import test from 'node:test';
import assert from 'node:assert/strict';
import { orderBucket, committedDate, deliveryState, topCategories, categorySorter } from '../../src/services/dashboardOverview.js';

test('order bucket: dispatched first, else the least advanced work order decides', () => {
  assert.equal(orderBucket({ dispatchStatus: 'DISPATCHED' }, [{ productionStage: 'IN_PRODUCTION' }]), 'DISPATCHED');
  assert.equal(orderBucket({ deliveryStatus: 'DELIVERED' }, []), 'DISPATCHED');
  assert.equal(orderBucket({}, []), 'ENGINEERING');
  assert.equal(orderBucket({}, [{ productionStage: 'QC_PASSED' }, { productionStage: 'MATERIAL_SHORTAGE' }]), 'MATERIAL');
  assert.equal(orderBucket({}, [{ productionStage: 'IN_PRODUCTION' }, { productionStage: 'INSPECTION' }]), 'PRODUCTION');
  assert.equal(orderBucket({}, [{ productionStage: 'INSPECTION' }]), 'QC');
  assert.equal(orderBucket({}, [{ productionStage: 'QC_PASSED' }, { productionStage: 'CLOSED' }]), 'READY');
  assert.equal(orderBucket({}, [{ productionStage: 'CANCELLED' }]), 'ENGINEERING');
});

test('committed date: order date first, else the earliest line date, else none', () => {
  assert.equal(committedDate({ deliveryDate: '2026-11-01' }).toISOString().slice(0, 10), '2026-11-01');
  assert.equal(committedDate({ promisedDate: '2026-11-05', lines: [{ deliveryDate: '2026-10-30' }] }).toISOString().slice(0, 10), '2026-11-05');
  assert.equal(committedDate({ lines: [{ deliveryDate: '2026-12-01' }, { deliveryDate: '2026-11-20' }] }).toISOString().slice(0, 10), '2026-11-20');
  assert.equal(committedDate({ lines: [{}] }), null);
});

test('delivery state: delayed past the date, at risk within a week, ready when QC has passed', () => {
  const today = new Date('2026-10-22T06:00:00Z');
  assert.equal(deliveryState({ due: new Date('2026-10-20'), today, bucket: 'PRODUCTION' }), 'DELAYED');
  assert.equal(deliveryState({ due: new Date('2026-10-20'), today, bucket: 'READY' }), 'DELAYED');
  assert.equal(deliveryState({ due: new Date('2026-10-25'), today, bucket: 'PRODUCTION' }), 'AT_RISK');
  assert.equal(deliveryState({ due: new Date('2026-10-25'), today, bucket: 'READY' }), 'READY');
  assert.equal(deliveryState({ due: new Date('2026-11-25'), today, bucket: 'MATERIAL' }), 'ON_TRACK');
  assert.equal(deliveryState({ due: null, today, bucket: 'MATERIAL' }), 'NO_DATE');
  assert.equal(deliveryState({ due: new Date('2026-10-01'), today, bucket: 'DISPATCHED' }), 'DISPATCHED');
});

test('top categories: the largest named ones, the rest and "Others" summed last', () => {
  const rows = ['A', 'B', 'C', 'D'].map((k, i) => ({ key: k, label: k, value: 10 * (i + 1) })).concat({ key: 'Z', label: 'Others', value: 5 });
  const out = topCategories(rows, 3, ['value']);
  assert.deepEqual(out.map((r) => r.key), ['D', 'C', 'Z']);
  assert.equal(out[2].value, 35); // B 20 + A 10 + Others 5
  assert.deepEqual(topCategories(rows.slice(0, 2), 3, ['value']).map((r) => r.key), ['B', 'A']);
});

test('category: Product Master group, else division pattern, else the item category', () => {
  const cat = categorySorter([{ code: 'MED', name: 'Medical Equipment', categoryPattern: 'autoclave|steriliser' }]);
  assert.equal(cat({ category: 'Transformer', specSheet: [] }).label, 'Transformers');
  assert.equal(cat({ name: 'Group A item', specSheet: [{ label: 'Group', value: 'C – MV (HT) Panel' }] }).label, 'MV (HT) Panels');
  assert.equal(cat({ name: 'Horizontal autoclave 300 L', category: 'Equipment' }).label, 'Medical Equipment');
  assert.equal(cat({ name: 'SS table', category: 'SS Furniture' }).label, 'SS Furniture');
  assert.equal(cat(null).label, 'Not grouped');
});
