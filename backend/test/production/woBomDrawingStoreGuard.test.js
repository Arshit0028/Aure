import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  matchAgainstPlantItems,
  buildBomNewItemDraft,
  attachAiWoBom,
} from '../../src/services/aiWorkOrderBom.js';
import { stockUnitKey } from '../../src/services/bomIngest.js';
import { compatible } from '../../src/services/panelChecks.js';
import { validateFile, resourceTypeFor } from '../../src/services/fileService.js';
import { attachDesign } from '../../src/services/workOrderDesign.js';
import { issueMaterial } from '../../src/services/orderWorkflow.js';
import workflowRouter from '../../src/modules/workflow/routes.js';
import productionRouter from '../../src/modules/production/routes.js';

const oid = () => new mongoose.Types.ObjectId();

const chain = (data) => ({
  select() { return this; },
  populate() { return this; },
  session() { return this; },
  sort() { return this; },
  lean: async () => data,
  then: (resolve, reject) => Promise.resolve(data).then(resolve, reject),
});

test('AI BOM matching matches specifications, Catalogue No.+Make, trailing (MAKE), and unit aliases while preserving rating safety', async () => {
  assert.equal(stockUnitKey('PCS'), 'NOS');
  assert.equal(stockUnitKey('EA'), 'NOS');
  assert.equal(stockUnitKey('MTRS'), 'MTR');
  assert.equal(stockUnitKey('KGS'), 'KG');
  assert.notEqual(stockUnitKey('SET'), stockUnitKey('NOS'));

  const items = [
    {
      _id: oid(),
      sku: 'RM-ELE-0010',
      name: 'MCB 16A 2P',
      specifications: '240V 10kA C Curve',
      catalogueMake: 'Schneider',
      catalogueNo: 'A9N18361',
      type: 'RAW',
      isProduct: false,
      uom: { _id: oid(), code: 'NOS' },
    },
    {
      _id: oid(),
      sku: 'RM-ELE-0011',
      name: 'MCB 32A 2P',
      specifications: '240V 10kA C Curve',
      catalogueMake: 'Schneider',
      catalogueNo: 'A9N18363',
      type: 'RAW',
      isProduct: false,
      uom: { _id: oid(), code: 'NOS' },
    },
    {
      _id: oid(),
      sku: 'RM-CAB-0042',
      name: 'Copper Flexible Cable 2.5 Sq.mm Red',
      specifications: '1100V FR PVC Insulated',
      catalogueMake: 'Polycab',
      catalogueNo: 'PLY-25R',
      type: 'RAW',
      isProduct: false,
      uom: { _id: oid(), code: 'MTR' },
    },
  ];

  // Specifications on Item Master make compatible() succeed when row includes voltage/kA stored in specifications
  assert.equal(compatible({ rawName: 'MCB 16A 2P 240V 10kA', rawUom: 'PCS' }, items[0]), true);
  // Rating mismatch still strictly rejected
  assert.equal(compatible({ rawName: 'MCB 16A 2P 240V 10kA', rawUom: 'PCS' }, items[1]), false);

  const matched = await matchAgainstPlantItems(
    [
      { row: 1, rawSku: 'A9N18361', rawName: 'Miniature Circuit Breaker 16A 2P', make: 'Schneider', rawUom: 'PCS', quantity: 4 },
      { row: 2, rawSku: '', rawName: 'MCB 16A 2P (Schneider)', make: 'Schneider', rawUom: 'EA', quantity: 2 },
      { row: 3, rawSku: '', rawName: 'Copper Flexible Cable 2.5 Sq.mm Red 1100V', make: 'Polycab', rawUom: 'MTRS', quantity: 50 },
      { row: 4, rawSku: '', rawName: 'MCB 63A 2P', make: 'Schneider', rawUom: 'NOS', quantity: 1 },
    ],
    { items, useAi: false },
  );

  assert.equal(matched[0].match, 'CATALOGUE_NO');
  assert.equal(String(matched[0].item._id), String(items[0]._id));

  assert.equal(matched[1].match, 'EXACT_NAME');
  assert.equal(String(matched[1].item._id), String(items[0]._id));

  assert.equal(String(matched[2].item._id), String(items[2]._id));

  // 63A must NOT falsely match 16A or 32A
  assert.equal(matched[3].match, 'UNMATCHED');
  assert.equal(matched[3].item, null);
});

test('buildBomNewItemDraft prepares ERP-standard Item Master fields without trailing (MAKE)', () => {
  const uomNos = { _id: oid(), code: 'NOS', name: 'Numbers' };
  const grpEle = { _id: oid(), code: 'ELE', name: 'Electrical Switchgear', isActive: true };
  const tax18 = { _id: oid(), code: 'GST18', name: 'GST 18%', rate: 18, isActive: true };

  const draft = buildBomNewItemDraft(
    {
      rawName: 'Contactor 25A 3P 230V Coil (Siemens)',
      make: 'Siemens',
      rawSku: '3RT2026-1AP00',
      rawUom: 'PCS',
      remarks: 'AC-3 415V 11kW',
      suggestedHsn: '8536 49 00',
      suggestedGstPct: 18,
    },
    { uoms: [uomNos], groups: [grpEle], taxes: [tax18] },
  );

  assert.equal(draft.name, 'Contactor 25A 3P 230V Coil');
  assert.equal(draft.catalogueMake, 'Siemens');
  assert.equal(draft.catalogueNo, '3RT2026-1AP00');
  assert.equal(draft.uom, String(uomNos._id));
  assert.equal(draft.materialGroup, String(grpEle._id));
  assert.equal(draft.tax, String(tax18._id));
  assert.equal(draft.hsnSac, '85364900');
  assert.equal(draft.type, 'RAW');
});

test('attachAiWoBom allows production.create users to create full ERP items, honors manualPick, and advances engineering readiness', async (t) => {
  const { WorkOrder, Item, Bom, Uom, AuditEvent } = mongoose.models;
  const uomNos = { _id: oid(), code: 'NOS', name: 'Numbers' };
  const existingItem = {
    _id: oid(),
    sku: 'RM-GEN-0001',
    name: 'DIN Rail Channel 35mm',
    type: 'RAW',
    isProduct: false,
    isActive: true,
    uom: uomNos,
  };
  const items = [existingItem];
  const wo = {
    _id: oid(),
    number: 'WO/2026/00999',
    quantity: 2,
    item: { _id: oid(), sku: 'PNL-HT-11', uom: uomNos._id },
    productionStage: 'ENGINEERING',
    engineeringStatus: 'IN_PROGRESS',
    status: 'DRAFT',
    designRevision: oid(),
    designApprovedAt: new Date(),
    pendingBom: oid(),
    components: [],
    stageHistory: [],
    save: async () => {},
  };

  t.mock.method(WorkOrder, 'findById', () => chain(wo));
  t.mock.method(Item, 'find', () => chain(items));
  t.mock.method(Item, 'exists', async () => false);
  t.mock.method(Item, 'create', async (doc) => {
    const saved = { ...doc, _id: doc._id || oid(), uom: uomNos };
    items.push(saved);
    return { ...saved, toObject: () => saved };
  });
  t.mock.method(Uom, 'find', () => chain([uomNos]));
  t.mock.method(AuditEvent, 'create', async (docs) => docs);
  t.mock.method(Bom, 'find', () => chain([]));
  t.mock.method(Bom, 'findOne', () => chain({ version: 1, number: 'BOM-PNL-1' }));
  t.mock.method(Bom, 'create', async (d) => ({ _id: oid(), ...d }));
  t.mock.method(Bom.collection, 'updateOne', async () => ({}));

  const actor = { _id: oid(), permissionSet: new Set(['production.create', 'production.approve']) };
  const out = await attachAiWoBom({
    woId: wo._id,
    autoCreateMissing: true,
    filename: 'panel-bom.xlsx',
    actor,
    components: [
      {
        item: existingItem._id,
        manualPick: true,
        rawName: 'Mounting Rail Special 1m',
        rawUom: 'SET',
        requiredQty: 4,
      },
      {
        item: null,
        createNew: true,
        rawName: 'Aux Relay 24V DC (Omron)',
        rawUom: 'PCS',
        make: 'Omron',
        rawSku: 'MY4N-GS-24DC',
        requiredQty: 6,
        newItem: {
          name: 'Aux Relay 24V DC (Omron)',
          specifications: '4CO 5A with LED indicator',
          catalogueMake: 'Omron',
          catalogueNo: 'MY4N-GS-24DC',
          uom: String(uomNos._id),
          type: 'RAW',
          hsnSac: '85364100',
        },
      },
    ],
  });

  assert.equal(out.createdItems.length, 1);
  assert.equal(out.createdItems[0].name, 'Aux Relay 24V DC');
  const createdDoc = items.find((x) => x.name === 'Aux Relay 24V DC');
  assert.equal(createdDoc.catalogueMake, 'Omron');
  assert.equal(createdDoc.catalogueNo, 'MY4N-GS-24DC');
  assert.equal(createdDoc.hsnSac, '85364100');
  assert.equal(createdDoc.specifications, '4CO 5A with LED indicator');
  assert.equal(wo.pendingBom, undefined);
  assert.equal(wo.engineeringStatus, 'READY');
  assert.equal(wo.productionStage, 'READY_FOR_PRODUCTION');
});

test('fileService accepts CAD/drawing files and routes non-raster CAD/PDF files to Cloudinary raw resource_type', () => {
  const sample = Buffer.from('AC1027-DWG-HEADER-DATA');
  assert.doesNotThrow(() => validateFile({ originalname: 'GA_Drawing.dwg', mimetype: 'image/vnd.dwg', size: sample.length, buffer: sample }));
  assert.doesNotThrow(() => validateFile({ originalname: 'Panel_3D.step', mimetype: '', size: sample.length, buffer: sample }));
  assert.doesNotThrow(() => validateFile({ originalname: 'Schematic.dxf', mimetype: 'application/acad', size: sample.length, buffer: sample }));
  assert.doesNotThrow(() => validateFile({ originalname: 'SLD.pdf', mimetype: 'application/pdf', size: sample.length, buffer: sample }));

  assert.throws(() => validateFile({ originalname: 'malware.exe', mimetype: 'application/x-msdownload', size: sample.length, buffer: sample }), /not accepted/);
  assert.throws(() => validateFile({ originalname: 'page.html', mimetype: 'text/html', size: sample.length, buffer: sample }), /not accepted/);

  // Critical Cloudinary fix: DWG/DXF must NEVER be uploaded as resource_type 'image'
  assert.equal(resourceTypeFor('image/vnd.dwg', 'GA_Drawing.dwg'), 'raw');
  assert.equal(resourceTypeFor('image/vnd.dxf', 'Panel.dxf'), 'raw');
  assert.equal(resourceTypeFor('application/pdf', 'SLD.pdf'), 'raw');
  assert.equal(resourceTypeFor('image/png', 'photo.png'), 'image');
  assert.equal(resourceTypeFor('image/jpeg', 'photo.jpg'), 'image');
});

test('workOrderDesign.attachDesign auto-approves for approvers, supersedes cleanly without dead-end reason block, and advances engineering readiness', async (t) => {
  const { WorkOrder, DesignPackage, DesignRevision, Bom, AuditEvent } = mongoose.models;
  const pkgId = oid();
  const prevRevId = oid();
  const newRevId = oid();
  const bomId = oid();

  const wo = {
    _id: oid(),
    number: 'WO/2026/01001',
    item: { _id: oid(), sku: 'TRF-500', name: '500 kVA Transformer' },
    designPackage: pkgId,
    bom: bomId,
    bomApprovedAt: new Date(),
    components: [{ item: oid(), requiredQty: 10 }],
    engineeringStatus: 'IN_PROGRESS',
    productionStage: 'ENGINEERING',
    status: 'DRAFT',
    pendingDesignRevision: prevRevId,
    stageHistory: [],
    save: async () => {},
  };
  const pkg = {
    _id: pkgId,
    code: 'DSG/TRF-500',
    currentRevision: prevRevId,
    status: 'APPROVED',
    save: async () => {},
  };
  const prevRev = {
    _id: prevRevId,
    package: pkgId,
    revisionNo: 'R1',
    sequence: 1,
    status: 'APPROVED',
    save: async () => {},
  };
  const createdRev = {
    _id: newRevId,
    package: pkgId,
    revisionNo: 'R2',
    sequence: 2,
    status: 'DRAFT',
    drawings: [],
    cadFiles: [],
    photos: [],
    save: async () => {},
  };

  t.mock.method(WorkOrder, 'findById', () => chain(wo));
  t.mock.method(DesignPackage, 'findById', async () => pkg);
  t.mock.method(DesignRevision, 'findById', async () => prevRev);
  t.mock.method(DesignRevision, 'create', async ([doc]) => [Object.assign(createdRev, doc)]);
  t.mock.method(Bom, 'exists', async () => true);
  t.mock.method(AuditEvent, 'create', async (docs) => docs);

  const out = await attachDesign({
    workOrder: wo._id,
    files: [{ file: oid(), name: 'GA_Rev2.dwg', mimeType: 'image/vnd.dwg', size: 4096 }],
    changeReason: '',
    actor: { _id: oid(), name: 'Design Head', permissionSet: new Set(['design.update', 'design.approve']) },
  });

  assert.equal(out.approved, true);
  assert.equal(out.revision.revisionNo, 'R2');
  assert.equal(out.revision.status, 'APPROVED');
  assert.equal(prevRev.status, 'SUPERSEDED');
  assert.equal(wo.designRevisionNo, 'R2');
  assert.equal(wo.pendingDesignRevision, undefined);
  assert.equal(wo.engineeringStatus, 'READY');
  assert.equal(wo.productionStage, 'READY_FOR_PRODUCTION');
});

test('Store-only material issue enforcement rejects Production-only actors at both service and route middleware layers', async (t) => {
  const { AuditEvent } = mongoose.models;
  t.mock.method(AuditEvent, 'create', async (docs) => docs);

  const productionOnlyActor = {
    _id: oid(),
    name: 'Production Manager',
    permissionSet: new Set(['production.read', 'production.create', 'production.update', 'production.post', 'production.approve']),
  };

  // 1. Service-layer defense-in-depth in orderWorkflow.issueMaterial
  await assert.rejects(
    issueMaterial({
      workOrderId: oid(),
      lines: [{ item: oid(), quantity: 1 }],
      direction: 'ISSUE',
      actor: productionOnlyActor,
    }),
    (err) => err.status === 403 && /Only Store can issue/i.test(err.message),
  );

  // 2. Workflow route middleware: POST /work-orders/:id/issue-material
  const wfLayer = workflowRouter.stack.find((l) => l.route?.path === '/work-orders/:id/issue-material' && l.route.methods.post);
  assert.ok(wfLayer, 'workflow issue-material route exists');
  const wfGuard = wfLayer.route.stack[0].handle;
  await new Promise((resolve, reject) => {
    wfGuard({ user: productionOnlyActor }, {}, (err) => {
      try {
        assert.ok(err, 'production-only user must be rejected on workflow issue-material');
        assert.equal(err.status, 403);
        resolve();
      } catch (e) { reject(e); }
    });
  });

  // Store user with inventory.post passes the guard
  const storeActor = { _id: oid(), permissionSet: new Set(['inventory.read', 'inventory.post']) };
  await new Promise((resolve, reject) => {
    wfGuard({ user: storeActor }, {}, (err) => (err ? reject(err) : resolve()));
  });

  // 3. Production router /material-issues/:id/post rejects production.post-only actors
  const miMount = productionRouter.stack.find((l) => l.name === 'router' && String(l.regexp).includes('material-issues'));
  assert.ok(miMount, '/material-issues subrouter exists');
  const miPostLayer = miMount.handle.stack.find((l) => l.route?.path === '/:id/post' && l.route.methods.post);
  assert.ok(miPostLayer, '/material-issues/:id/post route exists');
  const miPostGuard = miPostLayer.route.stack[0].handle;
  await new Promise((resolve, reject) => {
    miPostGuard({ user: productionOnlyActor }, {}, (err) => {
      try {
        assert.ok(err, 'production-only user must be rejected on /material-issues/:id/post');
        assert.equal(err.status, 403);
        resolve();
      } catch (e) { reject(e); }
    });
  });
});
