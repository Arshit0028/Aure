import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE_TEMPLATES, ROLE_META, ROLE_HIERARCHY, expand } from '../../src/utils/permissions.js';
import { allowedPoints } from '../../src/modules/projects/boqRequisitions.js';
import {
  NATIONAL_MANUFACTURING_FLOW,
  SS_GRADES,
  CLEANROOM_CLASSES,
  HEPA_GRADES,
  buildDefaultPreSteps,
  buildDefaultProdSteps,
  computeSopMetrics,
} from '../../src/models/nationalOrderSop.js';

const oid = (n) => String(n).padStart(24, '0');

test('National Project role hierarchy defines PROJECT_SUPERVISOR -> PROJECT_MANAGER -> PROJECT_APPROVER with clean SoD', () => {
  assert.ok(Array.isArray(ROLE_TEMPLATES.PROJECT_SUPERVISOR));
  assert.ok(Array.isArray(ROLE_TEMPLATES.PROJECT_MANAGER));

  const supPerms = expand(ROLE_TEMPLATES.PROJECT_SUPERVISOR);
  assert.equal(supPerms.has('projects.read'), true);
  assert.equal(supPerms.has('projects.create'), true);
  assert.equal(supPerms.has('projects.update'), true);
  assert.equal(supPerms.has('projects.approve'), false, 'Supervisor must not self-approve project requests');

  const mgrPerms = expand(ROLE_TEMPLATES.PROJECT_MANAGER);
  assert.equal(mgrPerms.has('projects.read'), true);
  assert.equal(mgrPerms.has('projects.create'), true);
  assert.equal(mgrPerms.has('projects.update'), true);
  assert.equal(mgrPerms.has('projects.approve'), true);
  assert.equal(mgrPerms.has('projects.import'), true);

  assert.equal(ROLE_META.PROJECT_SUPERVISOR.reportsTo, 'PROJECT_MANAGER');
  assert.equal(ROLE_META.PROJECT_SUPERVISOR.level, 1);
  assert.equal(ROLE_META.PROJECT_MANAGER.reportsTo, 'PROJECT_APPROVER');
  assert.equal(ROLE_META.PROJECT_MANAGER.level, 2);
  assert.ok(ROLE_META.PROJECT_MANAGER.oversees.includes('PROJECT_SUPERVISOR'));
  assert.ok(ROLE_HIERARCHY.nationalProjects.some((r) => r.code === 'PROJECT_SUPERVISOR'));
  assert.ok(ROLE_HIERARCHY.nationalProjects.some((r) => r.code === 'PROJECT_MANAGER'));
});

test('National projects.create users, PROJECT_SUPERVISOR, and PROJECT_MANAGER can raise BOQ requisitions without separate Store create grant', () => {
  const points = [
    { _id: oid(1), manager: oid(101), code: '1.1', kind: 'WORK', item: oid(11) },
    { _id: oid(2), manager: oid(102), code: '1.2', kind: 'MATERIAL', item: oid(12) },
  ];
  const project = { manager: oid(50), createdBy: oid(50), points };

  // User with projects.create + projects.read (no inventory.create, like National Purchase + Projects user)
  const creatorActor = {
    _id: oid(200),
    roleCodes: ['PURCHASE', 'PURCHASE_MANAGER'],
    permissionSet: new Set(['projects.read', 'projects.create', 'projects.update', 'purchase.read']),
  };
  assert.deepEqual(allowedPoints(project, creatorActor), points);

  // PROJECT_SUPERVISOR assigned to point 1.1 sees their assigned point
  const assignedSupervisor = {
    _id: oid(101),
    roleCodes: ['PROJECT_SUPERVISOR'],
    permissionSet: expand(ROLE_TEMPLATES.PROJECT_SUPERVISOR),
  };
  assert.deepEqual(allowedPoints(project, assignedSupervisor), [points[0]]);

  // PROJECT_SUPERVISOR with no point-level restriction on a fresh project can raise BOQ requisitions
  const generalSupervisor = {
    _id: oid(199),
    roleCodes: ['PROJECT_SUPERVISOR'],
    permissionSet: expand(ROLE_TEMPLATES.PROJECT_SUPERVISOR),
  };
  assert.deepEqual(allowedPoints(project, generalSupervisor), points);

  // PROJECT_MANAGER oversees all points even on projects created by another admin
  const projectManager = {
    _id: oid(300),
    roleCodes: ['PROJECT_MANAGER'],
    permissionSet: expand(ROLE_TEMPLATES.PROJECT_MANAGER),
  };
  assert.deepEqual(allowedPoints(project, projectManager), points);

  // Read-only PROJECT_VIEWER stays blocked
  const viewer = {
    _id: oid(400),
    roleCodes: ['PROJECT_VIEWER'],
    permissionSet: new Set(['projects.read']),
  };
  assert.deepEqual(allowedPoints(project, viewer), []);
});

test('SS Material & Clean Room manufacturing SOP tracks 8-department flow, SS passivation/roughness, and Clean Room ISO/DQ/IQ/OQ validation metrics', () => {
  assert.equal(NATIONAL_MANUFACTURING_FLOW.length, 8);
  assert.deepEqual(
    NATIONAL_MANUFACTURING_FLOW.map((s) => s.key),
    ['sales', 'design', 'bom', 'store', 'purchase', 'production', 'quality', 'dispatch'],
  );
  assert.ok(SS_GRADES.includes('SS 304'));
  assert.ok(SS_GRADES.includes('SS 316L (Pharma)'));
  assert.ok(CLEANROOM_CLASSES.some((c) => c.includes('ISO Class 5')));
  assert.ok(HEPA_GRADES.some((h) => h.includes('H14')));

  const baseSop = {
    preSteps: buildDefaultPreSteps(),
    prodSteps: buildDefaultProdSteps(),
    materialAvailability: 'AVAILABLE',
    ssSpec: {
      grade: 'SS 316L (Pharma)',
      gaugeSwg: '16 SWG (1.6mm)',
      finish: 'Pharma Mirror (#8 · Ra <= 0.4µm)',
      passivationDone: true,
      dimensionalCheckPassed: true,
    },
    cleanRoomSpec: {
      isoClass: 'ISO Class 5 (Class 100 / GMP A)',
      hepaFilterGrade: 'H14 Mini-Pleat (99.995% @ 0.3µm)',
      hepaSerialNo: 'HEPA-H14-2026-009',
      airVelocityMs: '0.45 m/s',
      dopPaoLeakPct: '0.001%',
      particleCountPassed: true,
      validationPack: { dq: true, iq: true, oq: true, pq: false, calibrationCerts: true },
    },
    qcSignoffs: {
      marketing: { signed: true },
      designer: { signed: true },
      customer: { signed: true },
      supervisor: { signed: true },
    },
    dispatchGate: {
      advancePaymentVerified: true,
      againstPiPaymentVerified: true,
      packingListNo: 'PL-NILS-2026-011',
    },
  };

  const metrics = computeSopMetrics(baseSop);
  assert.equal(metrics.ssChecksDone, 5);
  assert.equal(metrics.ssChecksTotal, 5);
  assert.equal(metrics.ssQcReady, true);
  assert.equal(metrics.cleanRoomChecksDone, 8);
  assert.equal(metrics.cleanRoomChecksTotal, 8);
  assert.equal(metrics.cleanRoomValidationPct, 100);
  assert.equal(metrics.qcAllSigned, true);
  assert.equal(metrics.dispatchReady, true);
});
