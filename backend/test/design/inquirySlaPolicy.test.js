import test from 'node:test';
import assert from 'node:assert/strict';
import { deadlineAt, reminderPlan } from '../../src/services/inquirySlaPolicy.js';
const dueDate = new Date('2026-12-08T00:00:00Z');
const settings = { enabled:true, repeatEveryHours:24, escalateAfterReminders:2, stopAfterReminders:5, ignoreOlderThanDays:45 };
const now = new Date('2026-12-08T18:30:00Z');
test('date-only deadline is end of Indian working calendar day, not UTC midnight', () => {
  assert.equal(deadlineAt(dueDate).toISOString(), '2026-12-08T18:30:00.000Z');
  assert.equal(reminderPlan({dueDate, now:new Date(+now-1), settings}), null);
  assert.equal(reminderPlan({dueDate, now, settings}).count, 1);
});
test('repeat, escalation, disabled and stop limits', () => {
  const p = reminderPlan({dueDate, now, settings, reminder:{count:2}});
  assert.equal(p.count,3); assert.equal(p.escalated,true);
  assert.equal(reminderPlan({dueDate, now, settings, reminder:{count:3,nextAt:p.nextAt}}),null);
  assert.equal(reminderPlan({dueDate, now, settings, reminder:{count:5}}),null);
  assert.equal(reminderPlan({dueDate, now, settings:{...settings,enabled:false}}),null);
});
