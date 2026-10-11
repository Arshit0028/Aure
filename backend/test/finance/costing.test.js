import { test } from 'node:test';
import assert from 'node:assert/strict';
import { variance } from '../../src/services/costAnalysis.js';
import { inwardView, passView } from '../../src/services/gateDesk.js';
import { planReturn } from '../../src/services/mroReturns.js';
import { requirePermission } from '../../src/middleware/auth.js';

test('BOM ₹520 vs purchase ₹630: ₹110 adverse, 21.15%, impact by quantity', () => {
  const v = variance(520, 630, 3);
  assert.deepEqual([v.perUnit, v.pct, v.impact, v.kind], [110, 21.15, 330, 'ADVERSE']);
  const f = variance(520, 494, 10);
  assert.deepEqual([f.perUnit, f.pct, f.impact, f.kind], [-26, -5, -260, 'FAVOURABLE']);
  assert.equal(variance(520, 520).kind, 'NONE');
  assert.equal(variance(0, 100).pct, null, 'no standard: no percentage invented');
});

test('the gate sees vehicles and paperwork — never prices or values', () => {
  const g = inwardView({ _id: 1, number: 'GE/1', gateStatus: 'OPEN', vehicleNumber: 'HP12A1234', supplier: { name: 'Steel Traders' }, purchaseOrder: { number: 'PO/13', grandTotal: 99999 },
    lines: [{ item: { name: 'CRGO', sku: 'RM-1' }, documentQty: 5, rate: 630, value: 3150, uom: { code: 'KG' } }] });
  const text = JSON.stringify(g);
  assert.ok(!/630|3150|99999|rate|value|grandTotal/.test(text), text);
  const p = passView({ _id: 2, number: 'RGP/1', type: 'RGP', status: 'APPROVED', lines: [{ description: 'Tap changer', quantity: 1, declaredValue: 18500 }] });
  assert.ok(!/18500|declared/i.test(JSON.stringify(p)));
});

test('MRO return: only against a posted issue, never more than went out', () => {
  const issue = { number: 'MRO/1', status: 'POSTED', lines: [{ _id: 'l1', quantity: 5, returnedQty: 2, unitCost: 40 }] };
  assert.deepEqual(planReturn(issue, [{ line: 'l1', qty: 3 }]).map((p) => [p.qty, p.unitCost]), [[3, 40]]);
  assert.throws(() => planReturn(issue, [{ line: 'l1', qty: 4 }]), (e) => e.code === 'OVER_RETURN');
  assert.throws(() => planReturn({ ...issue, status: 'DRAFT' }, [{ line: 'l1', qty: 1 }]), (e) => e.code === 'NOT_POSTED');
});

test('gate security holds only gate.* — every other module refuses it on the server', async () => {
  const guard = { _id: 'g', permissionSet: new Set(['gate.read', 'gate.create', 'gate.update']), permissions: ['gate.read', 'gate.create', 'gate.update'], roleCodes: ['GATE_SECURITY'] };
  const pass = (mw) => new Promise((resolve) => { const req = { user: guard, method: 'GET', originalUrl: '/x', authz: {} }; const res = { status: () => ({ json: () => resolve(false) }), json: () => resolve(false) };
    try { mw(req, res, (e) => resolve(!e)); } catch { resolve(false); } });
  assert.equal(await pass(requirePermission('gate.read')), true);
  for (const k of ['inventory.read', 'purchase.read', 'sales.read', 'production.read', 'accounts.read', 'costing.read', 'admin.read', 'reports.read', 'hr.read']) {
    assert.equal(await pass(requirePermission(k)), false, `${k} must refuse the guard`);
  }
});
