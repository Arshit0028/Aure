import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { OPEN_REQUISITION_STAGES, boqLineRequirements, submissionOptions } from '../../src/modules/projects/boqRequisitions.js';
import { allocatePoToPoints, computeProjectFinancials } from '../../src/modules/projects/service.js';

const oid = () => new mongoose.Types.ObjectId();

test('OPEN_REQUISITION_STAGES allows TENDERING through COMPLETED and blocks CLOSED projects', () => {
  for (const status of ['TENDERING', 'AWARDED', 'IN_PROGRESS', 'TESTING', 'COMPLETED']) {
    assert.equal(OPEN_REQUISITION_STAGES.has(status), true, `${status} should allow BOQ requisitions`);
  }
  assert.equal(OPEN_REQUISITION_STAGES.has('CLOSED'), false);
});

test('boqLineRequirements exposes all listed BOQ lines (WORK, MATERIAL, PRODUCT) with accurate open quantities', () => {
  const pWork = oid();
  const pMat = oid();
  const pProd = oid();
  const iWork = oid();
  const iMat = oid();
  const iProd = oid();

  const points = [
    { _id: pWork, code: '1.1', kind: 'WORK', item: iWork, sku: 'NILS-WRK-1', description: 'Civil excavation & foundation', uom: 'CUM', quantity: 100, rate: 800, amount: 8000000, annexure: 'Annexure-A', materials: [] },
    { _id: pMat, code: '1.2', kind: 'MATERIAL', item: iMat, sku: 'NILS-MAT-1', description: '11kV XLPE Armoured Cable', uom: 'MTR', quantity: 500, rate: 1200, amount: 60000000, annexure: 'Annexure-B', materials: [{ item: iMat, planned: 500, issued: 100 }] },
    { _id: pProd, code: '1.3', kind: 'PRODUCT', item: iProd, sku: 'NILS-PRD-1', description: 'SS 304 Clean Room Pass Box', uom: 'NOS', quantity: 4, rate: 75000, amount: 30000000, annexure: 'Annexure-B', materials: [] },
  ];

  const totals = new Map([
    [`${pWork}/${iWork}`, { requested: 30, ordered: 20, received: 10 }],
    [`${pMat}/${iMat}`, { requested: 150, ordered: 150, received: 60 }],
    [`${pProd}/${iProd}`, { requested: 1, ordered: 1, received: 0 }],
  ]);

  const rows = boqLineRequirements(points, totals);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => [r.code, r.kind, r.lineType, r.open]), [
    ['1.1', 'WORK', 'SERVICE', 70],       // 100 - 30 requested
    ['1.2', 'MATERIAL', 'MATERIAL', 310], // 500 - 150 requested - max(0, 100 issued - 60 received)
    ['1.3', 'PRODUCT', 'MATERIAL', 3],    // 4 - 1 requested
  ]);
});

test('submissionOptions validates submitToPurchase flag and optional buyer ID', () => {
  const buyerId = String(oid());
  assert.deepEqual(submissionOptions({}), { submitToPurchase: false, assignTo: undefined });
  assert.deepEqual(submissionOptions({ submitToPurchase: true, assignTo: buyerId }), { submitToPurchase: true, assignTo: buyerId });
  assert.throws(() => submissionOptions({ submitToPurchase: true, assignTo: 'not-an-id' }));
});

test('multi-point BOQ requisition PO allocates costs across all covered BOQ points and feeds completed purchases into Project Expense & Profit', () => {
  const ptA = oid();
  const ptB = oid();
  const itemCable = oid();
  const itemValve = oid();
  const poMatId = oid();
  const poSvcId = oid();
  const mrId = oid();
  const billSvcId = oid();
  const billMatId = oid();
  const supA = oid();
  const supB = oid();

  const project = {
    contractValue: 100000000, // ₹10,00,000 BOQ basic
    contractTax: 18000000,
    taxComplete: true,
    totalMaterial: 0, // No separate Store MIS yet — direct site purchases
    totalExpense: 5000000, // ₹50,000 direct manual site expense
    totalBilled: 80000000, // ₹8,00,000 approved RA bills
    totalDiscount: 0,
    cashIn: 60000000,
    cashOut: 5000000,
    points: [
      { _id: ptA, code: '1.1', description: 'Supply & laying of piping', uom: 'MTR', quantity: 100, rate: 6000, amount: 60000000, executed: 80, billed: 80, materialCost: 0, expenses: 2000000 },
      { _id: ptB, code: '1.2', description: 'Valves & erection work', uom: 'NOS', quantity: 10, rate: 40000, amount: 40000000, executed: 8, billed: 8, materialCost: 0, expenses: 3000000 },
    ],
  };

  /* Multi-point Material PO raised directly from BOQ PR (po.projectPoint is undefined; allocations hold ptA & ptB). */
  const multiPointMatPo = {
    _id: poMatId,
    number: 'PO/2026/00501',
    poType: 'MATERIAL',
    materialRequest: mrId,
    status: 'APPROVED',
    receiptStatus: 'RECEIVED',
    billingStatus: 'BILLED',
    supplier: { _id: supA, name: 'Apex Piping Co.' },
    subTotal: 300000, // ₹3,00,000 basic (₹2L for ptA + ₹1L for ptB)
    grandTotal: 354000,
    lines: [
      {
        item: itemCable,
        quantity: 30,
        receivedQty: 30,
        rate: 10000,
        discountPct: 0,
        taxableValue: 300000,
        allocations: [
          { projectPoint: ptA, projectPointCode: '1.1', quantity: 20, releasedQty: 0 },
          { projectPoint: ptB, projectPointCode: '1.2', quantity: 10, releasedQty: 0 },
        ],
      },
    ],
  };

  /* Service PO partially received (50%) and not billed yet — ₹1L of ₹2L completed, ₹1L still open commitment. */
  const svcPo = {
    _id: poSvcId,
    number: 'SPO/2026/00502',
    poType: 'SERVICE',
    materialRequest: mrId,
    projectPoint: ptB,
    projectPointCode: '1.2',
    status: 'APPROVED',
    receiptStatus: 'PARTIAL',
    billingStatus: 'UNBILLED',
    supplier: { _id: supB, name: 'Metro Erections' },
    subTotal: 200000, // ₹2,00,000 total
    grandTotal: 236000,
    lines: [
      {
        item: itemValve,
        quantity: 10,
        receivedQty: 5, // 50% received = ₹1,00,000 completed purchase
        rate: 20000,
        discountPct: 0,
        taxableValue: 200000,
        allocations: [
          { projectPoint: ptB, projectPointCode: '1.2', quantity: 10, releasedQty: 0 },
        ],
      },
    ],
  };

  const linkedBills = [
    { _id: billMatId, purchaseOrder: poMatId, subTotal: 300000, taxTotal: 54000, grandTotal: 354000 },
  ];
  const paidByBill = new Map([[String(billMatId), 35400000]]);

  /* 1. Verify multi-point PO allocation splits accurately across ptA (₹2L) and ptB (₹1L) */
  const alloc = allocatePoToPoints(multiPointMatPo, project.points, { basic: 30000000, grand: 35400000, paid: 35400000, recordedBasic: 0, billCount: 1 });
  assert.equal(alloc.perPoint.get(String(ptA)).poBasicPaise, 20000000);
  assert.equal(alloc.perPoint.get(String(ptB)).poBasicPaise, 10000000);

  /* 2. Live project financials with recordedBills = empty Set (bills not manually duplicated into EXPENSE events) */
  const fin = computeProjectFinancials(project, [multiPointMatPo, svcPo], 35400000, {
    linkedBills,
    paidByBill,
    recordedBills: new Set(),
  });

  // Completed purchases: ₹3L (Mat PO billed/received) + ₹1L (Service PO 50% received) = ₹4,00,000
  assert.equal(fin.poCompletedTotal, 40000000);
  assert.equal(fin.completedPurchaseExpense, 40000000);
  assert.equal(fin.manualExpenses, 5000000);
  assert.equal(fin.expenses, 45000000);       // ₹50k manual + ₹4L completed purchases
  assert.equal(fin.actualCost, 45000000);     // ₹0 MIS + ₹4.5L expenses
  assert.equal(fin.poOpenCommitment, 10000000); // Remaining ₹1L unreceived on Service PO (zero profit jump!)
  assert.equal(fin.grossProfitOnBilled, 35000000); // ₹8L billed - ₹4.5L actual cost = ₹3.5L
  assert.equal(fin.grossMarginPct, 43.8);
  assert.equal(fin.projectedCost, 55000000); // ₹4.5L actual + ₹1L open PO
  assert.equal(fin.projectedProfitOnBoq, 45000000); // ₹10L BOQ - ₹5.5L projected cost = ₹4.5L
  assert.equal(fin.completedPurchases.length, 2);

  // Per-point check: both BOQ points received their exact slices of the multi-point PO!
  const pfA = fin.pointFinancials.find(x => x.pointId === String(ptA));
  const pfB = fin.pointFinancials.find(x => x.pointId === String(ptB));
  assert.equal(pfA.poCommitted, 20000000);
  assert.equal(pfA.completedPurchaseExpense, 20000000);
  assert.equal(pfA.actualCost, 22000000); // ₹20k manual + ₹2L PO
  assert.equal(pfB.poCommitted, 30000000); // ₹1L Mat PO slice + ₹2L Service PO
  assert.equal(pfB.completedPurchaseExpense, 20000000); // ₹1L Mat PO + ₹1L Service PO received
  assert.equal(pfB.actualCost, 23000000); // ₹30k manual + ₹2L completed POs

  /* 3. Zero double-counting proof #1: if billMatId IS also manually booked in EXPENSE events, total cost stays identical */
  const finWithBookedBill = computeProjectFinancials(
    { ...project, totalExpense: 35000000 }, // ₹50k manual + ₹3L manually booked bill
    [multiPointMatPo, svcPo],
    35400000,
    {
      linkedBills: [
        ...linkedBills,
        { _id: billSvcId, purchaseOrder: poSvcId, subTotal: 100000, taxTotal: 18000, grandTotal: 118000 },
      ],
      paidByBill,
      recordedBills: new Set([String(billMatId)]),
    },
  );
  assert.equal(finWithBookedBill.completedPurchaseExpense, 10000000); // Only the unrecorded ₹1L service bill remains
  assert.equal(finWithBookedBill.actualCost, 45000000); // EXACT same ₹4,50,000 — zero double-counting!

  /* 4. Zero double-counting proof #2: Store MIS issued (₹1.2L) against Material PO (₹3L) nets cleanly to ₹3L total material cost */
  const finWithMis = computeProjectFinancials(
    { ...project, totalMaterial: 12000000 },
    [multiPointMatPo, svcPo],
    35400000,
    { linkedBills, paidByBill, recordedBills: new Set() },
  );
  // ₹1.2L MIS + (₹3L Mat PO - ₹1.2L MIS = ₹1.8L) + ₹1L Service PO + ₹50k manual = ₹4.5L!
  assert.equal(finWithMis.completedPurchaseExpense, 28000000);
  assert.equal(finWithMis.actualCost, 45000000);
});
