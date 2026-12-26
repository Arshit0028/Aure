import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { buildPlantNotificationCondition } from '../../src/services/notifications/recordAccess.js';
import { computeProjectFinancials } from '../../src/modules/projects/service.js';

const oid = () => new mongoose.Types.ObjectId();

test('plant-parallel notification filter strictly isolates Plant 1 (NEMR) and Plant 2 (National)', () => {
  const nemrId = oid();
  const nationalId = oid();

  // Plant 2 (National) selected with projects.read -> ONLY rows explicitly tagged with National plant ID
  const nationalCond = buildPlantNotificationCondition({
    scopeIds: [nationalId],
    canReadProjects: true,
    nemrPlantId: nemrId,
    nationalPlantId: nationalId,
  });
  assert.deepEqual(nationalCond, { plant: nationalId });

  // Plant 2 (National) selected WITHOUT projects.read -> still strictly National plant, excluding NationalProject rows
  const nationalNoProj = buildPlantNotificationCondition({
    scopeIds: [nationalId],
    canReadProjects: false,
    nemrPlantId: nemrId,
    nationalPlantId: nationalId,
  });
  assert.equal(nationalNoProj.$and[0].plant, nationalId);
  assert.ok(nationalNoProj.$and[1].$and.some(c => c.entityType?.$ne === 'NationalProject'));

  // Plant 1 (NEMR) selected -> matches NEMR + legacy untagged rows, NEVER National rows or NationalProject events
  const nemrCond = buildPlantNotificationCondition({
    scopeIds: [nemrId],
    canReadProjects: true,
    nemrPlantId: nemrId,
    nationalPlantId: nationalId,
  });
  assert.ok(Array.isArray(nemrCond.$and));
  const orClause = nemrCond.$and[0].$or;
  assert.ok(orClause.some(c => String(c.plant) === String(nemrId)));
  assert.ok(orClause.some(c => c.plant?.$exists === false));
  assert.ok(orClause.some(c => c.plant === null));
  // Ensure National ID is NOT matched in NEMR filter
  assert.ok(!orClause.some(c => String(c.plant) === String(nationalId)));
  assert.ok(nemrCond.$and[1].$and.some(c => c.type?.$ne === 'PROJECT_BG_EXPIRY'));
  assert.ok(nemrCond.$and[1].$and.some(c => c.entityType?.$ne === 'NationalProject'));

  // Multi-plant scope (both NEMR & National) with projects.read -> includes both + legacy untagged
  const bothCond = buildPlantNotificationCondition({
    scopeIds: [nemrId, nationalId],
    canReadProjects: true,
    nemrPlantId: nemrId,
    nationalPlantId: nationalId,
  });
  assert.ok(bothCond.$or.some(c => Array.isArray(c.plant?.$in) && c.plant.$in.length === 2));

  // No scope -> falls back to projects permission only
  assert.deepEqual(buildPlantNotificationCondition({ scopeIds: null, canReadProjects: true }), {});
  const noScopeNoProj = buildPlantNotificationCondition({ scopeIds: null, canReadProjects: false });
  assert.ok(noScopeNoProj.$and.some(c => c.entityType?.$ne === 'NationalProject'));
});

test('computeProjectFinancials tracks multi-vendor split of a single ₹5L BOQ line (₹2L + ₹1L + ₹2L) with work done, RA billing & money flow', () => {
  const ptId = oid();
  const poA = oid();
  const poB = oid();
  const poC = oid();
  const poCancelled = oid();
  const supA = oid();
  const supB = oid();
  const supC = oid();
  const billA = oid();
  const billB = oid();

  const project = {
    contractValue: 50000000, // ₹5,00,000 basic in paise
    contractTax: 9000000,
    taxComplete: true,
    awardValue: 59000000,
    awardTaxBasis: 'INCL_GST',
    totalMaterial: 3000000, // ₹30,000 issued material cost
    totalExpense: 10000000, // ₹1,00,000 booked expenses
    totalBilled: 20000000, // ₹2,00,000 approved RA billed
    totalDiscount: 0,
    cashIn: 15000000, // ₹1,50,000 client receipt IN
    cashOut: 1000000, // ₹10,000 direct site cash OUT
    points: [
      {
        _id: ptId,
        code: '1.1',
        description: 'Supply & erection of SS cleanroom piping',
        uom: 'LOT',
        quantity: 10,
        rate: 50000, // ₹50,000/LOT -> ₹5,00,000 total
        amount: 50000000,
        executed: 6, // 6 LOTs done = ₹3,00,000
        billed: 4, // 4 LOTs billed = ₹2,00,000 -> 2 LOTs unbilled = ₹1,00,000
        materialCost: 3000000,
        expenses: 10000000,
        executionMode: 'SUBCONTRACT',
      },
    ],
  };

  const purchaseOrders = [
    {
      _id: poA,
      number: 'SPO/2026/00101',
      poType: 'SERVICE',
      status: 'APPROVED',
      receiptStatus: 'PARTIAL',
      billingStatus: 'PARTIAL',
      projectPoint: ptId,
      projectPointCode: '1.1',
      supplier: { _id: supA, name: 'Supplier A Engineering' },
      subTotal: 200000, // ₹2,00,000
      grandTotal: 236000,
    },
    {
      _id: poB,
      number: 'PO/2026/00102',
      poType: 'MATERIAL',
      status: 'APPROVED',
      receiptStatus: 'RECEIVED',
      billingStatus: 'BILLED',
      projectPoint: ptId,
      projectPointCode: '1.1',
      supplier: { _id: supB, name: 'Supplier B Metals' },
      subTotal: 100000, // ₹1,00,000
      grandTotal: 118000,
    },
    {
      _id: poC,
      number: 'SPO/2026/00103',
      poType: 'SERVICE',
      status: 'APPROVED',
      receiptStatus: 'PENDING',
      billingStatus: 'UNBILLED',
      projectPoint: ptId,
      projectPointCode: '1.1',
      supplier: { _id: supC, name: 'Supplier C Contractors' },
      subTotal: 200000, // ₹2,00,000
      grandTotal: 236000,
    },
    {
      _id: poCancelled,
      number: 'PO/2026/00104',
      poType: 'MATERIAL',
      status: 'CANCELLED',
      projectPoint: ptId,
      projectPointCode: '1.1',
      supplier: { _id: supC, name: 'Cancelled Vendor' },
      subTotal: 50000,
      grandTotal: 59000,
    },
  ];

  const linkedBills = [
    { _id: billA, purchaseOrder: poA, subTotal: 100000, taxTotal: 18000, grandTotal: 118000 },
    { _id: billB, purchaseOrder: poB, subTotal: 100000, taxTotal: 18000, grandTotal: 118000 },
  ];
  const paidByBill = new Map([
    [String(billA), 10000000], // ₹1,00,000 paid to Supplier A
    [String(billB), 11800000], // ₹1,18,000 paid to Supplier B
  ]);
  const vendorCash = 21800000; // ₹2,18,000 total vendor cash OUT

  const fin = computeProjectFinancials(project, purchaseOrders, vendorCash, { linkedBills, paidByBill });

  assert.equal(fin.poCommittedTotal, 50000000); // ₹2L + ₹1L + ₹2L = ₹5L (cancelled PO excluded)
  assert.equal(fin.poServiceTotal, 40000000);
  assert.equal(fin.poMaterialTotal, 10000000);
  assert.equal(fin.poOpenCommitment, 40000000); // PO A (PARTIAL) + PO C (UNBILLED)
  assert.equal(fin.totalPoBilledBasicPaise, 20000000);
  assert.equal(fin.totalPoBilledGrandPaise, 23600000);
  assert.equal(fin.totalPoPaidPaise, 21800000);
  assert.equal(fin.executedValue, 30000000);
  assert.equal(fin.unbilledExecutedValue, 10000000); // ₹3L done − ₹2L billed = ₹1L ready to RA bill
  assert.equal(fin.clientReceivable, 5000000); // ₹2L billed − ₹1.5L received
  assert.equal(fin.actualCost, 13000000);
  assert.equal(fin.grossProfitOnBilled, 7000000); // ₹2L − ₹1.3L
  assert.equal(fin.cashIn, 15000000);
  assert.equal(fin.directCashOut, 1000000);
  assert.equal(fin.vendorCashOut, 21800000);
  assert.equal(fin.cashOut, 22800000);
  assert.equal(fin.netCashPosition, -7800000); // ₹1.5L in − ₹2.28L out

  assert.equal(fin.pointFinancials.length, 1);
  const pf = fin.pointFinancials[0];
  assert.equal(pf.vendorCount, 3);
  assert.equal(pf.poCount, 3);
  assert.equal(pf.servicePoCount, 2);
  assert.equal(pf.materialPoCount, 1);
  assert.equal(pf.poCommitted, 50000000);
  assert.equal(pf.remainingBoqBudget, 0);
  assert.equal(pf.overAllocated, false);
  assert.equal(pf.poPaidPaise, 21800000);
  assert.deepEqual(
    pf.vendorSplits.map(v => [v.supplierName, v.poBasicPaise, v.paidPaise]),
    [
      ['Supplier A Engineering', 20000000, 10000000],
      ['Supplier B Metals', 10000000, 11800000],
      ['Supplier C Contractors', 20000000, 0],
    ],
  );

  // Adding a 4th PO of ₹50,000 flags over-allocation accurately
  const overFin = computeProjectFinancials(
    project,
    [
      ...purchaseOrders,
      {
        _id: oid(),
        number: 'SPO/2026/00105',
        poType: 'SERVICE',
        status: 'DRAFT',
        projectPoint: ptId,
        projectPointCode: '1.1',
        supplier: { _id: oid(), name: 'Supplier D Extra' },
        subTotal: 50000,
        grandTotal: 59000,
      },
    ],
    vendorCash,
    { linkedBills, paidByBill },
  );
  assert.equal(overFin.pointFinancials[0].vendorCount, 4);
  assert.equal(overFin.pointFinancials[0].remainingBoqBudget, -5000000);
  assert.equal(overFin.pointFinancials[0].overAllocated, true);
});
