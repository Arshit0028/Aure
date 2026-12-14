import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanRow, cleanRows, istDay, istStart, syncConfig, tokenMatches } from '../../src/services/biometric/store.js';
import { suggestDayMeaning, legend, classifyDay, actualLeavingDate, isOnTimeActive } from '../../src/services/biometric/hrView.js';

/*
 * Round 119 — the OnTime biometric bridge. Rows exactly as sync.ps1 builds them (its SQL aliases and
 * CONVERT formats); codes that may come from SQL as numbers or as text; the plant's clock (IST);
 * and how OnTime's day / half-day codes count once HR has said what they mean.
 */

const punch = (o = {}) => ({ sourceRecordId: '254357', sourceEmployeeId: 101, sourceCompanyId: 1, punchTime: '2026-12-02T09:03:11.000+05:30', downloadedAt: '2026-12-02T09:05:00.000+05:30', rawPunchTime: null, deviceId: 1, punchDirection: 0, locationId: null, verificationMethod: 1, shiftId: 2, attendanceStatus: null, ...o });

test('a punch as sync.ps1 sends it is stored; numeric device and direction codes are kept as text', () => {
  const r = cleanRow('punches', punch());
  assert.equal(r.sourceRecordId, '254357');
  assert.ok(r.punchTime instanceof Date);
  assert.equal(r.punchTime.toISOString(), '2026-12-02T03:33:11.000Z');
  assert.equal(r.deviceId, '1');
  assert.equal(r.punchDirection, '0');
  assert.equal(r.rawPunchTime, null);
});

test('rows are refused with the field named: missing employee, bad id, bad time, too many rows', () => {
  assert.throws(() => cleanRow('punches', punch({ sourceEmployeeId: null })), /Missing sourceEmployeeId/);
  assert.throws(() => cleanRow('punches', punch({ sourceRecordId: '0012' })), /Invalid sourceRecordId/);
  assert.throws(() => cleanRow('punches', punch({ punchTime: '2026-12-02 09:03' })), /Invalid timestamp in punchTime/);
  assert.throws(() => cleanRows('punches', { rows: [] }), /1–500/);
  assert.throws(() => cleanRows('punches', { rows: Array.from({ length: 501 }, () => punch()) }), /1–500/);
  assert.throws(() => cleanRows('punches', { rows: [punch(), punch({ deviceId: null })] }), /Row 2: Missing deviceId/);
});

test('an employee from the employees query: dates as text, bits as booleans, a numeric code as text', () => {
  const e = cleanRow('employees', { sourceEmployeeId: 7, employeeCode: 1007, firstName: 'Tarun', lastName: null, sourceCompanyId: 1, departmentId: 3, designationId: null, branchId: 1, categoryId: null, shiftId: 1, joiningDate: '2021-04-01', leavingDate: null, isActive: true, isDeleted: false });
  assert.equal(e.employeeCode, '1007');
  assert.equal(e.joiningDate, '2021-04-01');
  assert.equal(e.isActive, true);
  assert.equal(cleanRow('employees', { sourceEmployeeId: 8, employeeCode: 'E8', firstName: 'A', isActive: 1, isDeleted: 0 }).isActive, true);
});

test('a daily row: Att_month as local text, half statuses as numbers or text', () => {
  const d = cleanRow('daily', { attendancePeriod: '2026-12-01T00:00:00.000', sourceEmployeeId: 101, sourceCompanyId: 1, inTime: '2026-12-01T09:01:00.000+05:30', outTime: '2026-12-01T18:02:00.000+05:30', workingMinutes: 541, deviceId: 1, dayStatus: 'P', workStatus: 1, firstHalfStatus: 1, secondHalfStatus: '1', lateMinutes: 0 });
  assert.equal(d.attendancePeriod, '2026-12-01T00:00:00.000');
  assert.equal(d.firstHalfStatus, '1');
  assert.equal(d.secondHalfStatus, '1');
  assert.throws(() => cleanRow('daily', { attendancePeriod: 'December', sourceEmployeeId: 1, sourceCompanyId: 1, deviceId: 1 }), /attendancePeriod/);
});

test('the working day is India\'s: 00:30 IST belongs to that day, 23:59 IST too', () => {
  assert.equal(istDay(new Date('2026-12-01T19:00:00.000Z')), '2026-12-02'); // 00:30 IST on the 2nd
  assert.equal(istDay(new Date('2026-12-02T18:29:00.000Z')), '2026-12-02'); // 23:59 IST
  assert.equal(istStart('2026-12-02').toISOString(), '2026-12-01T18:30:00.000Z');
});

test('the sync token: 64 hex and a source ID, or the endpoint stays off; checked in constant time', () => {
  const token = 'ab'.repeat(32);
  assert.deepEqual(syncConfig({ BIOMETRIC_SYNC_TOKEN: token, BIOMETRIC_SOURCE_ID: 'nemr-ontime-01' }), { token, source: 'nemr-ontime-01' });
  assert.equal(syncConfig({ BIOMETRIC_SYNC_TOKEN: 'short', BIOMETRIC_SOURCE_ID: 'x' }), null);
  assert.equal(syncConfig({ BIOMETRIC_SYNC_TOKEN: token, BIOMETRIC_SOURCE_ID: 'bad id!' }), null);
  assert.equal(tokenMatches(`Bearer ${token}`, token), true);
  assert.equal(tokenMatches(`Bearer ${'cd'.repeat(32)}`, token), false);
  assert.equal(tokenMatches(undefined, token), false);
});

test('obvious day codes are suggested; anything else waits for HR', () => {
  assert.equal(suggestDayMeaning('P'), 'PRESENT');
  assert.equal(suggestDayMeaning('a'), 'ABSENT');
  assert.equal(suggestDayMeaning('HD'), 'HALF_DAY');
  assert.equal(suggestDayMeaning('CL'), 'LEAVE');
  assert.equal(suggestDayMeaning('WO'), 'WEEKLY_OFF');
  assert.equal(suggestDayMeaning('PH'), 'HOLIDAY');
  assert.equal(suggestDayMeaning('H'), null, '"H" could be holiday or half: HR decides');
  assert.equal(suggestDayMeaning('7'), null);
});

test('a day counts through the legend: HR\'s meanings first, suggestions after, halves decide when known', () => {
  const lg = legend({ dayStatus: [{ code: 'H', meaning: 'HALF_DAY' }], halfStatus: [{ code: '1', meaning: 'PRESENT' }, { code: '0', meaning: 'ABSENT' }, { code: '2', meaning: 'LEAVE' }, { code: '3', meaning: 'OFF' }] });
  assert.equal(lg.day('H').confirmed, true);
  assert.equal(lg.day('P').confirmed, false, 'P is only suggested');
  assert.deepEqual(classifyDay({ dayStatus: 'P', firstHalfStatus: '1', secondHalfStatus: '1' }, lg), { kind: 'PRESENT', present: 1, leave: 0, absent: 0 });
  assert.deepEqual(classifyDay({ dayStatus: 'P', firstHalfStatus: '1', secondHalfStatus: '0' }, lg), { kind: 'HALF_DAY', present: 0.5, leave: 0, absent: 0.5 });
  assert.deepEqual(classifyDay({ dayStatus: 'H', firstHalfStatus: '1', secondHalfStatus: '2' }, lg), { kind: 'HALF_DAY', present: 0.5, leave: 0.5, absent: 0 });
  assert.deepEqual(classifyDay({ dayStatus: 'CL', firstHalfStatus: '2', secondHalfStatus: '2' }, lg), { kind: 'LEAVE', present: 0, leave: 1, absent: 0 });
  assert.deepEqual(classifyDay({ dayStatus: 'A', firstHalfStatus: '0', secondHalfStatus: '0' }, lg), { kind: 'ABSENT', present: 0, leave: 0, absent: 1 });
  assert.equal(classifyDay({ dayStatus: 'WO', firstHalfStatus: '3', secondHalfStatus: '3' }, lg).kind, 'WEEKLY_OFF');
  /* Halves unknown: the day status decides. */
  assert.deepEqual(classifyDay({ dayStatus: 'HD', firstHalfStatus: '9', secondHalfStatus: '9' }, lg), { kind: 'HALF_DAY', present: 0.5, leave: 0, absent: 0.5 });
  assert.equal(classifyDay({ dayStatus: 'ZZ', firstHalfStatus: null, secondHalfStatus: null }, lg).kind, 'UNMAPPED');
});

test('OnTime sentinel leaving dates are not departures, but actual departures and source flags are respected', () => {
  for (const leavingDate of [null, undefined, '', '1900-01-01']) {
    assert.equal(actualLeavingDate(leavingDate), null);
    assert.equal(isOnTimeActive({ isActive: true, isDeleted: false, leavingDate }), true);
  }
  assert.equal(isOnTimeActive({ isActive: true, leavingDate: '2026-12-01' }), false);
  assert.equal(isOnTimeActive({ isActive: false, leavingDate: '1900-01-01' }), false);
  assert.equal(isOnTimeActive({ isDeleted: true, leavingDate: null }), false);
});
