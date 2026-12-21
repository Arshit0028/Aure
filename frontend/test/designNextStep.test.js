import test from 'node:test';
import assert from 'node:assert/strict';
import {designNextStep} from '../src/lib/designNextStep.js';
test('all existing design steps resolve to presentation-only sections',()=>{for(const [key,section] of Object.entries({NEW:'received',REVIEW:'review',BOM:'engineering',DRAWINGS:'engineering',COSTING:'costing',APPROVAL:'costing',FREEZE:'handover',HANDOVER:'handover',DONE:'history'}))assert.equal(designNextStep(key).section,section);assert.equal(designNextStep('UNKNOWN').label,'Review order');});

import { taskPage, isDesignRecord } from '../src/lib/designTasks.js';

test('Design desk handles long orders, missing BOMs and narrowing a search', () => {
  const rows = Array.from({length: 59}, (_, index) => ({
    workOrder: {number: 'WO-' + (index + 1)},
    item: {sku: 'ITEM-' + index},
    bom: index % 2 ? null : {number: 'BOM-' + index},
  }));
  assert.equal(taskPage(rows, '', false, 7).shown.length, 3);
  assert.equal(taskPage(rows, '', true, 0).count, 29);
  for (const search of ['wo-59', ' ITEM-58 ', 'bom-58']) {
    const result = taskPage(rows, search, false, 7);
    assert.equal(result.current, 0);
    assert.deepEqual(result.shown, [rows[58]]);
  }
  assert.equal(taskPage(rows, 'wo-59', true, 0).count, 0);
});

test('Design desk keeps registered records local and leaves other navigation alone', () => {
  const id = 'a'.repeat(24);
  const screens = { '/design/orders/:id': true, '/engineering/packages/order/:soId': true };
  assert.ok(isDesignRecord('/design/orders/' + id, screens));
  assert.ok(isDesignRecord('/engineering/packages/order/' + id, screens));
  for (const path of ['/design/orders/new', '/design/orders/:id', '/design/orders/' + id + '/edit', '/production/boms/' + id]) {
    assert.equal(isDesignRecord(path, screens), false);
  }
});
