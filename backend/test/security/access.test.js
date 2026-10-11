import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { plantContext } from '../../src/tenancy/plantScope.js';
import * as division from '../../src/tenancy/divisionScope.js';
import * as owner from '../../src/tenancy/ownerScope.js';
import { defaultLevel } from '../../src/services/accessControl.js';

/*
 * Automated authorization tests — the database-layer rules every route relies on.
 * People: Vikas (sales executive, Transformer), Rahul (sales executive, Transformer),
 * Meera (sales executive, Medical), Sunil (sales manager, Transformer, Rahul reports to him),
 * Admin. Products: group A transformer, Medical equipment.
 */
const VIKAS = new mongoose.Types.ObjectId(); const MEERA = new mongoose.Types.ObjectId(); const ADMIN = new mongoose.Types.ObjectId();
const DIVS = [{ code: 'TRANSFORMER', groups: ['A', 'B', 'C', 'D', 'E'] }, { code: 'MEDICAL', groups: [], categoryPattern: 'medical' }];
const groupOf = (p) => ({ letter: /^([A-E])/.exec(p.group || '')?.[1] || 'Z' });

function hooksOf(name) {
  const schema = new mongoose.Schema({ number: String, status: String, createdBy: mongoose.Schema.Types.ObjectId, lines: [{ item: mongoose.Schema.Types.ObjectId }] });
  owner.install(name, schema); division.install(name, schema);
  const pres = schema.s.hooks._pres;
  return { schema, find: pres.get('find').map((h) => h.fn), update: pres.get('updateOne').map((h) => h.fn), agg: pres.get('aggregate').map((h) => h.fn) };
}
const asUser = (user, fn) => new Promise((resolve, reject) => plantContext({ user }, {}, () => fn().then(resolve, reject)));
const runQuery = async (fns, user, update) => asUser(user, async () => {
  const q = { conds: [], getOptions: () => ({}), getUpdate: () => update, and(c) { this.conds.push(...c); } };
  for (const f of fns) await f.call(q);
  return q.conds;
});
const vikas = { _id: VIKAS, name: 'Vikas', roleCodes: ['SALES_EXECUTIVE'], permissionSet: new Set(['sales.read', 'sales.create']) };
const meera = { _id: MEERA, name: 'Meera', roleCodes: ['SALES_EXECUTIVE'], permissionSet: new Set(['sales.read', 'sales.create']) };
const admin = { _id: ADMIN, name: 'Admin', roleCodes: ['ADMIN'], permissionSet: new Set(['admin.update']) };

test('a product belongs to one division by its group or category', () => {
  assert.equal(division.divisionOfProduct({ group: 'A', category: 'Transformer' }, DIVS, groupOf), 'TRANSFORMER');
  assert.equal(division.divisionOfProduct({ group: 'D', category: 'LV Panel' }, DIVS, groupOf), 'TRANSFORMER');
  assert.equal(division.divisionOfProduct({ category: 'Medical Equipment', name: 'Autoclave' }, DIVS, groupOf), 'MEDICAL');
  assert.throws(() => division.singleDivision(['TRANSFORMER', 'MEDICAL'], 'quotation'), (e) => e.code === 'MIXED_DIVISION');
});

test('before activation nothing changes — existing workflows run exactly as today', async () => {
  division.primeAccess({ policy: {}, divisions: DIVS });
  owner.primeRules([]);
  const { find } = hooksOf('Quotation');
  assert.deepEqual(await runQuery(find, vikas), []);
});

test('activated: Vikas sees only his own Transformer quotations — not Rahul’s, not Medical', async () => {
  division.primeAccess({ policy: { divisionEnforced: true, ownerDefault: 'OWN' }, divisions: DIVS });
  owner.primeRules([{ role: 'SALES_EXECUTIVE', module: 'sales', level: 'OWN' }]);
  division.primeUser(VIKAS, { all: false, own: ['TRANSFORMER'], granted: [], primary: 'TRANSFORMER' });
  division.primeUser(MEERA, { all: false, own: ['MEDICAL'], granted: [], primary: 'MEDICAL' });
  const { find, agg, update } = hooksOf('Quotation');
  const v = await runQuery(find, vikas);
  assert.deepEqual(v.find((c) => c.division), { division: { $in: ['TRANSFORMER'] } }, 'division filter on every read');
  assert.deepEqual(v.find((c) => c.$or).$or[0].owner.$in.map(String), [String(VIKAS)], 'owner filter on every read');
  const m = await runQuery(find, meera);
  assert.deepEqual(m.find((c) => c.division), { division: { $in: ['MEDICAL'] } });
  /* writes are filtered the same way (no updating or deleting someone else's record by id) */
  const w = await runQuery(update, vikas, { $set: { status: 'CANCELLED' } });
  assert.ok(w.some((c) => c.division) && w.some((c) => c.$or), 'updates carry both filters');
  await assert.rejects(runQuery(update, vikas, { $set: { division: 'MEDICAL' } }), (e) => e.code === 'DIVISION_FORBIDDEN', 'cannot move a record into another division');
  /* reports and dashboards (aggregates) too */
  const a = await asUser(vikas, async () => { const pipe = [{ $group: { _id: null } }]; const ctx = { options: {}, pipeline: () => pipe }; for (const f of agg) await f.call(ctx); return pipe; });
  assert.ok(a.some((st) => st.$match?.division) && a.some((st) => st.$match?.$or), 'aggregates start with both filters');
});

test('an exception adds a division for a limited time; admin and management are never filtered', () => {
  const c = division.divisionCondition({ enforced: true, roleCodes: ['SALES_EXECUTIVE'], access: { own: ['TRANSFORMER'], granted: ['MEDICAL'] } });
  assert.deepEqual(c.division.$in.sort(), ['MEDICAL', 'TRANSFORMER']);
  assert.equal(division.divisionCondition({ enforced: true, roleCodes: ['MANAGEMENT'], access: { own: [] } }), null);
  assert.equal(division.divisionCondition({ enforced: true, permissions: new Set(['admin.update']), access: { own: [] } }), null);
  assert.deepEqual(division.divisionCondition({ enforced: true, roleCodes: ['X'], access: { own: [] } }), { division: { $in: [] } }, 'no division = sees nothing (deny by default)');
  assert.deepEqual(division.divisionCondition({ enforced: true, roleCodes: ['X'], access: { own: ['MEDICAL'] }, nullable: true }).division.$in, ['MEDICAL', null], 'attachments/approvals of shared records stay visible');
});

test('ownership is deny-by-default once activated: a role with no rule sees only its own', () => {
  assert.equal(owner.effectiveLevel({ roleCodes: ['NEW_ROLE'], rules: [], module: 'sales', defaultLevel: 'OWN' }), 'OWN');
  assert.equal(owner.effectiveLevel({ roleCodes: ['NEW_ROLE'], rules: [], module: 'sales', defaultLevel: 'ALL' }), 'ALL');
  assert.equal(owner.effectiveLevel({ roleCodes: ['ADMIN'], rules: [], module: 'sales', defaultLevel: 'OWN' }), 'ALL');
});

test('starting levels follow what each role does — processors see their division, creators their own, approvers their team', () => {
  assert.equal(defaultLevel('SALES_EXECUTIVE', ['sales.read', 'sales.create'], 'sales'), 'OWN');
  assert.equal(defaultLevel('SALES_MANAGER', ['sales.read', 'sales.create', 'sales.approve'], 'sales'), 'TEAM');
  assert.equal(defaultLevel('STORE', ['purchase.read', 'purchase.create', 'inventory.post'], 'purchase'), 'ALL', 'store receives everyone’s POs');
  assert.equal(defaultLevel('ACCOUNTS', ['sales.read'], 'sales'), 'ALL');
  assert.equal(defaultLevel('QUALITY', [], 'sales'), null, 'no permission in the module: no rule needed');
});

test('admin is unrestricted, scripts are unrestricted, plain requests are not', async () => {
  division.primeAccess({ policy: { divisionEnforced: true, ownerDefault: 'OWN' }, divisions: DIVS });
  const { find } = hooksOf('SalesOrder');
  assert.deepEqual(await runQuery(find, admin), []);
  const q = { conds: [], getOptions: () => ({}), getUpdate: () => null, and(c) { this.conds.push(...c); } };
  for (const f of find) await f.call(q);
  assert.deepEqual(q.conds, [], 'no request context = system work');
  void meera;
});

test('back-fill: a child uses a parent resolved earlier in the same run; the rest can take a default; mixes are named', async () => {
  const { planBackfill } = await import('../../src/services/accessControl.js');
  const rowsByModel = {
    Lead: [{ _id: 'L1', number: 'LD/1', createdBy: 'vikas' }, { _id: 'L2', number: 'LD/2' }],
    LeadEvent: [{ _id: 'E1', lead: 'L1' }, { _id: 'E2', lead: 'L2' }],
    Quotation: [{ _id: 'Q1', number: 'QT/1', mixed: true }],
    Bom: [{ _id: 'B1', number: 'BOM/NEMR001/0001' }],
  };
  const creators = { vikas: 'TRANSFORMER' };
  const derive = async (model, r, lookup) => {
    if (r.mixed) throw new Error('mixes TRANSFORMER and MEDICAL');
    if (model === 'LeadEvent') return lookup('Lead', r.lead) || null;
    return creators[r.createdBy] || null;
  };
  const without = await planBackfill({ order: ['Lead', 'LeadEvent', 'Quotation', 'Bom'], rowsByModel, derive });
  const by = Object.fromEntries(without.report.map((x) => [x.model, x]));
  assert.equal(by.LeadEvent.derived, 1, 'E1 follows its lead, resolved in the same run');
  assert.deepEqual(by.Bom.unresolved, ['BOM/NEMR001/0001']);
  assert.equal(by.Quotation.mixed.length, 1);
  const withDefault = await planBackfill({ order: ['Lead', 'LeadEvent', 'Quotation', 'Bom'], rowsByModel, derive, defaultDivision: 'TRANSFORMER' });
  const d = Object.fromEntries(withDefault.report.map((x) => [x.model, x]));
  assert.deepEqual([d.Lead.defaulted, d.Bom.defaulted, d.Quotation.unresolved.length], [1, 1, 1], 'a mixed quotation never takes a default — it must be split');
  assert.equal(withDefault.planned.get('LeadEvent:E2'), 'TRANSFORMER', 'E2 and its lead L2 both take the default — they stay together');
});
