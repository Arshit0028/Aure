import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import '../../src/models/index.js';
import { applySalesUpgrade } from '../../src/models/salesUpgrade.js';
import { fingerprint } from '../../src/services/bomNumbering.js';
import { componentDiff, panelComponents, findApprovedTwin, makePanelBoms, bomSuggestion } from '../../src/services/panelOrders.js';

/* Round 120 — a panel ordered again (the same BOQ on a new sales order) showed "No BOM yet" though
   its BOM was made and approved for the earlier order: BOMs were looked up only when "Make BOMs" ran,
   and that refused a draft order. Now an approved BOM with exactly the panel's items is taken by the
   line — at the punch, on a draft, from the line's own view — and only APPROVED ones count. */
mongoose.set('bufferCommands', false);
applySalesUpgrade();
const oid = () => new mongoose.Types.ObjectId();
const chain = (v) => { const q = { select: () => q, populate: () => q, sort: () => q, limit: () => q, collation: () => q, session: () => q, lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) }; return q; };
const stubbed = [];
const stub = (obj, key, fn) => { stubbed.push([obj, key, obj[key]]); obj[key] = fn; };
const restore = () => { while (stubbed.length) { const [o, k, v] = stubbed.pop(); o[k] = v; } };

const ACB = oid(); const MFM = oid(); const MCB = oid(); const PRODUCT = oid(); const CUSTOMER = oid(); const OTHER = oid();
const ITEMS = [{ _id: ACB, sku: 'RM-PNL-1188', name: '5000A ACB', isActive: true }, { _id: MFM, sku: 'RM-PNL-1232', name: 'MFM', isActive: true }, { _id: MCB, sku: 'RM-PNL-0001', name: 'MCB 6A', isActive: true }].map(i => ({ ...i, uom: { code: 'NOS' } }));
const sheet = (acb = 1) => ({ groups: [
  { code: 'A', title: 'Incomer', count: 1, lines: [{ description: '5000A ACB', make: 'SIEMENS', qtyPer: acb, uom: 'NOS', item: String(ACB) }, { description: 'MFM', qtyPer: 1, uom: 'NOS', item: String(MFM) }] },
  { code: 'B', title: 'Outgoing', count: 2, lines: [{ description: 'MFM', qtyPer: 1, uom: 'NOS', item: String(MFM) }, { description: 'MCB 6A', qtyPer: 2, uom: 'NOS', item: String(MCB) }] },
] });
const COMPS = [{ item: ACB, quantity: 1 }, { item: MFM, quantity: 3 }, { item: MCB, quantity: 4 }];
const bom = (over) => ({ _id: oid(), number: 'BOM/NEMR001/0018', code: 'BOM-LTP-PCC', version: 3, status: 'APPROVED', item: PRODUCT, customer: CUSTOMER, customerName: 'Jupiter', salesOrderNumber: 'SO/2026/00008',
  components: COMPS.map((c) => ({ ...c, scrapPct: 0 })), fingerprint: fingerprint(COMPS.map((c) => ({ ...c, scrapPct: 0 }))), ...over });
const order = (confirmed) => ({ _id: oid(), number: 'SO/2026/00014', customer: { _id: CUSTOMER, name: 'Jupiter' }, status: 'DRAFT', ...(confirmed ? { confirmedAt: new Date() } : {}),
  lines: [{ _id: oid(), item: PRODUCT, quantity: 1, description: 'PCC PANEL-1', panel: { title: 'PCC PANEL-1', sheet: sheet() } },
    { _id: oid(), item: PRODUCT, quantity: 1, description: 'PCC PANEL-2', panel: { title: 'PCC PANEL-2', sheet: sheet(2) } }] });
const world = ({ so, boms }) => {
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  stub(mongoose.model('MaterialAlias'), 'find', () => chain([]));
  stub(mongoose.model('Item'), 'find', (f) => chain(f?._id?.$in ? [...ITEMS, { _id: PRODUCT, sku: 'LTP-PCC', name: 'PCC Panel' }].filter((i) => f._id.$in.map(String).includes(String(i._id))) : []));
  stub(mongoose.model('Bom'), 'find', (f) => chain(boms.filter((b) => (!f.item || String(b.item) === String(f.item)) && (!f.status || f.status === b.status))));
  stub(mongoose.model('Bom'), 'findOne', () => chain(null));
  const created = []; stub(mongoose.model('Bom'), 'create', async (d) => { created.push(d); throw new Error('no new BOM expected'); });
  const set = []; stub(mongoose.model('SalesOrder').collection, 'updateOne', async (f, u) => { set.push({ f, u }); return { modifiedCount: 1 }; });
  return { created, set };
};

test('what differs between two component lists, item by item', () => {
  assert.deepEqual(componentDiff(COMPS, COMPS), []);
  const d = componentDiff(COMPS, [{ item: ACB, quantity: 2 }, { item: MFM, quantity: 3 }]);
  assert.deepEqual(d.map((x) => [String(x.item), x.a, x.b]), [[String(ACB), 1, 2], [String(MCB), 4, 0]]);
});

test('one component per item: feeders summed, the makes and feeders noted, unmatched named', () => {
  const cs = [{ key: 'a', description: 'MFM', qty: 1, feeder: 'A', make: '' }, { key: 'a', description: 'MFM', qty: 2, feeder: 'B', make: 'Secure' }, { key: 'b', description: 'X', qty: 1 }];
  const r = new Map([['a', { item: { _id: MFM } }]]);
  assert.deepEqual(panelComponents(cs, r).missing, ['X']);
  const ok = panelComponents(cs.slice(0, 2), r);
  assert.equal(ok.components.length, 1);
  assert.equal(ok.components[0].quantity, 3);
  assert.match(ok.components[0].remarks, /Make: Secure · Feeders A, B/);
});

test('the approved twin: exactly these items; the customer\'s own first; a draft never', async (t) => {
  t.after(restore);
  const mine = bom({ version: 3 }); const theirs = bom({ version: 9, customer: OTHER, customerName: 'Other' }); const draft = bom({ version: 12, status: 'DRAFT' });
  const differs = bom({ version: 10, components: [{ item: ACB, quantity: 2 }], fingerprint: undefined });
  stub(mongoose.model('Bom'), 'find', (f) => chain([draft, differs, theirs, mine].filter((b) => b.status === f.status).sort((a, b) => b.version - a.version)));
  assert.equal(String((await findApprovedTwin({ item: PRODUCT, components: COMPS, customer: CUSTOMER }))._id), String(mine._id));
  assert.equal(String((await findApprovedTwin({ item: PRODUCT, components: COMPS, customer: oid() }))._id), String(theirs._id), 'another customer\'s identical BOM, newest first, when the customer has none');
  assert.equal(await findApprovedTwin({ item: PRODUCT, components: [{ item: ACB, quantity: 5 }], customer: CUSTOMER }), null);
});

test('a DRAFT order takes the approved BOM its panel was built to; nothing new is made; the rest wait', async (t) => {
  t.after(restore);
  const so = order(false);
  const approved = bom({});
  const { created, set } = world({ so, boms: [approved] });
  const out = await makePanelBoms({ soId: String(so._id), actor: { _id: oid() } });
  const [one, two] = out.results;
  assert.equal(one.state, 'REUSED');
  assert.equal(one.bom.label, 'BOM/NEMR001/0018 v3');
  assert.equal(one.bom.salesOrderNumber, 'SO/2026/00008');
  assert.equal(two.state, 'WAITS', 'PCC PANEL-2 has 2 ACBs — not the same panel');
  assert.match(two.message, /nearest BOM\/NEMR001\/0018 v3 \(SO\/2026\/00008\) differs in 1.*made when the order is confirmed/);
  assert.equal(created.length, 0);
  assert.equal(set.length, 1);
  assert.equal(String(set[0].u.$set['lines.$.bom']), String(approved._id));
  assert.deepEqual(out.summary, { made: 0, reused: 1, hasBom: 0, waits: 1, unmatched: 0, skipped: 0 });
});

test('onlyExisting (the punch): twins linked, nothing made even on a confirmed order', async (t) => {
  t.after(restore);
  const so = order(true);
  const { created } = world({ so, boms: [] });
  const out = await makePanelBoms({ soId: String(so._id), actor: { _id: oid() }, onlyExisting: true });
  assert.deepEqual(out.results.map((r) => r.state), ['WAITS', 'WAITS']);
  assert.equal(created.length, 0);
});

test('the line\'s own view offers the twin, or names the nearest and what differs', async (t) => {
  t.after(restore);
  const so = order(false);
  world({ so, boms: [bom({})] });
  const twin = await bomSuggestion({ order: so, line: so.lines[0], sheet: so.lines[0].panel.sheet });
  assert.equal(twin.kind, 'TWIN');
  assert.equal(twin.bom.sameCustomer, true);
  const near = await bomSuggestion({ order: so, line: so.lines[1], sheet: so.lines[1].panel.sheet });
  assert.equal(near.kind, 'NEAR');
  assert.equal(near.nearest.differences, 1);
  assert.deepEqual(near.nearest.examples.map((d) => [d.name, d.a, d.b]), [['RM-PNL-1188 5000A ACB', 2, 1]]);
});

test('a CONFIRMED order: the twin goes in the line\'s order package and onto its open work orders without a BOM', async (t) => {
  t.after(restore);
  const so = order(true);
  const approved = bom({});
  world({ so, boms: [approved] });
  const pkg = { _id: oid(), ref: 'SO/2026/00014-1', boms: [] };
  stub(mongoose.model('OrderPackage'), 'findOne', () => chain(pkg));
  stub(mongoose.model('OrderPackage'), 'findById', () => chain(pkg));
  const noted = []; stub(mongoose.model('OrderPackage'), 'updateOne', async (f, u) => { noted.push(u.$push.boms); return { modifiedCount: 1 }; });
  stub(mongoose.model('Bom'), 'findById', () => chain(approved));
  stub(mongoose.model('WorkOrder'), 'find', () => chain([]));
  const out = await makePanelBoms({ soId: String(so._id), lineIds: [String(so.lines[0]._id)], actor: { _id: oid() } });
  assert.equal(out.results[0].state, 'REUSED');
  assert.equal(noted.length, 1);
  assert.equal(String(noted[0].bom), String(approved._id));
  assert.equal(noted[0].source, 'LIBRARY');
});
