import mongoose from 'mongoose';

const { Schema } = mongoose;
const oid = ref => ({ type: Schema.Types.ObjectId, ref });

export const PRODUCT_TRACKS = Object.freeze([
  { key: 'SS_FURNITURE', label: 'SS Furniture', surfaceGuide: 'Polishing / Matt Finish / Mirror Finish' },
  { key: 'CLEAN_ROOM', label: 'Clean Room Equipment', surfaceGuide: 'SS 304/316 Matt Finish + HEPA H14 / ISO Class Check' },
  { key: 'MS_FURNITURE', label: 'MS Furniture', surfaceGuide: 'Powder Coating / Painting' },
  { key: 'MS_PANEL', label: 'MS Panel', surfaceGuide: 'Fabrication Process / Wiring & Panel Assembly' },
]);

/** Official National Group of Companies — 1. Production & Material Process Flow (16 Steps). */
export const PRE_PRODUCTION_STEPS = Object.freeze([
  { code: 'P01', num: '01', title: 'Order Received', owner: 'Marketing / Sales', link: '/sales/orders', desc: 'Customer PO received and Sales Order punched in National portal.' },
  { code: 'P02', num: '02', title: 'Drawing Approval', owner: 'Design & Customer', link: '/design/home', desc: 'GA / fabrication drawings prepared and approved.' },
  { code: 'P03', num: '03', title: 'Marketing Sign-Off', owner: 'Marketing Team', link: '/sales/orders', desc: 'Marketing team signs off commercial & technical specifications.' },
  { code: 'P04', num: '04', title: 'Review Payment Terms', owner: 'Marketing & Accounts', link: '/sales/orders', desc: 'Review advance %, milestone terms, and delivery conditions in the order.' },
  { code: 'P05', num: '05', title: 'Create PI & Attach with Order', owner: 'Accounts Department', link: '/sales/proforma', desc: 'Create Proforma Invoice (PI) in Accounts and attach PI with the order.' },
  { code: 'P06', num: '06', title: 'Verify & Confirm Advance Payment', owner: 'Accounts Department', link: '/sales/receipts', desc: 'Verify advance receipt in bank and confirm status against PI.' },
  { code: 'P07', num: '07', title: 'Accounts Approval & Sign-Off', owner: 'Accounts Person', link: '/accounts/receipts', desc: 'Accounts officer approves commercial clearance and signs off.' },
  { code: 'P08', num: '08', title: 'Management / Plant Head Sign-Off', owner: 'Management / Plant Head', link: '/approvals', desc: 'Management / Plant Head approves order release to engineering & floor.' },
  { code: 'P09', num: '09', title: 'BOM Creation', owner: 'Design / Engineering', link: '/production/boms', desc: 'Bill of Materials prepared for SS/MS sheets, hardware, and bought-out items.' },
  { code: 'P10', num: '10', title: 'Designer / Fabrication Head Sign-Off', owner: 'Designer / Fabrication Head', link: '/design/workspace', desc: 'Designer and Fabrication Head verify and sign BOM & fabrication drawings.' },
  { code: 'P11', num: '11', title: 'Check Material Availability in Store', owner: 'Supervisor & Store', link: '/inventory/balances', desc: 'Supervisor verifies BOM raw material stock in National Store.' },
  { code: 'P12', num: '12', title: 'Issue Material from Store (Doc + Sign)', owner: 'Store Department', link: '/inventory/issues', desc: 'When available, Store issues material with signed Material Issue Slip.' },
  { code: 'P13', num: '13', title: 'Indent Raised (Doc + Sign)', owner: 'Store / Production', link: '/inventory/shortages', desc: 'When short, Store prepares shortage list and raises signed Indent.' },
  { code: 'P14', num: '14', title: 'Purchase Requisition Created', owner: 'Store / Purchase', link: '/inventory/purchase-requisitions', desc: 'Purchase Requisition (PR) created against shortage indent.' },
  { code: 'P15', num: '15', title: 'Store Requisition Approval', owner: 'Approver / Management', link: '/purchase/requests', desc: 'Store / Purchase requisition reviewed and approved for procurement.' },
  { code: 'P16', num: '16', title: '3-Day Purchase Follow-Up Completed', owner: 'Purchase, Store & Production', link: '/purchase/orders', desc: 'Follow-up given by Purchase team within 3 days (monitored by Store & Production).' },
]);

/** Official National Group of Companies — 2. Production Process Flow (12 Shopfloor Steps). */
export const PRODUCTION_STEPS = Object.freeze([
  { code: 'F01', num: '01', title: 'BOM & Drawing Received', desc: 'Supervisor confirms approved BOM and fabrication drawings on floor.' },
  { code: 'F02', num: '02', title: 'Before Cutting — Material Issued from Store', desc: 'Verify raw material quality and signed Store issue slip before cutting.' },
  { code: 'F03', num: '03', title: 'Cutting Process', desc: 'Sheet / pipe / channel cutting as per drawing dimensions.' },
  { code: 'F04', num: '04', title: 'Punching Process & Sheet Waste Return', desc: 'Complete punching and return leftover sheet waste to Store with receipt.' },
  { code: 'F05', num: '05', title: 'Bending / Fabrication', desc: 'CNC bending, forming, and structural frame fabrication.' },
  { code: 'F06', num: '06', title: 'Welding Process', desc: 'TIG / Argon / MIG welding inspected for joint strength & finish.' },
  { code: 'F07', num: '07', title: 'Grinding & Finishing', desc: 'Weld grinding, deburring, and smooth edge finishing.' },
  { code: 'F08', num: '08', title: 'Surface Treatment', desc: 'SS: Polishing / Matt / Mirror · MS: Powder Coating / Painting · MS Panel: Fabrication.' },
  { code: 'F09', num: '09', title: 'Quality Inspection (4-Stakeholder QC)', desc: 'Joint QC sign-off by Marketing, Designer, Customer, and Supervisor.' },
  { code: 'F10', num: '10', title: 'Final Finishing', desc: 'Final cleaning, protective film, nameplate & hardware check.' },
  { code: 'F11', num: '11', title: 'Packing', desc: 'Protective stretch-wrap / wooden crating for safe transit.' },
  { code: 'F12', num: '12', title: 'Make Packing List', desc: 'Prepare final Packing List with package count and dimensions.' },
]);

/** Official National Group of Companies — Supervisor Roles & Responsibilities (8 Duties). */
export const SUPERVISOR_DUTIES = Object.freeze([
  { num: '01', title: 'Work Planning & Allocation', points: ['Receive production plan with assigned supervisors', 'Assign daily work to production team', 'Ensure availability of drawings, BOM, and materials'] },
  { num: '02', title: 'Material Verification', points: ['Check material as per Bill of Material (BOM)', 'Coordinate with Store for shortages', 'Verify quality of raw materials before use'] },
  { num: '03', title: 'Monitoring Production', points: ['Supervise all production activities', 'Ensure work matches drawings and specifications', 'Maintain production timeline'] },
  { num: '04', title: 'Quality Control', points: ['Inspect work at each stage (Cutting, Welding, Finishing)', 'Ensure zero defects in SS/MS Furniture, Clean Room & Panel Box', 'Record corrective action if any issue is found'] },
  { num: '05', title: 'Safety Management', points: ['Ensure workers follow safety rules', 'Check use of PPE (Gloves, Helmet, Safety Shoes)', 'Prevent unsafe shopfloor practices'] },
  { num: '06', title: 'Documentation', points: ['Maintain Daily Production Report (DPR)', 'Record material usage and sheet wastage', 'Maintain inspection & quality reports and sign completion docs'] },
  { num: '07', title: 'Coordination', points: ['Coordinate with Store Department, Purchase Team & Management', 'Track 3-day Purchase follow-up and update progress regularly'] },
  { num: '08', title: 'Final Quality Inspection', points: ['Conduct proper final QC inspection with all stakeholders before dispatch'] },
]);

export function buildDefaultPreSteps() {
  return PRE_PRODUCTION_STEPS.map(s => ({
    code: s.code,
    done: s.code === 'P01',
    signedByName: s.code === 'P01' ? 'Auto (Order Received)' : '',
    signedAt: s.code === 'P01' ? new Date() : undefined,
    referenceNo: '',
    note: '',
  }));
}

export function buildDefaultProdSteps() {
  return PRODUCTION_STEPS.map(s => ({
    code: s.code,
    status: 'PENDING',
    updatedByName: '',
    note: '',
  }));
}

const preStepSchema = new Schema({
  code: { type: String, required: true },
  done: { type: Boolean, default: false },
  signedBy: oid('User'),
  signedByName: { type: String, default: '', maxlength: 140 },
  signedAt: Date,
  referenceNo: { type: String, default: '', maxlength: 120 },
  note: { type: String, default: '', maxlength: 500 },
}, { _id: false });

const prodStepSchema = new Schema({
  code: { type: String, required: true },
  status: { type: String, enum: ['PENDING', 'IN_PROGRESS', 'DONE'], default: 'PENDING' },
  updatedBy: oid('User'),
  updatedByName: { type: String, default: '', maxlength: 140 },
  updatedAt: Date,
  note: { type: String, default: '', maxlength: 500 },
}, { _id: false });

const wastageReceiptSchema = new Schema({
  material: { type: String, required: true, maxlength: 180 },
  sheetGrade: { type: String, default: '', maxlength: 80 },
  wasteQty: { type: Number, required: true, min: 0 },
  uom: { type: String, default: 'KG', maxlength: 20 },
  storeReceiptNo: { type: String, required: true, maxlength: 100 },
  returnedBy: oid('User'),
  returnedByName: { type: String, default: '', maxlength: 140 },
  returnedAt: { type: Date, default: Date.now },
  remarks: { type: String, default: '', maxlength: 400 },
}, { _id: true });

const qcStakeholderSchema = new Schema({
  signed: { type: Boolean, default: false },
  signedBy: oid('User'),
  signedByName: { type: String, default: '', maxlength: 140 },
  signedAt: Date,
  remarks: { type: String, default: '', maxlength: 400 },
}, { _id: false });

const dailyReportSchema = new Schema({
  date: { type: String, required: true, maxlength: 20 },
  supervisorName: { type: String, required: true, maxlength: 140 },
  assignedTeam: { type: String, default: '', maxlength: 300 },
  stageSummary: { type: String, required: true, maxlength: 1000 },
  materialUsed: { type: String, default: '', maxlength: 500 },
  wastageRecorded: { type: String, default: '', maxlength: 400 },
  correctiveAction: { type: String, default: '', maxlength: 500 },
  safetyChecks: {
    gloves: { type: Boolean, default: true },
    helmet: { type: Boolean, default: true },
    shoes: { type: Boolean, default: true },
    safePractices: { type: Boolean, default: true },
  },
  createdBy: oid('User'),
  createdByName: { type: String, default: '', maxlength: 140 },
  createdAt: { type: Date, default: Date.now },
}, { _id: true });

const nationalOrderSopSchema = new Schema({
  plant: { ...oid('Plant'), required: true, index: true },
  salesOrder: { ...oid('SalesOrder'), required: true, index: true },
  salesOrderNumber: { type: String, required: true, trim: true, maxlength: 80 },
  customerName: { type: String, default: '', trim: true, maxlength: 200 },
  productTrack: { type: String, enum: ['SS_FURNITURE', 'CLEAN_ROOM', 'MS_FURNITURE', 'MS_PANEL'], default: 'SS_FURNITURE' },
  supervisor: oid('User'),
  supervisorName: { type: String, default: '', trim: true, maxlength: 140 },
  materialAvailability: { type: String, enum: ['UNCHECKED', 'AVAILABLE', 'SHORTAGE'], default: 'UNCHECKED' },
  indentRaisedAt: Date,
  purchaseFollowUpDueAt: Date,
  purchaseFollowUpCompletedAt: Date,
  purchaseFollowUpNote: { type: String, default: '', maxlength: 500 },
  preSteps: { type: [preStepSchema], default: buildDefaultPreSteps },
  prodSteps: { type: [prodStepSchema], default: buildDefaultProdSteps },
  sheetWastage: { type: [wastageReceiptSchema], default: [] },
  qcSignoffs: {
    marketing: { type: qcStakeholderSchema, default: () => ({}) },
    designer: { type: qcStakeholderSchema, default: () => ({}) },
    customer: { type: qcStakeholderSchema, default: () => ({}) },
    supervisor: { type: qcStakeholderSchema, default: () => ({}) },
  },
  dispatchGate: {
    advancePaymentVerified: { type: Boolean, default: false },
    againstPiPaymentVerified: { type: Boolean, default: false },
    packingListNo: { type: String, default: '', maxlength: 100 },
    packageCount: { type: Number, default: 0, min: 0 },
    dispatchClearedBy: oid('User'),
    dispatchClearedByName: { type: String, default: '', maxlength: 140 },
    dispatchClearedAt: Date,
  },
  dailyReports: { type: [dailyReportSchema], default: [] },
  createdBy: oid('User'),
  updatedBy: oid('User'),
}, { timestamps: true });

nationalOrderSopSchema.index({ plant: 1, salesOrder: 1 }, { unique: true });

/** Pure progress & SLA calculator for National Order SOP records. */
export function computeSopMetrics(sop, nowMs = Date.now()) {
  const pre = Array.isArray(sop?.preSteps) ? sop.preSteps : [];
  const prod = Array.isArray(sop?.prodSteps) ? sop.prodSteps : [];
  const isAvailable = sop?.materialAvailability === 'AVAILABLE';
  // When material is AVAILABLE, shortage steps P13-P16 are not required for completion %.
  const applicablePre = isAvailable ? pre.filter(s => !['P13', 'P14', 'P15', 'P16'].includes(s.code)) : pre;
  const preDone = applicablePre.filter(s => s.done).length;
  const preTotal = Math.max(1, applicablePre.length || PRE_PRODUCTION_STEPS.length);
  const prePct = Math.round((preDone / preTotal) * 100);

  const prodDone = prod.filter(s => s.status === 'DONE').length;
  const prodActive = prod.filter(s => s.status === 'IN_PROGRESS').length;
  const prodTotal = Math.max(1, prod.length || PRODUCTION_STEPS.length);
  const prodPct = Math.round((prodDone / prodTotal) * 100);

  const qc = sop?.qcSignoffs || {};
  const qcCount = ['marketing', 'designer', 'customer', 'supervisor'].filter(k => qc[k]?.signed).length;
  const qcAllSigned = qcCount === 4;

  const dueAt = sop?.purchaseFollowUpDueAt ? new Date(sop.purchaseFollowUpDueAt).getTime() : null;
  const followUpOpen = sop?.materialAvailability === 'SHORTAGE' && !sop?.purchaseFollowUpCompletedAt && Boolean(dueAt);
  const followUpOverdue = Boolean(followUpOpen && dueAt < nowMs);
  const followUpDaysLeft = followUpOpen ? Math.ceil((dueAt - nowMs) / 86400000) : null;

  const gate = sop?.dispatchGate || {};
  const packingDone = prod.some(s => s.code === 'F12' && s.status === 'DONE') || Boolean(gate.packingListNo);
  const dispatchReady = Boolean(gate.advancePaymentVerified && gate.againstPiPaymentVerified && qcAllSigned && packingDone);

  return {
    preDone,
    preTotal,
    prePct,
    prodDone,
    prodActive,
    prodTotal,
    prodPct,
    qcCount,
    qcAllSigned,
    followUpOpen,
    followUpOverdue,
    followUpDaysLeft,
    wastageReceiptsCount: (sop?.sheetWastage || []).length,
    dprCount: (sop?.dailyReports || []).length,
    dispatchReady,
  };
}

export const NationalOrderSop = mongoose.models.NationalOrderSop || mongoose.model('NationalOrderSop', nationalOrderSopSchema);
