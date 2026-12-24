import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { normalizeRows } from '../../src/modules/projects/policy.js';
import { normalizeMaterialSuggestions, rawMaterialSku, suggestRawMaterials } from '../../src/modules/projects/aiMaterials.js';
import { renderNationalHandoverEmail, nationalMailStatus } from '../../src/modules/projects/automation.js';
import { projectNotificationCondition } from '../../src/services/notifications/recordAccess.js';
import { explicitCatalogueFloor } from '../../src/tenancy/shopfloorPolicy.js';
import { createEquipmentProduct } from '../../src/modules/projects/portalSummary.js';

import { AuditEvent } from '../../src/models/index.js';

const PLANT = new mongoose.Types.ObjectId();
const OTHER_PLANT = new mongoose.Types.ObjectId();
const ACTOR = { _id: new mongoose.Types.ObjectId(), name: 'Test Engineer', permissionSet: new Set(['projects.update', 'sales.create']) };

function fakeChain(result) {
  const chain = {
    select() { return chain; },
    populate() { return chain; },
    sort() { return chain; },
    limit() { return chain; },
    session() { return chain; },
    lean() { return Promise.resolve(result); },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return chain;
}

test('policy.normalizeRows preserves valid executionMode values and leaves omitted mode undefined', () => {
  const rows = normalizeRows([
    { point: '1.1', description: 'Civil excavation work', kind: 'WORK', uom: 'CUM', quantity: '10', rate: '250', executionMode: 'IN_HOUSE' },
    { point: '1.2', description: 'Supply and testing of 11kV VCB panel', kind: 'PRODUCT', uom: 'NOS', quantity: '2', rate: '125000', executionMode: 'SUBCONTRACT' },
    { point: '1.3', description: 'Cable laying and termination', kind: 'WORK', uom: 'MTR', quantity: '150', rate: '95', executionMode: 'MIXED' },
    { point: '1.4', description: 'Default mode work', kind: 'WORK', uom: 'NOS', quantity: '5', rate: '100' },
  ]);
  assert.deepEqual(rows.map(r => r.executionMode), ['IN_HOUSE', 'SUBCONTRACT', 'MIXED', undefined]);
  assert.throws(() => normalizeRows([
    { point: '1.5', description: 'Bad mode', kind: 'WORK', uom: 'NOS', quantity: '1', rate: '10', executionMode: 'OUTSOURCE_X' },
  ]), /execution mode/i);
});

test('normalizeMaterialSuggestions matches National Store SKUs and generates deterministic RAW SKUs', () => {
  const cementId = new mongoose.Types.ObjectId();
  const storeItems = [
    { _id: cementId, sku: 'NILS-RM-OPC43', name: 'OPC 43 Grade Cement', uom: { code: 'BAG' } },
  ];
  const requestedPoints = [
    { _id: new mongoose.Types.ObjectId(), code: 'P-1', description: 'PCC 1:2:4 foundation concrete', uom: 'CUM', quantity: 10 },
    { _id: new mongoose.Types.ObjectId(), code: 'P-2', description: 'Turnkey relay testing', uom: 'LOT', quantity: 1 },
  ];
  const parsed = {
    points: [
      {
        code: 'P-1',
        recommendedMode: 'IN_HOUSE',
        modeReason: 'Standard civil concrete done by site team',
        materials: [
          { name: 'OPC 43 Grade Cement', uom: 'BAG', quantity: 64.5, matchedSku: 'NILS-RM-OPC43', basis: '6.45 bags per CUM' },
          { name: 'Coarse River Sand', uom: 'CUM', quantity: 4.5, matchedSku: null, basis: '0.45 CUM per CUM' },
          { name: 'Coarse River Sand', uom: 'CUM', quantity: 4.5, matchedSku: null, basis: 'duplicate ignored' },
        ],
      },
      {
        code: 'P-2',
        recommendedMode: 'SUBCONTRACT',
        modeReason: 'Specialized testing agency',
        materials: [],
      },
    ],
  };

  const out = normalizeMaterialSuggestions(parsed, requestedPoints, storeItems);
  assert.equal(out.length, 2);
  assert.equal(out[0].recommendedMode, 'IN_HOUSE');
  assert.equal(out[0].materials.length, 2);
  assert.equal(out[0].materials[0].isExisting, true);
  assert.equal(out[0].materials[0].itemId, String(cementId));
  assert.equal(out[0].materials[0].sku, 'NILS-RM-OPC43');
  assert.equal(out[0].materials[1].isExisting, false);
  assert.equal(out[0].materials[1].sku, rawMaterialSku('Coarse River Sand', 'CUM'));
  assert.equal(out[1].recommendedMode, 'SUBCONTRACT');
  assert.deepEqual(out[1].materials, []);
});

test('suggestRawMaterials falls back gracefully without GROQ_API_KEY and works with mocked Groq response', async () => {
  const prevKey = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    const off = await suggestRawMaterials({
      plant: PLANT,
      points: [{ code: '1', description: 'Excavation', uom: 'CUM', quantity: 5 }],
    });
    assert.equal(off.available, false);
    assert.match(off.reason, /GROQ_API_KEY/);

    process.env.GROQ_API_KEY = 'test-groq-key';
    const origModel = mongoose.model;
    mongoose.model = name => {
      if (name === 'Item') return { find: () => fakeChain([]) };
      return origModel.call(mongoose, name);
    };
    try {
      const mockFetch = async () => ({
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  points: [{
                    code: '1',
                    recommendedMode: 'MIXED',
                    modeReason: 'In-house trenching + vendor cable jointing',
                    materials: [{ name: 'GI Earthing Strip 50x6mm', uom: 'MTR', quantity: 40, matchedSku: null, basis: 'BOQ 40 MTR' }],
                  }],
                }),
              },
            }],
          };
        },
      });
      const res = await suggestRawMaterials({
        plant: PLANT,
        points: [{ code: '1', description: 'Earthing strip laying', uom: 'MTR', quantity: 40 }],
        fetchImpl: mockFetch,
      });
      assert.equal(res.available, true);
      assert.equal(res.analyzedPoints, 1);
      assert.equal(res.suggestions[0].recommendedMode, 'MIXED');
      assert.equal(res.suggestions[0].materials[0].name, 'GI Earthing Strip 50x6mm');
    } finally {
      mongoose.model = origModel;
    }
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
  }
});

test('renderNationalHandoverEmail escapes HTML and nationalMailStatus detects NATIONAL_SMTP isolation', async () => {
  const html = renderNationalHandoverEmail({
    kicker: 'Procurement Handover',
    title: 'Subcontract <Point 4.2>',
    summary: 'Raise vendor PO for testing & commissioning.',
    facts: [['Project', 'NIL-PRJ-1'], ['Amount', '₹1,25,000.00']],
    nextStep: 'Open Purchase orders tab',
    linkPath: '/projects/123',
    actorName: 'Aarav',
  });
  assert.match(html, /National Enterprises/);
  assert.match(html, /Subcontract &lt;Point 4\.2&gt;/);
  assert.match(html, /Open in National Portal/);
  assert.doesNotMatch(html, /NEMR/i);

  const prevHost = process.env.NATIONAL_SMTP_HOST;
  const prevUser = process.env.NATIONAL_SMTP_USER;
  const prevPass = process.env.NATIONAL_SMTP_PASS;
  try {
    delete process.env.NATIONAL_SMTP_HOST;
    delete process.env.NATIONAL_SMTP_USER;
    delete process.env.NATIONAL_SMTP_PASS;
    const inApp = await nationalMailStatus(null, PLANT);
    assert.equal(inApp.ready, false);
    assert.equal(inApp.mode, 'IN_APP_ONLY');

    process.env.NATIONAL_SMTP_HOST = 'smtp.example.test';
    process.env.NATIONAL_SMTP_USER = 'erp@nationalgroupinc.com';
    process.env.NATIONAL_SMTP_PASS = 'secret';
    const smtp = await nationalMailStatus(null, PLANT);
    assert.equal(smtp.ready, true);
    assert.equal(smtp.mode, 'NATIONAL_SMTP');
    assert.equal(smtp.from, 'erp@nationalgroupinc.com');
  } finally {
    if (prevHost === undefined) delete process.env.NATIONAL_SMTP_HOST; else process.env.NATIONAL_SMTP_HOST = prevHost;
    if (prevUser === undefined) delete process.env.NATIONAL_SMTP_USER; else process.env.NATIONAL_SMTP_USER = prevUser;
    if (prevPass === undefined) delete process.env.NATIONAL_SMTP_PASS; else process.env.NATIONAL_SMTP_PASS = prevPass;
  }
});

test('projectNotificationCondition excludes both PROJECT_BG_EXPIRY and NationalProject outside National plant scope', async () => {
  const cond = await projectNotificationCondition(ACTOR._id);
  assert.deepEqual(cond, {
    $and: [
      { type: { $ne: 'PROJECT_BG_EXPIRY' } },
      { entityType: { $ne: 'NationalProject' } },
    ],
  });
});

test('createEquipmentProduct creates active SS/Clean Room FG item routed to CLEAN_ROOM shopfloor', async () => {
  const created = { items: [], uoms: [], taxes: [] };
  const origModel = mongoose.model;
  const origAuditCreate = AuditEvent.create;
  AuditEvent.create = async () => [{}];
  mongoose.model = name => {
    if (name === 'Uom') {
      return {
        findOne: () => fakeChain(null),
        create: async docs => docs.map(d => { const doc = { _id: new mongoose.Types.ObjectId(), ...d }; created.uoms.push(doc); return doc; }),
      };
    }
    if (name === 'Tax') {
      return {
        findOne: () => fakeChain(null),
        create: async docs => docs.map(d => { const doc = { _id: new mongoose.Types.ObjectId(), ...d }; created.taxes.push(doc); return doc; }),
      };
    }
    if (name === 'Item') {
      return {
        collection: { findOne: async () => null },
        create: async docs => docs.map(d => { const doc = { _id: new mongoose.Types.ObjectId(), ...d }; created.items.push(doc); return doc; }),
      };
    }
    return origModel.call(mongoose, name);
  };
  try {
    const product = await createEquipmentProduct({
      plant: PLANT,
      body: {
        name: 'Dynamic Pass Box SS 304',
        division: 'CLEAN_ROOM',
        hsnSac: '84213920',
        uom: 'NOS',
        gstRate: '18',
        sellingPrice: '145000',
        materialGrade: 'SS 304',
        cleanClass: 'ISO Class 5',
      },
      actor: ACTOR,
      session: null,
    });
    assert.equal(product.division, 'CLEAN_ROOM');
    assert.equal(product.category, 'Clean Room');
    assert.match(product.sku, /^NILS-CR-/);
    assert.equal(created.items.length, 1);
    assert.equal(created.uoms.length, 1);
    assert.equal(created.taxes.length, 1);
    assert.equal(explicitCatalogueFloor(created.items[0], { national: PLANT }), 'CLEAN_ROOM');
    // Verify it is NOT classified for NEMR plant when owned by National
    assert.equal(explicitCatalogueFloor(created.items[0], { nemr: OTHER_PLANT }), null);
  } finally {
    mongoose.model = origModel;
    AuditEvent.create = origAuditCreate;
  }
});
