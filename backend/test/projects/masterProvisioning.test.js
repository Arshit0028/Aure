import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { reviewMasters, ensureMasters } from '../../src/modules/projects/import.js';
import { masterSku, normalizeRows } from '../../src/modules/projects/policy.js';
import { prepareTender } from '../../src/modules/projects/tenderTables.js';
import { combineTender } from '../../src/modules/projects/tenderPackage.js';

const HASH = 'a'.repeat(64);
const PLANT = new mongoose.Types.ObjectId();
const ACTOR = { _id: new mongoose.Types.ObjectId() };

function fakeChain(result) {
  const chain = {
    select() { return chain; },
    populate() { return chain; },
    sort() { return chain; },
    session() { return chain; },
    lean() { return Promise.resolve(result); },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return chain;
}

function withMockedModels({ items = [], uoms = [], taxes = [] }, fn) {
  const store = {
    items: items.map(x => ({ ...x })),
    uoms: uoms.map(x => ({ ...x })),
    taxes: taxes.map(x => ({ ...x })),
    createdItems: [],
    createdUoms: [],
    createdTaxes: [],
    reactivatedUoms: [],
  };

  const models = {
    Item: {
      find() {
        const list = store.items.map(it => ({
          ...it,
          uom: typeof it.uom === 'object' && it.uom?.code
            ? it.uom
            : store.uoms.find(u => String(u._id) === String(it.uom)) || null,
        }));
        return fakeChain(list);
      },
      collection: {
        find(query) {
          const skus = new Set(query?.sku?.$in || []);
          const hits = store.items.filter(i => skus.has(i.sku)).map(i => ({ sku: i.sku }));
          return { toArray: () => Promise.resolve(hits) };
        },
      },
      async create(docs) {
        const made = docs.map(d => {
          const doc = { _id: new mongoose.Types.ObjectId(), ...d };
          store.items.push(doc);
          store.createdItems.push(doc);
          return doc;
        });
        return made;
      },
    },
    Uom: {
      find(query) {
        const codes = new Set(query?.code?.$in || []);
        return fakeChain(store.uoms.filter(u => codes.has(u.code)));
      },
      findOne(query) {
        const hit = store.uoms.find(u => u.code === query.code) || null;
        if (!hit) return fakeChain(null);
        const doc = Object.assign(hit, {
          async save() {
            store.reactivatedUoms.push(doc.code);
            return doc;
          },
        });
        return fakeChain(doc);
      },
      async create(docs) {
        return docs.map(d => {
          const doc = { _id: new mongoose.Types.ObjectId(), ...d };
          store.uoms.push(doc);
          store.createdUoms.push(doc);
          return doc;
        });
      },
    },
    Tax: {
      find(query) {
        const rates = new Set(query?.rate?.$in || []);
        const types = query?.type?.$in ? new Set(query.type.$in) : query?.type ? new Set([query.type]) : null;
        return fakeChain(store.taxes.filter(t =>
          rates.has(Number(t.rate)) &&
          (!types || types.has(t.type)) &&
          (query.isActive === undefined || t.isActive === query.isActive)
        ));
      },
      findOne(query) {
        const hit = store.taxes.find(t => {
          if (query.code && t.code !== query.code) return false;
          if (query.rate !== undefined && Number(t.rate) !== Number(query.rate)) return false;
          if (query.isActive !== undefined && t.isActive !== query.isActive) return false;
          if (query.type) {
            if (query.type.$in && !query.type.$in.includes(t.type)) return false;
            if (typeof query.type === 'string' && t.type !== query.type) return false;
          }
          return true;
        }) || null;
        if (!hit) return fakeChain(null);
        const doc = Object.assign(hit, { async save() { return doc; } });
        return fakeChain(doc);
      },
      async create(docs) {
        return docs.map(d => {
          const doc = { _id: new mongoose.Types.ObjectId(), ...d };
          store.taxes.push(doc);
          store.createdTaxes.push(doc);
          return doc;
        });
      },
    },
  };

  const origModel = mongoose.model;
  mongoose.model = name => models[name] || origModel.call(mongoose, name);
  return Promise.resolve()
    .then(() => fn(store))
    .finally(() => { mongoose.model = origModel; });
}

test('auto-provisions missing/inactive UOMs, GST slabs, and multi-UOM duplicate BOQ lines seamlessly', async () => {
  const nosId = new mongoose.Types.ObjectId();
  const sqmId = new mongoose.Types.ObjectId();
  const gst18Id = new mongoose.Types.ObjectId();
  const gst18CustomId = new mongoose.Types.ObjectId();

  await withMockedModels({
    uoms: [
      { _id: nosId, code: 'NOS', name: 'Numbers', decimals: 0, isActive: true },
      { _id: sqmId, code: 'SQM', name: 'Square Metre', decimals: 3, isActive: false },
    ],
    taxes: [
      { _id: gst18CustomId, code: 'GST18_ALT', name: 'Alt GST 18%', rate: 18, type: 'GST', isActive: true },
      { _id: gst18Id, code: 'GST18', name: 'GST 18%', rate: 18, type: 'GST', isActive: true },
    ],
  }, async store => {
    const rows = [
      // Duplicate BOQ descriptions with different rates AND different UOMs (L vs NOS, like NPCL WOs)
      { point: 'S1-35', description: 'MCB/MCCB & Junction Box 100 Amp', kind: 'WORK', uom: 'L', hsnSac: '995461', quantity: '2', rate: '4500', amount: '9000.00', gst: '18', source: 'S1 / PDF page 4 / row 8' },
      { point: 'S2-36', description: 'MCB/MCCB & Junction Box 100 Amp', kind: 'WORK', uom: 'L', hsnSac: '995461', quantity: '3', rate: '5200', amount: '15600.00', gst: '18', source: 'S2 / PDF page 4 / row 9' },
      { point: 'S3-35', description: 'MCB/MCCB & Junction Box 100 Amp', kind: 'WORK', uom: 'NOS', hsnSac: '995461', quantity: '1', rate: '4800', amount: '4800.00', gst: '18', source: 'S3 / PDF page 4 / row 7' },
      // Missing LOT UOM + missing 12% GST slab
      { point: 'S3-90', description: 'Testing & Commissioning Package', kind: 'WORK', uom: 'LOT', quantity: '1', rate: '25000', amount: '25000.00', gst: '12', source: 'S3 / PDF page 8 / row 2' },
      // Inactive SQM UOM (must auto-reactivate) + 0% exempt GST
      { point: 'S3-91', description: 'Site Clearing & Levelling', kind: 'WORK', uom: 'SQM', quantity: '100', rate: '50', amount: '5000.00', gst: '0', source: 'S3 / PDF page 8 / row 3' },
    ];

    const review = await reviewMasters({ plant: PLANT, rows, sourceHash: HASH, taxMethod: 'LINE' });
    assert.equal(review.ready, true, JSON.stringify(review.rows.map(r => r.errors)));
    assert.equal(review.newCount, 4); // L + NOS (2 SKUs for MCB) + LOT + SQM
    assert.deepEqual(review.newUoms.map(u => [u.code, u.action]), [
      ['L', 'CREATE'],
      ['LOT', 'CREATE'],
      ['SQM', 'REACTIVATE'],
    ]);
    assert.deepEqual(review.newTaxes.map(t => [t.code, t.rate, t.type]), [
      ['GST12', 12, 'GST'],
      ['GST0', 0, 'NONE'],
    ]);
    // S1-35 and S2-36 share the same SKU, while S3-35 (NOS) gets a distinct SKU.
    assert.equal(review.rows[0].sku, review.rows[1].sku);
    assert.notEqual(review.rows[0].sku, review.rows[2].sku);
    // Canonical GST18 was preferred over GST18_ALT.
    assert.equal(review.rows[0].create.taxId, String(gst18Id));

    const fakeSession = { inTransaction: () => true };
    const created = await ensureMasters(review, PLANT, ACTOR, fakeSession);
    assert.equal(created.length, 5);
    assert.equal(created[0].id, created[1].id);
    assert.notEqual(created[0].id, created[2].id);
    assert.deepEqual(store.createdUoms.map(u => u.code), ['L', 'LOT']);
    assert.deepEqual(store.reactivatedUoms, ['SQM']);
    assert.deepEqual(store.createdTaxes.map(t => t.code), ['GST12', 'GST0']);
    assert.equal(store.createdItems.length, 4);
    assert.equal(store.createdItems[0].category, 'National project');
    assert.equal(store.createdItems[0].hsnSac, '995461');
    assert.equal(store.createdItems[0].sellingPrice, 4500);
    assert.ok(store.createdItems.every(i => Boolean(i.uom)));
  });
});

test('cross-kind duplicate descriptions stay guarded by default and succeed when allowDistinctKinds is enabled', async () => {
  const nosId = new mongoose.Types.ObjectId();
  await withMockedModels({
    uoms: [{ _id: nosId, code: 'NOS', name: 'Numbers', decimals: 0, isActive: true }],
    taxes: [{ _id: new mongoose.Types.ObjectId(), code: 'GST18', name: 'GST 18%', rate: 18, type: 'GST', isActive: true }],
  }, async store => {
    const rows = [
      { point: '1', description: 'GI Earthing Strip 50x6mm', kind: 'WORK', uom: 'NOS', quantity: '10', rate: '500', amount: '5000.00', gst: '18', source: 'Page 1 / row 1' },
      { point: '2', description: 'GI Earthing Strip 50x6mm', kind: 'MATERIAL', uom: 'NOS', quantity: '10', rate: '300', amount: '3000.00', gst: '18', source: 'Page 1 / row 2' },
    ];

    const strict = await reviewMasters({ plant: PLANT, rows, sourceHash: HASH });
    assert.equal(strict.ready, false);
    assert.ok(strict.rows.every(r => r.errors.some(e => /conflicting unit or classification/.test(e))));
    assert.ok(strict.rows.every(r => r.create === null));

    const allowed = await reviewMasters({ plant: PLANT, rows, sourceHash: HASH, allowDistinctKinds: true });
    assert.equal(allowed.ready, true, JSON.stringify(allowed.rows.map(r => r.errors)));
    assert.equal(allowed.newCount, 2);
    assert.notEqual(allowed.rows[0].sku, allowed.rows[1].sku);
    assert.equal(allowed.rows[0].sku, masterSku(allowed.rows[0], true));
    assert.equal(allowed.rows[1].sku, masterSku(allowed.rows[1], true));

    const fakeSession = { inTransaction: () => true };
    const created = await ensureMasters(allowed, PLANT, ACTOR, fakeSession);
    assert.equal(store.createdItems.length, 2);
    assert.equal(store.createdItems[0].type, 'SERVICE');
    assert.equal(store.createdItems[0].sellingPrice, 500);
    assert.equal(store.createdItems[1].type, 'RAW');
    assert.equal(store.createdItems[1].standardCost, 300);
    assert.notEqual(created[0].id, created[1].id);
  });
});

test('prepareTender captures optional HSN/SAC without disrupting table scoring and combineTender detects awardTaxBasis & boqGrandTotal', () => {
  const boq = prepareTender([{
    name: 'PDF page 1',
    page: 1,
    rows: [
      ['Sl.No.', 'Description', 'HSN/SAC', 'UOM', 'Qty', 'Rate', 'Amount'],
      ['1', 'Supply of 33kV Breaker', '853521', 'NOS', '2', '100000', '200000.00'],
      ['', 'Sub Total', '', '', '', '', '200000.00'],
      ['', 'GST @ 18%', '', '', '', '', '36000.00'],
    ],
  }]);
  assert.equal(boq.rows.length, 1);
  assert.equal(boq.rows[0].hsnSac, '853521');
  const [norm] = normalizeRows(boq.rows);
  assert.equal(norm.hsnSac, '853521');

  const supplyAward = {
    name: 'Award-Supply.pdf',
    role: 'AWARD',
    result: {
      rows: [], warnings: [], coverage: [], metadata: {},
      sheets: [{
        name: 'PDF page 1',
        rows: [],
        rawText: 'Total Supply Portion 19,62,92,626.06\nAll Taxes and Duties are included in the quoted prices for Supply Portion.',
      }],
    },
  };
  const erectionAward = {
    name: 'Award-Erection.pdf',
    role: 'AWARD',
    result: {
      rows: [], warnings: [], coverage: [], metadata: {},
      sheets: [{
        name: 'PDF page 2',
        rows: [],
        rawText: 'Total Erection Portion (1+2+3) 6,08,65,998.94',
      }],
    },
  };
  const combined = combineTender([
    supplyAward,
    erectionAward,
    { name: 'Annexure-IV.pdf', role: 'SCHEDULE', result: { ...boq, sheets: [{ name: 'PDF page 1', rows: [] }] } },
  ], HASH);
  assert.equal(combined.awardBreakdown.combined, '257158625.00');
  assert.equal(combined.awardTaxBasis, 'INCL_GST');
  assert.equal(combined.declaredTotal, '200000.00');
  assert.equal(combined.declaredTax, '36000.00');
  assert.equal(combined.boqGrandTotal, '236000.00');
});
