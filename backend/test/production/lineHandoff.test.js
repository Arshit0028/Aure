import test from 'node:test';
import assert from 'node:assert/strict';
import { lineHandoff } from '../../../frontend/src/pages/engineering/lineHandoff.js';

const pkg = {
  boms: [{ role: 'PRIMARY', label: 'rev 4' }], quantity: 5, planned: 5,
  workOrders: [{ status: 'CANCELLED', quantity: 2, producedQty: 2, dispatchedQty: 2 },
    { status: 'RELEASED', quantity: 3, producedQty: 3, dispatchedQty: 2, bom: { label: 'rev 3' } },
    { status: 'DRAFT', quantity: 2, pendingBom: { label: 'rev 5' } }],
};
test('handoff excludes cancelled jobs and preserves historical revisions', () => {
  const h = lineHandoff(pkg);
  assert.equal(h.made, 3);
  assert.equal(h.remaining, 3);
  assert.equal(h.primary.label, 'rev 4');
  assert.equal(h.team, 'BOM reviewer');
  assert.equal(pkg.workOrders[1].bom.label, 'rev 3');
});
