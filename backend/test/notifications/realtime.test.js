import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomsFor, roomForModule, entityChangeHint } from '../../src/services/realtime.js';
import { priorityFor, dedupeKeyFor } from '../../src/services/notificationStore.js';
import { ruleFor } from '../../src/services/workflowAlerts.js';

test('socket rooms: own user room plus one room per module the person can read', () => {
  const rooms = roomsFor({ _id: 'u1', permissionSet: new Set(['quality.read', 'quality.update', 'sales.create']) });
  assert.deepEqual(rooms, ['user:u1', 'mod:quality'], 'sales.create without sales.read joins no sales room');
});

test('socket rooms: unknown audit modules are broadcast to admins only', () => {
  assert.equal(roomForModule('security'), 'mod:admin');
  assert.equal(roomForModule('purchase'), 'mod:purchase');
});

test('notification priority follows severity unless the event sets it', () => {
  assert.equal(priorityFor({ severity: 'CRITICAL' }), 'URGENT');
  assert.equal(priorityFor({ severity: 'WARNING' }), 'HIGH');
  assert.equal(priorityFor({ severity: 'INFO' }), 'NORMAL');
  assert.equal(priorityFor({ severity: 'INFO', priority: 'HIGH' }), 'HIGH');
});

test('dedupe key: same event about the same record is one key; different records differ', () => {
  const a = dedupeKeyFor({ type: 'Grn.posted', entityType: 'Grn', entityId: 'x1', title: 'one' });
  const b = dedupeKeyFor({ type: 'Grn.posted', entityType: 'Grn', entityId: 'x1', title: 'two' });
  const c = dedupeKeyFor({ type: 'Grn.posted', entityType: 'Grn', entityId: 'x2' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(dedupeKeyFor({ type: 'X', title: 'hello' }), 'X|title:hello');
});

test('workflow alerts: audit rows map to events; GRN QC is told apart from a GRN cancellation', () => {
  assert.equal(ruleFor({ entityType: 'Grn', action: 'POST' })?.event, 'Grn.posted');
  assert.equal(ruleFor({ entityType: 'Grn', action: 'UPDATE', message: 'Incoming QC PASS: accepted 5, rejected 0' })?.event, 'Grn.qcDecided');
  assert.equal(ruleFor({ entityType: 'Grn', action: 'UPDATE', message: 'Cancelled before posting' }), null);
  assert.equal(ruleFor({ entityType: 'Ncr', action: 'CREATE' })?.event, 'Ncr.raised');
  assert.equal(ruleFor({ entityType: 'Item', action: 'UPDATE' }), null);
});

 test('module invalidations never broadcast record identifiers or numbers',()=>{const hint=entityChangeHint({module:'sales',entityType:'SalesOrder',entityId:'secret',entityNumber:'SO-private',action:'UPDATE'});assert.equal(hint.entityType,'SalesOrder');assert.equal(hint.module,'sales');assert.equal('entityId' in hint,false);assert.equal('entityNumber' in hint,false);});
