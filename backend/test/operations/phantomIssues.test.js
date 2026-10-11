import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPhantoms } from '../../src/seed/phantomIssues.js';

test('WO/2026/00011: the second identical issue is the copy that never moved stock', () => {
  const lines = [{ item: 'sleeve', quantity: 9 }, { item: 'tube', quantity: 1.5 }];
  const wo = { _id: 'wo11', number: 'WO/2026/00011', components: [{ item: 'sleeve', issuedQty: 9 }, { item: 'tube', issuedQty: 1.5 }] };
  const issues = [
    { _id: 'm1', number: 'MI/2026/00006', workOrder: 'wo11', direction: 'ISSUE', lines, postedAt: '2026-10-07T10:00' },
    { _id: 'm2', number: 'MI/2026/00007', workOrder: 'wo11', direction: 'ISSUE', lines, postedAt: '2026-10-07T10:02' },
  ];
  const f = findPhantoms({ issues, workOrders: [wo] });
  assert.deepEqual(f.map((x) => [x.issue.number, x.twin.number, x.certain]), [['MI/2026/00007', 'MI/2026/00006', true]]);
});

test('a genuine second issue (the work order counted both) is not touched', () => {
  const lines = [{ item: 'sleeve', quantity: 9 }];
  const wo = { _id: 'w', number: 'WO/X', components: [{ item: 'sleeve', issuedQty: 18 }] };
  const f = findPhantoms({ issues: [{ _id: 'a', workOrder: 'w', direction: 'ISSUE', lines, number: 'MI/1', postedAt: '2026-10-01' }, { _id: 'b', workOrder: 'w', direction: 'ISSUE', lines, number: 'MI/2', postedAt: '2026-10-02' }], workOrders: [wo] });
  assert.deepEqual(f.map((x) => x.certain), [false]);
});
