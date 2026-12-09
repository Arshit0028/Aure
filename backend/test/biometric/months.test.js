import { test } from 'node:test';
import assert from 'node:assert/strict';
import { legend } from '../../src/services/biometric/hrView.js';
import { monthBounds, monthEnded, markOf, readDay, blockersOf, freezeEmployee } from '../../src/services/biometric/months.js';

/*
 * Round 121 — HR › Biometric › Saved months. A month is closed only when it can be read without
 * guessing, and the saved row of each person is one reading per day.
 */

const lg = legend({
  dayStatus: [{ code: 'P', meaning: 'PRESENT' }, { code: 'A', meaning: 'ABSENT' }, { code: 'HD', meaning: 'HALF_DAY' }, { code: 'CL', meaning: 'LEAVE' }, { code: 'WO', meaning: 'WEEKLY_OFF' }, { code: 'HO', meaning: 'HOLIDAY' }, { code: 'X', meaning: 'IGNORE' }],
  halfStatus: [{ code: 'P', meaning: 'PRESENT' }, { code: 'A', meaning: 'ABSENT' }, { code: 'L', meaning: 'LEAVE' }],
});
const row = (day, dayStatus, o = {}) => ({ sourceEmployeeId: 7, sourceCompanyId: 1, day, dayStatus, firstHalfStatus: null, secondHalfStatus: null, inTime: null, outTime: null, lateMinutes: 0, overtimeMinutes: 0, workingMinutes: 0, earlyDepartureMinutes: 0, ...o });

test('month bounds: days in the month, leap February, and a bad month refused', () => {
  assert.deepEqual(monthBounds('2026-11'), { from: '2026-11-01', to: '2026-11-30', days: 30 });
  assert.equal(monthBounds('2028-02').days, 29);
  assert.equal(monthBounds('2026-02').days, 28);
  assert.throws(() => monthBounds('2026-13'), /YYYY-MM/);
  assert.throws(() => monthBounds('26-11'), /YYYY-MM/);
});

test('a month has ended only once India has moved into the next month', () => {
  /* 30 Nov 2026 19:00 UTC is already 1 Dec 00:30 in India. */
  assert.equal(monthEnded('2026-11', new Date('2026-11-30T19:00:00Z')), true);
  assert.equal(monthEnded('2026-11', new Date('2026-11-30T18:00:00Z')), false);
  assert.equal(monthEnded('2026-12', new Date('2026-12-08T10:00:00Z')), false);
});

test('marks: present, half day with leave or absence, leave, absent, offs, ignored', () => {
  assert.equal(markOf(readDay(row('2026-11-02', 'P'), lg)), 'P');
  assert.equal(markOf(readDay(row('2026-11-02', 'HD'), lg)), 'HD');
  assert.equal(markOf(readDay(row('2026-11-02', 'HD', { secondHalfStatus: 'L' }), lg)), 'HL');
  assert.equal(markOf(readDay(row('2026-11-02', null, { firstHalfStatus: 'P', secondHalfStatus: 'L' }), lg)), 'HL');
  assert.equal(markOf(readDay(row('2026-11-02', null, { firstHalfStatus: 'L', secondHalfStatus: 'A' }), lg)), 'L½');
  assert.equal(markOf(readDay(row('2026-11-02', 'CL'), lg)), 'L');
  assert.equal(markOf(readDay(row('2026-11-02', 'A'), lg)), 'A');
  assert.equal(markOf(readDay(row('2026-11-01', 'WO'), lg)), 'WO');
  assert.equal(markOf(readDay(row('2026-11-01', 'HO'), lg)), 'H');
  assert.equal(markOf(readDay(row('2026-11-01', 'X'), lg)), '-');
});

test('blockers: suggested (not confirmed) codes, unknown half codes, rows with no status, disagreeing duplicates', () => {
  const ok = blockersOf([row('2026-11-02', 'P'), row('2026-11-03', 'HD', { firstHalfStatus: 'P', secondHalfStatus: 'A' })], lg);
  assert.deepEqual(ok.problems, []);

  /* "PR" would be suggested as Present, but HR has not confirmed it — a closed month never rests on a guess. */
  const sug = blockersOf([row('2026-11-02', 'PR'), row('2026-11-03', 'PR')], lg);
  assert.equal(sug.problems[0].code, 'DAY_CODES');
  assert.match(sug.problems[0].items[0], /PR \(2 rows\)/);

  const half = blockersOf([row('2026-11-02', 'P', { firstHalfStatus: 'OD' })], lg);
  assert.equal(half.problems[0].code, 'HALF_CODES');

  const none = blockersOf([row('2026-11-02', null), row('2026-11-03', null, { firstHalfStatus: 'P' })], lg, new Map([[7, 'E007 Ravi']]));
  assert.equal(none.problems[0].code, 'NO_STATUS');
  assert.deepEqual(none.problems[0].items, ['E007 Ravi on 2026-11-02', 'E007 Ravi on 2026-11-03']);

  const dupSame = blockersOf([row('2026-11-02', 'P'), row('2026-11-02', 'P')], lg);
  assert.deepEqual(dupSame.problems, []);
  const dupDiff = blockersOf([row('2026-11-02', 'P'), row('2026-11-02', 'A')], lg);
  assert.equal(dupDiff.problems[0].code, 'CONFLICTS');
  assert.match(dupDiff.problems[0].items[0], /#7 on 2026-11-02: P \/ A/);
});

test('freezing a person\'s month: one reading per day, blanks for days without a row, totals that add up', () => {
  const rows = [
    row('2026-11-01', 'WO'),
    row('2026-11-02', 'P', { lateMinutes: 12, workingMinutes: 480, inTime: new Date('2026-11-02T03:45:00Z') }),
    row('2026-11-02', 'P', { lateMinutes: 50, workingMinutes: 300, inTime: new Date('2026-11-02T06:00:00Z') }), // the same day again, agreeing: counted once
    row('2026-11-03', 'HD', { secondHalfStatus: 'L', overtimeMinutes: 30 }),
    row('2026-11-04', 'A'),
    row('2026-11-05', 'CL'),
    row('2026-11-06', 'HO'),
    row('2026-11-07', 'HD', { earlyDepartureMinutes: 90 }),
  ];
  const f = freezeEmployee(rows, lg, { from: '2026-11-01', days: 30 });
  assert.equal(f.grid.length, 30);
  assert.deepEqual(f.grid.slice(0, 8), ['WO', 'P', 'HL', 'A', 'L', 'H', 'HD', '']);
  assert.equal(f.totals.present, 2); // 1 + ½ + ½
  assert.equal(f.totals.leave, 1.5); // ½ + 1
  assert.equal(f.totals.absent, 1.5); // 1 + ½
  assert.equal(f.totals.halfDays, 2);
  assert.equal(f.totals.weeklyOff, 1);
  assert.equal(f.totals.holidays, 1);
  assert.equal(f.totals.daysWithRow, 7);
  assert.equal(f.totals.noRow, 23);
  assert.equal(f.totals.duplicateRows, 1);
  /* Of the two agreeing rows for 2 Nov, the earlier punch-in is kept — never both. */
  assert.equal(f.totals.lateDays, 1);
  assert.equal(f.totals.lateMinutes, 12);
  assert.equal(f.totals.workingMinutes, 480);
  assert.equal(f.totals.overtimeMinutes, 30);
  assert.equal(f.totals.earlyMinutes, 90);
  /* Every day is either counted somewhere or has no row: nothing is lost or double counted. */
  const counted = f.totals.present + f.totals.leave + f.totals.absent + f.totals.weeklyOff + f.totals.holidays + f.totals.ignored;
  assert.equal(counted, f.totals.daysWithRow);
  assert.equal(f.days.find((d) => d.day === '2026-11-02').lateMinutes, 12);
});
