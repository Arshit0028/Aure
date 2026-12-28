import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePeriod, toolsFor, runTool, istDay } from '../../src/services/copilotTools.js';
import { formatActivity } from '../../src/services/aiService.js';

const NOW = new Date('2026-10-14T06:00:00Z'); // Wednesday 14 Oct 2026, 11:30 IST

test('periods: English and Hinglish words resolve to IST days', () => {
  assert.deepEqual(resolvePeriod({}, NOW), { from: '2026-10-14', to: '2026-10-14' });
  assert.deepEqual(resolvePeriod({ period: 'aaj' }, NOW), { from: '2026-10-14', to: '2026-10-14' });
  assert.deepEqual(resolvePeriod({ period: 'kal' }, NOW), { from: '2026-10-13', to: '2026-10-13' });
  assert.deepEqual(resolvePeriod({ period: 'yesterday' }, NOW), { from: '2026-10-13', to: '2026-10-13' });
  assert.deepEqual(resolvePeriod({ period: 'this week' }, NOW), { from: '2026-10-12', to: '2026-10-14' });
  assert.deepEqual(resolvePeriod({ period: 'last 7 days' }, NOW), { from: '2026-10-07', to: '2026-10-13' });
  assert.deepEqual(resolvePeriod({ period: 'this month' }, NOW), { from: '2026-10-01', to: '2026-10-14' });
  assert.deepEqual(resolvePeriod({ period: 'last month' }, NOW), { from: '2026-09-01', to: '2026-09-30' });
});

test('periods: explicit dates win, are ordered, and are capped at 31 days', () => {
  assert.deepEqual(resolvePeriod({ from: '2026-10-05', to: '2026-10-01' }, NOW), { from: '2026-10-01', to: '2026-10-05' });
  assert.deepEqual(resolvePeriod({ from: '2026-01-01', to: '2026-10-01' }, NOW), { from: '2026-09-01', to: '2026-10-01' });
});

test('IST day boundary: 23:59 IST is still the same day, 00:01 IST is the next', () => {
  assert.equal(istDay(new Date('2026-10-14T18:29:00Z')), '2026-10-14');
  assert.equal(istDay(new Date('2026-10-14T18:31:00Z')), '2026-10-15');
});

const userWith = (...perms) => ({ _id: '000000000000000000000001', name: 'Tester', permissionSet: new Set(perms) });

test('tools offered match permissions: desk users never get people tools', () => {
  const names = (u) => toolsFor(u).map((t) => t.name).sort();
  assert.deepEqual(names(userWith('ai.read')), ['business_snapshot', 'find_document', 'person_activity']);
  assert.ok(names(userWith('ai.read', 'admin.read')).includes('team_activity'));
  assert.ok(names(userWith('ai.read', 'hr.read')).includes('find_people'));
  assert.ok(names(userWith('ai.read', 'reports.read')).includes('run_report'));
  assert.ok(!names(userWith('ai.read', 'reports.read')).includes('team_activity'));
});

test('a desk user asking about a colleague is refused by the tool itself, not just hidden', async () => {
  const out = await runTool('team_activity', { period: 'today' }, userWith('ai.read', 'sales.read'));
  assert.match(out.error, /admin or HR/);
  const out2 = await runTool('find_people', { query: 'ramesh' }, userWith('ai.read'));
  assert.match(out2.error, /admin or HR/);
  const out3 = await runTool('run_report', { key: 'sales-register' }, userWith('ai.read'));
  assert.match(out3.error, /reports\.read/);
  const out4 = await runTool('drop_database', {}, userWith('*'));
  assert.match(out4.error, /No tool/);
});

test('DPR formatting says plainly when nothing was recorded', () => {
  const text = formatActivity({
    person: { name: 'Ramesh', designation: 'Storekeeper' }, period: { from: '2026-10-14', to: '2026-10-14' },
    totals: { actions: 0, daysWithWork: 0 },
    days: [{ day: '2026-10-14', attendance: { status: 'PRESENT', in: '09:02', out: null }, signedIn: { first: '09:10', last: '09:10' }, actions: 0, byModule: {}, work: [], production: null, moreNotShown: 0 }],
  });
  assert.match(text, /PRESENT 09:02/);
  assert.match(text, /Nothing recorded in the ERP/);
});

test('team activity accepts an omitted or null department for a plant-wide briefing', async () => {
  const tool = toolsFor(userWith('ai.read', 'admin.read')).find(t => t.name === 'team_activity');
  assert.ok(!tool.parameters.required?.includes('department'));
  assert.deepEqual(tool.parameters.properties.department.type, ['string', 'null']);
  const denied = await runTool('team_activity', { period: 'aaj', department: null }, userWith('ai.read'));
  assert.match(denied.error, /admin or HR/);
});
