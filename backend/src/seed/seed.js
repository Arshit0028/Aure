import mongoose from 'mongoose';
import argon2 from 'argon2';
import dayjs from 'dayjs';
import { connectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { ROLE_TEMPLATES } from '../utils/permissions.js';
import {
  Plant, Department, Role, User, Warehouse, Bin, WorkCenter, Uom, Tax,
  FiscalPeriod, ApprovalPolicy, Account, CostCenter, Item, Customer, Supplier,
  Machine, Shift, DowntimeReason, Bom, InspectionPlan, NumberSeries
} from '../models/index.js';
import { nextNumber } from '../services/numberSeries.js';
import { postMovementLine } from '../services/stockService.js';
import { StockMovement } from '../models/index.js';

const RESET = process.argv.includes('--reset');

async function wipe() {
  const names = Object.keys(mongoose.models);
  for (const n of names) await mongoose.models[n].deleteMany({});
  logger.info(`cleared ${names.length} collections`);
}

async function seed() {
  await connectDb();
  if (RESET) await wipe();

  /* ------------------------------- Organisation ------------------------------- */

  const plant = await Plant.findOneAndUpdate(
    { code: 'PLANT1' },
    { code: 'PLANT1', name: 'Baddi Works', legalName: 'Factory ERP Manufacturing Pvt Ltd', gstin: '02ABCDE1234F1Z5', city: 'Baddi', state: 'Himachal Pradesh', isDefault: true },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const departments = {};
  for (const [code, name] of [
    ['PROD', 'Production'], ['STORE', 'Stores'], ['QC', 'Quality'], ['ENG', 'Design Engineering'],
    ['ACC', 'Accounts'], ['SALES', 'Sales'], ['PUR', 'Purchase'], ['MAINT', 'Maintenance'], ['MGMT', 'Management']
  ]) {
    departments[code] = await Department.findOneAndUpdate({ code }, { code, name, tenant: plant._id }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  const roles = {};
  /*
   * Roles are created from the templates and then left alone.
   *
   * This used to pass `permissions` in the update half of the upsert, which
   * replaces the array wholesale — so every `npm run seed` silently destroyed
   * whatever an administrator had configured on the Roles screen, and the plant
   * found out when somebody's approve button stopped working. That is the reason
   * extendRoles.js and restoreRoles.js exist: they were repairing damage the seed
   * did on the previous run.
   *
   * `$setOnInsert` makes the seed idempotent in the way a seed is supposed to be
   * — it establishes a baseline for a role that does not exist yet, and is a
   * no-op for one that does. When the templates themselves genuinely change and
   * you want that pushed out, run it deliberately:
   *
   *   node src/seed/seed.js --sync-roles
   *
   * which is the old behaviour, named, and with a line in the log saying whose
   * customisation it just overwrote.
   */
  const syncRoles = process.argv.includes('--sync-roles');

  for (const [code, permissions] of Object.entries(ROLE_TEMPLATES)) {
    const name = code.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    const existing = await Role.findOne({ code }).lean();

    if (existing && syncRoles) {
      const before = existing.permissions || [];
      const removed = before.filter((p) => !permissions.includes(p));
      if (removed.length) {
        console.warn(`  [seed] ${code}: --sync-roles is removing ${removed.length} permission(s) added outside the template: ${removed.join(', ')}`);
      }
      roles[code] = await Role.findOneAndUpdate({ code }, { name, permissions, isSystem: true }, { new: true });
    } else {
      roles[code] = await Role.findOneAndUpdate(
        { code },
        { $setOnInsert: { code, name, permissions, isSystem: true } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }
  }

  const password = await argon2.hash(env.seed.adminPassword);
  const people = [
    ['Admin User', env.seed.adminEmail, ['ADMIN'], 'MGMT'],
    ['Priya Menon', 'management@factory.local', ['MANAGEMENT'], 'MGMT'],
    ['Rahul Sharma', 'sales@factory.local', ['SALES'], 'SALES'],
    ['Anita Desai', 'purchase@factory.local', ['PURCHASE'], 'PUR'],
    ['Vikram Singh', 'store@factory.local', ['STORE'], 'STORE'],
    ['Meera Iyer', 'accounts@factory.local', ['ACCOUNTS'], 'ACC'],
    ['Suresh Patel', 'planner@factory.local', ['PRODUCTION_PLANNER'], 'PROD'],
    ['Ramesh Kumar', 'operator@factory.local', ['PRODUCTION_OPERATOR'], 'PROD'],
    ['Kavita Rao', 'quality@factory.local', ['QUALITY'], 'QC'],
    ['Arjun Nair', 'design@factory.local', ['DESIGN_ENGINEERING'], 'ENG'],
    ['Deepak Joshi', 'maintenance@factory.local', ['MAINTENANCE'], 'MAINT'],
    ['Sunita Verma', 'dispatch@factory.local', ['DISPATCH'], 'STORE']
  ];

  const users = {};
  for (const [name, email, roleCodes, dept] of people) {
    users[email] = await User.findOneAndUpdate(
      { email },
      {
        name, email, passwordHash: password,
        roles: roleCodes.map((c) => roles[c]._id),
        department: departments[dept]._id,
        plants: [plant._id],
        mustChangePassword: false
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }
  const admin = users[env.seed.adminEmail];

  /* --------------------------------- Masters ---------------------------------- */

  const uoms = {};
  for (const [code, name, decimals] of [['NOS', 'Numbers', 0], ['KG', 'Kilogram', 3], ['MTR', 'Metre', 2], ['LTR', 'Litre', 2], ['SET', 'Set', 0], ['HR', 'Hour', 2]]) {
    uoms[code] = await Uom.findOneAndUpdate({ code }, { code, name, decimals }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  const taxes = {};
  for (const [code, name, rate] of [['GST18', 'GST 18%', 18], ['GST12', 'GST 12%', 12], ['GST5', 'GST 5%', 5], ['NIL', 'Exempt', 0]]) {
    taxes[code] = await Tax.findOneAndUpdate({ code }, { code, name, rate, type: rate ? 'GST' : 'NONE' }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  const warehouses = {};
  for (const [code, name, type] of [['RM', 'Raw material store', 'RAW'], ['WIP', 'Work in progress', 'WIP'], ['FG', 'Finished goods', 'FG'], ['QUAR', 'Quarantine', 'QUARANTINE'], ['SCRAP', 'Scrap yard', 'SCRAP']]) {
    warehouses[code] = await Warehouse.findOneAndUpdate({ code }, { code, name, type, plant: plant._id, isDefault: code === 'RM' }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }
  for (const code of ['A-01', 'A-02', 'B-01']) {
    await Bin.findOneAndUpdate({ code, warehouse: warehouses.RM._id }, { code, warehouse: warehouses.RM._id, aisle: code.split('-')[0] }, { upsert: true, setDefaultsOnInsert: true });
  }

  const workCenters = {};
  for (const [code, name, hours, cost] of [['CUT', 'Cutting', 16, 450], ['WELD', 'Welding', 16, 620], ['MACH', 'Machining', 24, 800], ['ASSY', 'Assembly', 8, 380], ['PAINT', 'Paint shop', 8, 300]]) {
    workCenters[code] = await WorkCenter.findOneAndUpdate({ code }, { code, name, plant: plant._id, department: departments.PROD._id, capacityHoursPerDay: hours, costPerHour: cost }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  for (const [code, name, wc, rate] of [
    ['LC-01', 'Laser cutter 3kW', 'CUT', 900], ['MIG-01', 'MIG welder', 'WELD', 520],
    ['VMC-01', 'Vertical machining centre', 'MACH', 1400], ['VMC-02', 'Vertical machining centre 2', 'MACH', 1400],
    ['ASY-01', 'Assembly bay 1', 'ASSY', 350], ['PB-01', 'Powder coating booth', 'PAINT', 400]
  ]) {
    await Machine.findOneAndUpdate({ code }, {
      code, name, workCenter: workCenters[wc]._id, plant: plant._id,
      status: 'IDLE', hourlyRate: rate, installedOn: dayjs().subtract(3, 'year').toDate(),
      nextMaintenanceAt: dayjs().add(14, 'day').toDate()
    }, { upsert: true, setDefaultsOnInsert: true });
  }

  for (const [code, name, start, end] of [['A', 'Shift A', '06:00', '14:00'], ['B', 'Shift B', '14:00', '22:00'], ['C', 'Shift C', '22:00', '06:00']]) {
    await Shift.findOneAndUpdate({ code }, { code, name, startTime: start, endTime: end }, { upsert: true, setDefaultsOnInsert: true });
  }

  for (const [code, label, category] of [
    ['MECH', 'Mechanical failure', 'MACHINE'], ['NOMAT', 'Material not available', 'MATERIAL'],
    ['SETUP', 'Setup / changeover', 'METHOD'], ['POWER', 'Power outage', 'OTHER'],
    ['QUAL', 'Quality hold', 'QUALITY'], ['MANP', 'Operator unavailable', 'MANPOWER']
  ]) {
    await DowntimeReason.findOneAndUpdate({ code }, { code, label, category }, { upsert: true, setDefaultsOnInsert: true });
  }

  /* ---------------------------- Chart of accounts ----------------------------- */

  const accountDefs = [
    ['1000', 'Cash and bank', 'ASSET', { isBank: true }],
    ['1200', 'Trade receivables', 'ASSET', {}],
    ['1300', 'Inventory', 'ASSET', {}],
    ['1400', 'Input tax credit', 'ASSET', { taxTag: 'GST_INPUT' }],
    ['1500', 'Plant and machinery', 'ASSET', {}],
    ['2000', 'Trade payables', 'LIABILITY', {}],
    ['2200', 'Output tax payable', 'LIABILITY', { taxTag: 'GST_OUTPUT' }],
    ['2400', 'TDS payable', 'LIABILITY', { taxTag: 'TDS' }],
    ['3000', 'Share capital', 'EQUITY', {}],
    ['3100', 'Retained earnings', 'EQUITY', {}],
    ['4000', 'Sales revenue', 'INCOME', {}],
    ['4100', 'Scrap sales', 'INCOME', {}],
    ['5000', 'Cost of materials consumed', 'EXPENSE', {}],
    ['5100', 'Direct labour', 'EXPENSE', {}],
    ['5200', 'Factory overheads', 'EXPENSE', {}],
    ['5300', 'Maintenance expense', 'EXPENSE', {}],
    ['5400', 'Freight outward', 'EXPENSE', {}],
    ['5500', 'Administrative expense', 'EXPENSE', {}]
  ];
  const accounts = {};
  for (const [code, name, type, extra] of accountDefs) {
    accounts[code] = await Account.findOneAndUpdate({ code }, { code, name, type, ...extra }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  for (const [code, name, dept] of [['CC-PROD', 'Production', 'PROD'], ['CC-MAINT', 'Maintenance', 'MAINT'], ['CC-ADMIN', 'Administration', 'MGMT']]) {
    await CostCenter.findOneAndUpdate({ code }, { code, name, department: departments[dept]._id }, { upsert: true, setDefaultsOnInsert: true });
  }

  const fyStart = dayjs().month(3).date(1).startOf('day');
  const start = dayjs().month() < 3 ? fyStart.subtract(1, 'year') : fyStart;
  await FiscalPeriod.findOneAndUpdate(
    { name: `FY ${start.format('YYYY')}-${start.add(1, 'year').format('YY')}` },
    { name: `FY ${start.format('YYYY')}-${start.add(1, 'year').format('YY')}`, startDate: start.toDate(), endDate: start.add(1, 'year').subtract(1, 'day').toDate(), isLocked: false },
    { upsert: true, setDefaultsOnInsert: true }
  );

  /* -------------------------------- Approvals --------------------------------- */

  const policies = [
    { module: 'sales', documentType: 'SalesOrder', name: 'Sales order — standard', minAmount: 0, maxAmount: 500000, steps: [{ order: 1, name: 'Sales head', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 24 }] },
    { module: 'sales', documentType: 'SalesOrder', name: 'Sales order — high value', minAmount: 500001, maxAmount: Number.MAX_SAFE_INTEGER, priority: 10, steps: [
      { order: 1, name: 'Sales head', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 12 },
      { order: 2, name: 'Finance sign-off', approverType: 'ROLE', role: roles.ACCOUNTS._id, slaHours: 24 }
    ] },
    { module: 'purchase', documentType: 'PurchaseOrder', name: 'Purchase order — standard', minAmount: 0, maxAmount: 200000, steps: [{ order: 1, name: 'Purchase head', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 24 }] },
    { module: 'purchase', documentType: 'PurchaseOrder', name: 'Purchase order — capex band', minAmount: 200001, maxAmount: Number.MAX_SAFE_INTEGER, priority: 10, steps: [
      { order: 1, name: 'Purchase head', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 12 },
      { order: 2, name: 'Accounts', approverType: 'ROLE', role: roles.ACCOUNTS._id, slaHours: 24 }
    ] },
    /* The planner raises the work order; the production manager (production.approve) releases it (round 68). */
    { module: 'production', documentType: 'WorkOrder', name: 'Work order release', steps: [{ order: 1, name: 'Production manager', approverType: 'ROLE', role: roles.PRODUCTION_MANAGER._id, slaHours: 8 }] },
    /* BOMs and drawings are approved by management (admins can always act). */
    { module: 'production', documentType: 'Bom', name: 'BOM approval', steps: [{ order: 1, name: 'Management', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 24 }] },
    { module: 'design', documentType: 'DesignRevision', name: 'Design revision — two stage', steps: [{ order: 1, name: 'Management', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 24 }] },
    { module: 'accounts', documentType: 'JournalEntry', name: 'Journal above 100k', minAmount: 100000, maxAmount: Number.MAX_SAFE_INTEGER, steps: [{ order: 1, name: 'Accounts head', approverType: 'ROLE', role: roles.MANAGEMENT._id, slaHours: 24 }] },
    { module: 'accounts', documentType: 'Expense', name: 'Expense approval', minAmount: 5000, maxAmount: Number.MAX_SAFE_INTEGER, steps: [{ order: 1, name: 'Accounts', approverType: 'ROLE', role: roles.ACCOUNTS._id, slaHours: 48 }] },
    { module: 'purchase', documentType: 'VendorBill', name: 'Vendor bill check', minAmount: 0, maxAmount: Number.MAX_SAFE_INTEGER, steps: [{ order: 1, name: 'Accounts', approverType: 'ROLE', role: roles.ACCOUNTS._id, slaHours: 48 }] }
  ];
  for (const p of policies) {
    await ApprovalPolicy.findOneAndUpdate(
      { module: p.module, documentType: p.documentType, name: p.name },
      { ...p, enabled: true, allowAdminOverride: true },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }

  /* ---------------------------------- Items ----------------------------------- */

  const itemDefs = [
    ['RM-MS-SHEET-3', 'MS sheet 3mm 1250x2500', 'RAW', 'KG', 68, 'Steel', 500, 250, 7208],
    ['RM-MS-PIPE-50', 'MS pipe 50mm SCH40', 'RAW', 'MTR', 240, 'Steel', 200, 100, 7306],
    ['RM-BEARING-6204', 'Deep groove ball bearing 6204', 'RAW', 'NOS', 145, 'Bought out', 300, 150, 8482],
    ['RM-MOTOR-1HP', 'Induction motor 1HP 1440rpm', 'RAW', 'NOS', 4200, 'Bought out', 40, 20, 8501],
    ['RM-FASTENER-M8', 'Hex bolt M8x40 with nut', 'RAW', 'NOS', 6.5, 'Fasteners', 5000, 2000, 7318],
    ['RM-PAINT-EPOXY', 'Epoxy powder coat grey', 'CONSUMABLE', 'KG', 385, 'Consumables', 100, 40, 3208],
    ['RM-WELD-WIRE', 'MIG welding wire 1.2mm', 'CONSUMABLE', 'KG', 165, 'Consumables', 150, 60, 8311],
    ['FG-CONV-1200', 'Belt conveyor 1200mm', 'FG', 'NOS', 0, 'Conveyors', 0, 0, 8428],
    ['FG-TROLLEY-500', 'Material trolley 500kg', 'FG', 'NOS', 0, 'Handling', 0, 0, 8716],
    ['SP-BELT-1200', 'Conveyor belt spare 1200mm', 'SPARE', 'MTR', 890, 'Spares', 50, 20, 4010]
  ];
  const items = {};
  for (const [sku, name, type, uom, cost, category, reorder, minStock, hsn] of itemDefs) {
    items[sku] = await Item.findOneAndUpdate({ sku }, {
      sku, name, type, category, hsnSac: String(hsn),
      uom: uoms[uom]._id, tax: taxes.GST18._id,
      standardCost: cost, movingAverageCost: cost,
      sellingPrice: type === 'FG' ? (sku === 'FG-CONV-1200' ? 185000 : 42000) : Math.round(cost * 1.25),
      reorderLevel: reorder, reorderQty: reorder * 2, minStock, maxStock: reorder * 4,
      leadTimeDays: type === 'RAW' ? 10 : 0,
      isBatchTracked: ['RM-PAINT-EPOXY', 'RM-WELD-WIRE'].includes(sku),
      defaultWarehouse: type === 'FG' ? warehouses.FG._id : warehouses.RM._id
    }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  /* ------------------------------ Trading partners ---------------------------- */

  const customers = {};
  for (const [code, name, city, limit] of [
    ['CUST-001', 'Himalaya Packaging Pvt Ltd', 'Solan', 1500000],
    ['CUST-002', 'Shivalik Foods Ltd', 'Baddi', 800000],
    ['CUST-003', 'Northern Auto Components', 'Ludhiana', 2500000]
  ]) {
    customers[code] = await Customer.findOneAndUpdate({ code }, {
      code, name, city, state: 'Himachal Pradesh', creditLimit: limit,
      gstin: `02${code.slice(-3)}ABCDE1Z${code.slice(-1)}`, paymentTermDays: 45,
      email: `${code.toLowerCase()}@example.com`, receivableAccount: accounts['1200']._id,
      salesOwner: users['sales@factory.local']._id
    }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  const suppliers = {};
  for (const [code, name, city, rating] of [
    ['SUPP-001', 'Steel Traders India', 'Chandigarh', 4.2],
    ['SUPP-002', 'Precision Bearings Co', 'Pune', 4.6],
    ['SUPP-003', 'Volt Motors India', 'Delhi', 3.9],
    ['SUPP-004', 'Coat Chem Industries', 'Ambala', 4.0]
  ]) {
    suppliers[code] = await Supplier.findOneAndUpdate({ code }, {
      code, name, city, state: 'Punjab', rating, paymentTermDays: 30,
      gstin: `03${code.slice(-3)}WXYZ1Z${code.slice(-1)}`,
      email: `${code.toLowerCase()}@example.com`, payableAccount: accounts['2000']._id,
      onTimeDeliveryPct: 80 + Math.round(rating * 3), qualityRejectPct: Number((5 - rating).toFixed(1))
    }, { upsert: true, new: true, setDefaultsOnInsert: true });
  }

  await Item.updateOne({ sku: 'RM-MS-SHEET-3' }, { $set: { preferredSupplier: suppliers['SUPP-001']._id } });
  await Item.updateOne({ sku: 'RM-BEARING-6204' }, { $set: { preferredSupplier: suppliers['SUPP-002']._id } });
  await Item.updateOne({ sku: 'RM-MOTOR-1HP' }, { $set: { preferredSupplier: suppliers['SUPP-003']._id } });

  /* --------------------------------- Opening stock ---------------------------- */

  const openingLines = [
    ['RM-MS-SHEET-3', 1200], ['RM-MS-PIPE-50', 480], ['RM-BEARING-6204', 260],
    ['RM-MOTOR-1HP', 35], ['RM-FASTENER-M8', 8000], ['RM-PAINT-EPOXY', 120], ['RM-WELD-WIRE', 180]
  ];
  const existingOpening = await StockMovement.findOne({ type: 'OPENING' });
  if (!existingOpening) {
    const movement = await StockMovement.create({
      number: await nextNumber('StockMovement'),
      type: 'OPENING', toWarehouse: warehouses.RM._id,
      lines: openingLines.map(([sku, qty]) => ({ item: items[sku]._id, quantity: qty, unitCost: items[sku].standardCost })),
      reason: 'Opening balances at go-live', status: 'DRAFT', createdBy: admin._id
    });
    for (const [sku, qty] of openingLines) {
      await postMovementLine({
        item: items[sku]._id, warehouse: warehouses.RM._id,
        direction: 'IN', quantity: qty, unitCost: items[sku].standardCost,
        movementType: 'OPENING', referenceType: 'StockMovement', referenceId: movement._id,
        referenceNumber: movement.number, user: admin, remarks: 'Opening stock'
      });
    }
    movement.status = 'POSTED';
    movement.postedAt = new Date();
    movement.postedBy = admin._id;
    await movement.save();
    logger.info('posted opening stock');
  }

  /* ----------------------------------- BOM ------------------------------------ */

  const bomExists = await Bom.findOne({ item: items['FG-CONV-1200']._id });
  if (!bomExists) {
    await Bom.create({
      code: 'BOM-CONV-1200-V1', item: items['FG-CONV-1200']._id, version: 1,
      kind: 'MANUFACTURING', quantity: 1, uom: uoms.NOS._id,
      isDefault: true, effectiveFrom: new Date(),
      status: 'APPROVED',
      approval: { status: 'APPROVED', approvedBy: users['design@factory.local']._id, approvedAt: new Date() },
      components: [
        { item: items['RM-MS-SHEET-3']._id, quantity: 145, uom: uoms.KG._id, scrapPct: 6, isCritical: true },
        { item: items['RM-MS-PIPE-50']._id, quantity: 18, uom: uoms.MTR._id, scrapPct: 3 },
        { item: items['RM-BEARING-6204']._id, quantity: 8, uom: uoms.NOS._id, scrapPct: 0, isCritical: true },
        { item: items['RM-MOTOR-1HP']._id, quantity: 1, uom: uoms.NOS._id, scrapPct: 0, isCritical: true },
        { item: items['RM-FASTENER-M8']._id, quantity: 96, uom: uoms.NOS._id, scrapPct: 2 },
        { item: items['RM-WELD-WIRE']._id, quantity: 4.5, uom: uoms.KG._id, scrapPct: 8 },
        { item: items['RM-PAINT-EPOXY']._id, quantity: 3.2, uom: uoms.KG._id, scrapPct: 12 }
      ],
      operations: [
        { seq: 10, name: 'Cut sheet and pipe', workCenter: workCenters.CUT._id, setupMinutes: 30, runMinutesPerUnit: 90, costPerHour: 450 },
        { seq: 20, name: 'Fabricate frame', workCenter: workCenters.WELD._id, setupMinutes: 20, runMinutesPerUnit: 180, costPerHour: 620 },
        { seq: 30, name: 'Machine roller seats', workCenter: workCenters.MACH._id, setupMinutes: 45, runMinutesPerUnit: 120, costPerHour: 800, inspectionRequired: true },
        { seq: 40, name: 'Powder coat', workCenter: workCenters.PAINT._id, setupMinutes: 25, runMinutesPerUnit: 60, costPerHour: 300 },
        { seq: 50, name: 'Assemble and test', workCenter: workCenters.ASSY._id, setupMinutes: 15, runMinutesPerUnit: 150, costPerHour: 380, inspectionRequired: true }
      ],
      estimatedMaterialCost: 0, estimatedOperationCost: 0,
      createdBy: users['design@factory.local']._id
    });

    await Bom.create({
      code: 'BOM-TROLLEY-500-V1', item: items['FG-TROLLEY-500']._id, version: 1,
      quantity: 1, uom: uoms.NOS._id, isDefault: true, status: 'DRAFT',
      components: [
        { item: items['RM-MS-SHEET-3']._id, quantity: 42, uom: uoms.KG._id, scrapPct: 5 },
        { item: items['RM-MS-PIPE-50']._id, quantity: 9, uom: uoms.MTR._id, scrapPct: 3 },
        { item: items['RM-FASTENER-M8']._id, quantity: 24, uom: uoms.NOS._id },
        { item: items['RM-PAINT-EPOXY']._id, quantity: 1.1, uom: uoms.KG._id, scrapPct: 10 }
      ],
      operations: [
        { seq: 10, name: 'Cut and form', workCenter: workCenters.CUT._id, setupMinutes: 20, runMinutesPerUnit: 45, costPerHour: 450 },
        { seq: 20, name: 'Weld frame', workCenter: workCenters.WELD._id, setupMinutes: 15, runMinutesPerUnit: 70, costPerHour: 620 },
        { seq: 30, name: 'Paint and assemble', workCenter: workCenters.ASSY._id, setupMinutes: 10, runMinutesPerUnit: 50, costPerHour: 380 }
      ],
      createdBy: users['design@factory.local']._id
    });
    logger.info('seeded BOMs');
  }

  /* ------------------------------ Inspection plans ---------------------------- */

  await InspectionPlan.findOneAndUpdate({ code: 'QCP-INC-SHEET' }, {
    code: 'QCP-INC-SHEET', name: 'Incoming — MS sheet', item: items['RM-MS-SHEET-3']._id,
    stage: 'INCOMING', sampleSize: 3,
    characteristics: [
      { name: 'Thickness', method: 'Vernier caliper', unit: 'mm', nominal: 3, lowerLimit: 2.85, upperLimit: 3.15, isCritical: true },
      { name: 'Surface finish', method: 'Visual', unit: 'grade', nominal: 1, lowerLimit: 1, upperLimit: 2 }
    ]
  }, { upsert: true, setDefaultsOnInsert: true });

  await InspectionPlan.findOneAndUpdate({ code: 'QCP-FIN-CONV' }, {
    code: 'QCP-FIN-CONV', name: 'Final — belt conveyor', item: items['FG-CONV-1200']._id,
    stage: 'FINAL', sampleSize: 1,
    characteristics: [
      { name: 'Belt tracking run-out', method: 'Dial gauge', unit: 'mm', nominal: 0, lowerLimit: -2, upperLimit: 2, isCritical: true },
      { name: 'No-load current', method: 'Clamp meter', unit: 'A', nominal: 3.2, lowerLimit: 2.6, upperLimit: 4.0 },
      { name: 'Frame squareness', method: 'Square + tape', unit: 'mm', nominal: 0, lowerLimit: -3, upperLimit: 3 }
    ]
  }, { upsert: true, setDefaultsOnInsert: true });

  /* --------------------------------- Summary ---------------------------------- */

  const counts = {
    users: await User.countDocuments(), roles: await Role.countDocuments(),
    items: await Item.countDocuments(), customers: await Customer.countDocuments(),
    suppliers: await Supplier.countDocuments(), warehouses: await Warehouse.countDocuments(),
    machines: await Machine.countDocuments(), boms: await Bom.countDocuments(),
    accounts: await Account.countDocuments(), approvalPolicies: await ApprovalPolicy.countDocuments()
  };

  logger.info(counts, 'seed complete');
  // eslint-disable-next-line no-console
  console.log(`
  Factory ERP is seeded.

  Sign in at the client with any of these (password: ${env.seed.adminPassword})
    ${env.seed.adminEmail}        ADMIN
    management@factory.local      MANAGEMENT (approver on most policies)
    sales@factory.local           SALES
    purchase@factory.local        PURCHASE
    store@factory.local           STORE
    accounts@factory.local        ACCOUNTS
    planner@factory.local         PRODUCTION_PLANNER
    operator@factory.local        PRODUCTION_OPERATOR
    quality@factory.local         QUALITY
    design@factory.local          DESIGN_ENGINEERING
    maintenance@factory.local     MAINTENANCE
    dispatch@factory.local        DISPATCH
  `);

  await mongoose.disconnect();
}

seed().catch((err) => {
  logger.error({ err }, 'seed failed');
  process.exit(1);
});
