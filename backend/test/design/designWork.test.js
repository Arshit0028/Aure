import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { canWork, engineerProblem, approvalBlocker, workView, linesOf, isDesignHead } from '../../src/services/designWork.js';
import { readiness, orderLines } from '../../src/services/orderInquiry.js';
import { stateOf } from '../../src/services/designWorkbench.js';
import { designLinesFor, expandLines } from '../../src/services/shopfloors.js';

const id = () => new mongoose.Types.ObjectId();
const user = (perms, extra = {}) => ({ _id: id(), name: extra.name || 'U', isActive: true, permissionSet: new Set(perms), ...extra });

test('who may work a design record: the head always, the assigned engineer, anyone in Design before assignment', () => {
  const head = user(['design.read', 'design.update', 'design.approve']);
  const eng = user(['design.read', 'design.update'], { name: 'Asha' });
  const other = user(['design.read', 'design.update'], { name: 'Ravi' });
  const sales = user(['sales.read', 'sales.update']);
  assert.equal(canWork({}, eng).ok, true, 'unassigned: anyone in Design, as before');
  assert.equal(canWork({ engineer: eng._id, engineerName: 'Asha' }, eng).ok, true);
  const r = canWork({ engineer: eng._id, engineerName: 'Asha' }, other);
  assert.equal(r.ok, false);
  assert.match(r.reason, /assigned to Asha/);
  assert.equal(canWork({ engineer: eng._id }, head).ok, true, 'the Design Head reassigns or acts');
  assert.equal(canWork({}, sales).ok, false, 'Sales does not do design work');
  assert.equal(isDesignHead(user(['approvals.approve'])), true, 'management counts as head');
});

test('an engineer is assigned only within their division and product line', () => {
  const record = { division: 'TRANSFORMER', lines: ['LT_PANEL'] };
  const lt = user(['design.update'], { shopfloors: ['LT_PANEL'] });
  assert.equal(engineerProblem({ user: lt, divisions: ['TRANSFORMER'], record }), null);
  assert.match(engineerProblem({ user: lt, divisions: ['MEDICAL'], record }), /TRANSFORMER division/);
  const ht = user(['design.update'], { shopfloors: ['HT_PANEL'] });
  assert.match(engineerProblem({ user: ht, divisions: null, record }), /works on HT Panel, not LT Panel/);
  assert.match(engineerProblem({ user: user(['design.update']), divisions: null, record }), /works on|no shop floor/);
  assert.match(engineerProblem({ user: user(['design.read']), divisions: null, record }), /not in Design/);
  assert.match(engineerProblem({ user: { ...lt, isActive: false }, divisions: null, record }), /not an active user/);
});

test('product lines: from the products, else what Sales chose; "Other" keeps CSS and Bus Duct', () => {
  const p = (category) => ({ category, specSheet: [] });
  assert.deepEqual(linesOf({ products: [p('LV (LT) Panel'), p('LV (LT) Panel')] }), ['LT_PANEL']);
  assert.deepEqual(linesOf({ products: [], chosen: 'POWDER_COATING' }), ['POWDER_COATING']);
  assert.deepEqual(linesOf({ products: [] }), []);
  assert.deepEqual(expandLines(['OTHER']).sort(), ['BUS_DUCT', 'CSS', 'OTHER']);
  assert.deepEqual(designLinesFor(user(['design.update'])), []);
  assert.deepEqual(designLinesFor(user(['approvals.approve'], { shopfloors: ['LT_PANEL'] })), ['LT_PANEL'], 'approval alone is not global access');
  assert.deepEqual(designLinesFor(user(['design.approve'], { shopfloors: ['HT_PANEL'] })), ['HT_PANEL'], 'a line head sees their line');
});

test('customer approval: the documents decide; a waiver stands for them; new versions after approval are caught', () => {
  const doc = (docType, status, v = 1) => ({ _id: id(), docType, title: docType, version: v, approval: status ? { status } : null });
  assert.equal(approvalBlocker({}, [], 'SO-1').code, 'NO_DRAWINGS');
  assert.equal(approvalBlocker({ waived: { at: new Date() } }, [], 'SO-1'), null, 'waived by the Design Head');
  assert.equal(approvalBlocker({}, [doc('DRAWING', 'REVIEWING')], 'SO-1').code, 'NOT_SENT');
  assert.equal(approvalBlocker({ approvalStatus: 'SENT', rounds: [{ round: 1 }] }, [doc('DRAWING', 'REVIEWING')], 'SO-1').code, 'WITH_CUSTOMER');
  assert.equal(approvalBlocker({ approvalStatus: 'CHANGES_REQUESTED', rounds: [{ round: 2 }] }, [doc('GTP', 'NOT_APPROVED')], 'SO-1').code, 'CHANGES_REQUESTED');
  assert.equal(approvalBlocker({ approvalStatus: 'APPROVED' }, [doc('DRAWING', 'APPROVED'), doc('GTP', 'APPROVED')], 'SO-1'), null);
  assert.equal(approvalBlocker({ approvalStatus: 'APPROVED' }, [doc('DRAWING', 'APPROVED'), doc('DRAWING', 'REVIEWING', 2)], 'SO-1').code, 'NEW_VERSION');
  assert.equal(approvalBlocker({}, [doc('DRAWING', 'APPROVED'), doc('DATASHEET', 'REVIEWING')], 'SO-1'), null, 'drawings and GTP decide; a datasheet does not hold the freeze');
});

test('the design-work view: overdue only while not approved; no stray ids', () => {
  const past = new Date(Date.now() - 3 * 864e5);
  const v = workView({ engineer: id(), engineerName: 'Asha', dueDate: past, approvalStatus: 'SENT', rounds: [{ round: 1, documents: [], decision: null }] });
  assert.equal(v.overdue, true);
  assert.equal(v.engineer.name, 'Asha');
  assert.equal(v.rounds.length, 1);
  assert.equal(workView({ dueDate: past, approvalStatus: 'APPROVED' }).overdue, false);
  assert.equal(workView(null).approvalStatus, 'NONE');
});

const line = (extra = {}) => ({ _id: id(), description: '630 kVA transformer', quantity: 2, product: id(), bom: id(), bomCode: 'BOM/1', bomVersion: 1, approvedPrice: 500000, minimumPrice: 450000, costingStatus: 'COSTED', costingRequest: id(), ...extra });
const inquiry = (extra = {}) => ({ number: 'INQ/1', status: 'APPROVED', customer: id(), lines: [line()], ...extra });

test('conversion readiness: approved design, customer, product, BOM or reason, approved price', () => {
  assert.deepEqual(readiness(inquiry()), []);
  assert.equal(readiness(inquiry({ status: 'IN_DESIGN' }))[0].code, 'NOT_APPROVED');
  assert.ok(readiness(inquiry({ customer: null })).some((b) => b.code === 'NO_CUSTOMER'));
  assert.ok(readiness(inquiry({ lines: [line({ product: null })] })).some((b) => b.code === 'NO_PRODUCT'));
  assert.ok(readiness(inquiry({ lines: [line({ bom: null })] })).some((b) => b.code === 'NO_BOM'));
  assert.deepEqual(readiness(inquiry({ lines: [line({ bom: null, noBomReason: 'Bought out' })] })), []);
  assert.ok(readiness(inquiry({ lines: [line({ approvedPrice: null })] })).some((b) => b.code === 'NO_PRICE'));
  const l = line(); const other = id();
  assert.ok(readiness(inquiry({ lines: [{ ...l, costingBom: other }] })).some((b) => b.code === 'COSTED_ON_OTHER_BOM'));
  const bomStatus = new Map([[String(l.bom), 'DRAFT']]);
  assert.ok(readiness(inquiry({ lines: [l] }), { bomStatus }).some((b) => b.code === 'BOM_NOT_APPROVED'));
  assert.ok(readiness(inquiry(), { approvalBlocker: { code: 'WITH_CUSTOMER', message: 'x' } }).some((b) => b.code === 'WITH_CUSTOMER'));
  assert.equal(readiness(inquiry({ status: 'CONVERTED' }))[0].code, 'CLOSED');
  /* Management's direct forward needs only a customer and the products. */
  assert.deepEqual(readiness(inquiry({ status: 'IN_DESIGN', lines: [line({ bom: null, approvedPrice: null })] }), { direct: true, approvalBlocker: { code: 'NOT_SENT', message: 'x' } }), []);
});

test('order lines: the approved price by default, never below the costing floor, costing reference kept', () => {
  const inq = inquiry();
  const ok = orderLines(inq);
  assert.equal(ok.problems.length, 0);
  assert.equal(ok.lines[0].rate, 500000);
  assert.equal(String(ok.lines[0].costingRequest), String(inq.lines[0].costingRequest));
  assert.equal(String(ok.lines[0].bom), String(inq.lines[0].bom));
  assert.equal(String(ok.lines[0].inquiryLine), String(inq.lines[0]._id));
  const low = orderLines(inq, [{ lineId: inq.lines[0]._id, rate: 440000 }]);
  assert.match(low.problems[0], /below the floor/);
  const disc = orderLines(inq, [{ lineId: inq.lines[0]._id, rate: 500000, discountPercent: 15 }]);
  assert.match(disc.problems[0], /below the floor/, 'the discount counts against the floor');
  const direct = orderLines(inquiry({ lines: [line({ approvedPrice: null, minimumPrice: null, costingStatus: null })] }), [], { direct: true });
  assert.match(direct.problems[0], /give the rate/);
  const directRated = orderLines(inquiry({ lines: [line({ approvedPrice: null, minimumPrice: null, costingStatus: 'IN_PROGRESS' })] }), [{ lineId: null }], { direct: true });
  assert.equal(directRated.lines[0].costingRequest, undefined, 'an unsent costing is not cited on the order');
});

test('workbench flags: unassigned, not started, with the customer, overdue only while open', () => {
  const now = Date.now();
  assert.equal(stateOf({ kind: 'inquiry', status: 'WITH_DESIGN' }, now).unassigned, true);
  assert.equal(stateOf({ kind: 'order', step: 'REVIEW', engineer: { _id: 1 } }, now).notStarted, true);
  assert.equal(stateOf({ kind: 'order', step: 'DRAWINGS', engineer: { _id: 1 }, startedAt: new Date(), approvalStatus: 'SENT' }, now).withCustomer, true);
  assert.equal(stateOf({ kind: 'order', step: 'REVIEW', dueDate: new Date(now - 864e5) }, now).overdue, true);
  assert.equal(stateOf({ kind: 'order', step: 'DONE', dueDate: new Date(now - 864e5) }, now).overdue, false);
  assert.equal(stateOf({ kind: 'inquiry', status: 'APPROVED', dueDate: new Date(now - 864e5) }, now).overdue, false);
  assert.equal(stateOf({ kind: 'order', step: 'BOM', dueDate: new Date(now + 2 * 864e5) }, now).dueSoon, true);
});

test('an order management forwarded straight to Production is not waiting on Design', async () => {
  const { designStepOf } = await import('../../src/services/o2c/queues.js');
  const derived = { enforced: true, current: { code: 'O2C-201' }, stages: [{ code: 'O2C-201', status: 'IN_PROGRESS' }] };
  const lc = { designHandover: { at: new Date(), acknowledgedAt: new Date() }, productionHandover: { at: new Date() }, directForward: { at: new Date(), reason: 'Design team on leave' } };
  assert.equal(designStepOf(derived, lc), 'DONE');
  assert.equal(designStepOf(derived, { ...lc, directForward: undefined }), 'REVIEW', 'an ordinary order at technical review stays with Design');
});
