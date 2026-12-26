import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { toolsFor, resolvePerson } from '../../src/services/copilotTools.js';
import { groqCopilot, groqModel } from '../../src/services/groqAI.js';
import { reasonForNotification, buildRoutingDirectory } from '../../src/services/notifications/routingDirectory.js';
import {
  holidayMatchesEmployee,
  computeDashboardAttendance,
  computeMonthRow,
  fillFromBiometric,
} from '../../src/services/hr.js';

const oid = () => new mongoose.Types.ObjectId();
const userWith = (...perms) => ({
  _id: oid(),
  name: 'Test User',
  permissionSet: new Set(perms),
});

describe('Copilot AI business advisor tool gating', () => {
  it('preserves strict ai.read-only tool contract', () => {
    const names = toolsFor(userWith('ai.read')).map((t) => t.name).sort();
    assert.deepEqual(names, ['business_snapshot', 'find_document', 'person_activity']);
  });

  it('exposes operational_health_audit to users with ERP module read permissions', () => {
    const names = toolsFor(userWith('ai.read', 'purchase.read')).map((t) => t.name);
    assert.ok(names.includes('operational_health_audit'), 'expected operational_health_audit tool');
    assert.ok(names.includes('query_database'), 'expected query_database tool');
  });

  it('auto-resolves signed-in user in resolvePerson when multiple accounts share their display name', async () => {
    const meId = oid();
    const caller = { _id: meId, name: 'Subhash Bharwal', email: 'subhash.bharwal@gmail.com', permissionSet: new Set(['admin.read']) };
    const matches = [
      { id: String(oid()), name: 'Subhash Bharwal', email: 'iamarshit99@gmail.com' },
      { id: String(meId), name: 'Subhash Bharwal', email: 'subhash.bharwal@gmail.com' },
      { id: String(oid()), name: 'Subhash Bharwal', email: 'subhash@nemrgroup.com' },
    ];
    const resolved = await resolvePerson('Subhash Bharwal', caller, { findPeopleFn: async () => matches });
    assert.equal(String(resolved._id), String(meId));
    assert.equal(resolved.email, 'subhash.bharwal@gmail.com');
  });

  it('defaults Groq Copilot to openai/gpt-oss-120b and sends safe GPT-OSS tool-calling parameters', async () => {
    const prevKey = process.env.GROQ_API_KEY;
    const prevModel = process.env.GROQ_COPILOT_MODEL;
    try {
      process.env.GROQ_API_KEY = 'gsk_test_gpt_oss';
      delete process.env.GROQ_COPILOT_MODEL;
      assert.equal(groqModel(), 'openai/gpt-oss-120b');

      let sentBody = null;
      await groqCopilot({
        system: 'You are ERP Copilot.',
        question: 'aj kya kaam hua',
        tools: [{ name: 'team_activity', description: 'Team activity', parameters: { type: 'object', properties: {} } }],
        runTool: async () => ({ ok: true, json: '{}' }),
        user: userWith('ai.read', 'admin.read'),
        fetchImpl: async (_url, init) => {
          sentBody = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({ model: sentBody.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Aaj ka update ready hai.' } }] }),
          };
        },
      });
      assert.equal(sentBody.model, 'openai/gpt-oss-120b');
      assert.equal(sentBody.parallel_tool_calls, false);
      assert.equal(sentBody.reasoning_effort, 'low');
      assert.equal(sentBody.include_reasoning, false);
      assert.equal(sentBody.max_completion_tokens, 4096);
    } finally {
      if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.GROQ_COPILOT_MODEL; else process.env.GROQ_COPILOT_MODEL = prevModel;
    }
  });
});

describe('Transparent notification routing directory', () => {
  it('labels inbox rows with plain-English reasons', () => {
    assert.deepEqual(reasonForNotification({ type: 'LeaveRequest.applied' }), {
      audienceKind: 'ACTION',
      reasonLabel: 'Action needed',
    });
    assert.deepEqual(reasonForNotification({ type: 'LeaveRequest.decided' }), {
      audienceKind: 'PRIVATE_OUTCOME',
      reasonLabel: 'Your request',
    });
    assert.deepEqual(reasonForNotification({ type: 'PurchaseOrder.approved' }), {
      audienceKind: 'PRIVATE_OUTCOME',
      reasonLabel: 'Your request',
    });
    assert.deepEqual(reasonForNotification({ type: 'Custom.overdueAlert', severity: 'WARNING' }), {
      audienceKind: 'ALERT',
      reasonLabel: 'Alert',
    });
  });

  it('computes personalized reception rules and hides live roster from non-admin/HR users', async () => {
    const buyer = userWith('purchase.approve', 'purchase.read');
    const dir = await buildRoutingDirectory(buyer, { desk: 'purchase' });
    assert.equal(dir.summary.canSeeRoster, false);
    assert.ok(Array.isArray(dir.rows) && dir.rows.length > 0);
    const poSub = dir.rows.find((e) => e.key === 'PurchaseOrder.submitted');
    assert.ok(poSub, 'expected PurchaseOrder.submitted in purchase routing directory');
    assert.equal(poSub.youReceive, 'YES');
    assert.equal(poSub.liveRecipients, undefined);

    const poApproved = dir.rows.find((e) => e.key === 'PurchaseOrder.approved');
    assert.ok(poApproved);
    assert.equal(poApproved.youReceive, 'WHEN_REQUESTER');
  });
});

describe('HR accuracy upgrades (holidays, tenure, LOP, biometric sync)', () => {
  it('matches company holidays by plant and optional department restriction', () => {
    const p1 = oid();
    const p2 = oid();
    const dEng = oid();
    const dStore = oid();
    const plantWide = { plant: p1, departments: [] };
    const deptOnly = { plant: p1, departments: [dEng] };

    assert.equal(holidayMatchesEmployee(plantWide, { plant: p1, department: dStore }), true);
    assert.equal(holidayMatchesEmployee(plantWide, { plant: p2, department: dStore }), false);
    assert.equal(holidayMatchesEmployee(deptOnly, { plant: p1, department: dEng }), true);
    assert.equal(holidayMatchesEmployee(deptOnly, { plant: p1, department: dStore }), false);
  });

  it('counts unmarked employees as OFF on a company holiday instead of UNMARKED', () => {
    const p1 = oid();
    const d1 = oid();
    const d2 = oid();
    const emps = [
      { _id: oid(), plant: p1, department: d1, weeklyOffs: [0] },
      { _id: oid(), plant: p1, department: d2, weeklyOffs: [0] },
    ];
    // 2026-01-26 is Monday (not Sunday)
    const plantHoliday = [{ plant: p1, departments: [], day: '2026-01-26', name: 'Republic Day' }];
    const allOff = computeDashboardAttendance({ employees: emps, marks: [], today: '2026-01-26', holidays: plantHoliday });
    assert.equal(allOff.OFF, 2);
    assert.equal(allOff.UNMARKED, 0);
    assert.equal(allOff.expectedWorking, 0);

    // Department-restricted holiday only marks d1 off; d2 remains unmarked
    const deptHoliday = [{ plant: p1, departments: [d1], day: '2026-01-26', name: 'Dept Maintenance Off' }];
    const split = computeDashboardAttendance({ employees: emps, marks: [], today: '2026-01-26', holidays: deptHoliday });
    assert.equal(split.OFF, 1);
    assert.equal(split.UNMARKED, 1);
    assert.equal(split.expectedWorking, 1);
  });

  it('excludes pre-joining days and holidays from unmarked, and excludes LOP from paidDays', () => {
    const p1 = oid();
    const d1 = oid();
    const clId = oid();
    const lopId = oid();
    const lrCl = oid();
    const lrLop = oid();

    // Joined on 2026-01-05 (Monday). Days in window: Jan 1..10.
    // Jan 1..4 are before joining -> NOT unmarked.
    // Jan 6 is a plant holiday -> NOT unmarked.
    // Jan 5 PRESENT (8.5h), Jan 7 HALF_DAY (4h), Jan 8 LEAVE (CL, paid), Jan 9 LEAVE (LOP, unpaid), Jan 10 unmarked (Saturday).
    const emp = {
      _id: oid(),
      code: 'NEMR-0001',
      name: 'Ramesh Kumar',
      plant: p1,
      department: { _id: d1, name: 'Production' },
      dateOfJoining: new Date('2026-01-05T00:00:00Z'),
      weeklyOffs: [0],
    };
    const days = Array.from({ length: 10 }, (_, i) => `2026-01-${String(i + 1).padStart(2, '0')}`);
    const records = [
      { day: '2026-01-05', status: 'PRESENT', hours: 8.5 },
      { day: '2026-01-07', status: 'HALF_DAY', fraction: 0.5, hours: 4 },
      { day: '2026-01-08', status: 'LEAVE', fraction: 1, leaveRequest: lrCl, remarks: 'CL LV/2026/00001' },
      { day: '2026-01-09', status: 'LEAVE', fraction: 1, leaveRequest: lrLop, remarks: 'LOP LV/2026/00002' },
    ];
    const holidays = [{ plant: p1, departments: [], day: '2026-01-06', name: 'Plant Holiday' }];
    const row = computeMonthRow({
      employee: emp,
      records,
      days,
      holidays,
      leavePaidById: new Map([[String(clId), true], [String(lopId), false]]),
      leavePaidByCode: new Map([['CL', true], ['LOP', false]]),
      leaveRequestById: new Map([
        [String(lrCl), { _id: lrCl, type: clId, typeCode: 'CL' }],
        [String(lrLop), { _id: lrLop, type: lopId, typeCode: 'LOP' }],
      ]),
    });

    assert.equal(row.PRESENT, 1);
    assert.equal(row.HALF_DAY, 0.5);
    assert.equal(row.LEAVE, 2);
    assert.equal(row.paidLeave, 1);
    assert.equal(row.unpaidLeave, 1);
    assert.equal(row.unmarked, 1, 'only Jan 10 should be unmarked (Jan 1-4 pre-joining, Jan 6 holiday)');
    assert.equal(row.workedHours, 12.5);
    assert.equal(row.paidDays, 2.5, '1 present + 0.5 half day + 1 paid CL; LOP excluded');
  });

  it('syncs biometric punches safely without overwriting existing marks or ambiguous names', async () => {
    const p1 = oid();
    const e1 = { _id: oid(), code: 'NEMR-0001', name: 'Asha Verma', plant: p1 };
    const e2 = { _id: oid(), code: 'NEMR-0002', name: 'Unique Name', plant: p1 };
    const eDup1 = { _id: oid(), code: 'NEMR-0003', name: 'Rajesh Kumar', plant: p1 };
    const eDup2 = { _id: oid(), code: 'NEMR-0004', name: 'Rajesh Kumar', plant: p1 };

    const upserts = [];
    const fakeEmployeeModel = {
      find: () => ({ select: () => ({ lean: async () => [e1, e2, eDup1, eDup2] }) }),
    };
    const fakeAttendanceModel = {
      updateOne: async (filter, update) => {
        upserts.push({ filter, update });
        // Simulate e1 already having approved leave / existing mark -> upsertedCount 0
        const alreadyMarked = String(filter.employee) === String(e1._id);
        return { upsertedCount: alreadyMarked ? 0 : 1 };
      },
    };
    const fakeBioRegister = async () => ({
      configured: true,
      rows: [
        { code: 'NEMR-0001', name: 'Asha Verma', kind: 'PRESENT', punches: 2, firstIn: '2026-01-10T03:30:00Z', lastOut: '2026-01-10T12:00:00Z', onSiteMinutes: 510 },
        { code: 'OT-999', name: 'Unique Name', kind: 'HALF_DAY', punches: 2, firstIn: '2026-01-10T04:00:00Z', lastOut: '2026-01-10T08:00:00Z', onSiteMinutes: 240 },
        { code: 'OT-888', name: 'Rajesh Kumar', kind: 'PRESENT', punches: 1 }, // ambiguous name -> unmatched!
      ],
    });

    const out = await fillFromBiometric(
      { day: '2026-01-10' },
      { _id: oid(), name: 'HR Admin' },
      { biometricRegister: fakeBioRegister, EmployeeModel: fakeEmployeeModel, AttendanceModel: fakeAttendanceModel, auditFn: async () => {} },
    );

    assert.equal(out.configured, true);
    assert.equal(out.matched, 2);
    assert.equal(out.marked, 1);
    assert.equal(out.skippedExisting, 1);
    assert.equal(out.unmatched, 1, 'duplicate name must not be guessed');
    assert.equal(upserts.length, 2);
    const e2Insert = upserts[1].update.$setOnInsert;
    assert.equal(e2Insert.status, 'HALF_DAY');
    assert.equal(e2Insert.fraction, 0.5);
    assert.equal(e2Insert.source, 'BIOMETRIC');
    assert.equal(e2Insert.inTime, '09:30');
    assert.equal(e2Insert.outTime, '13:30');
    assert.equal(e2Insert.hours, 4);
  });
});
