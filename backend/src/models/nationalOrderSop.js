import mongoose from 'mongoose';

const { Schema } = mongoose;
const oid = ref => ({ type: Schema.Types.ObjectId, ref });

export const PRODUCT_TRACKS = Object.freeze([
  { key: 'SS_FURNITURE', label: 'SS Furniture', surfaceGuide: 'SS 304/316L TIG Argon Weld · Buffing / Matt / Mirror (Ra <= 0.8µm) · Passivation' },
  { key: 'CLEAN_ROOM', label: 'Clean Room Equipment', surfaceGuide: 'ISO Class 5–8 / GMP · SS 304/316L Matt Finish · HEPA H14 PAO/DOP (<0.01%) · 0.45 m/s Velocity · DQ/IQ/OQ' },
  { key: 'MS_FURNITURE', label: 'MS Furniture', surfaceGuide: 'CRCA Sheet Fabrication · 7-Tank Pre-Treatment · Epoxy Powder Coating (60–80 µm)' },
  { key: 'MS_PANEL', label: 'MS Panel', surfaceGuide: 'CRCA / GI Fabrication · Busbar & Control Wiring · Megger & HV Panel Testing' },
]);

export const SS_GRADES = Object.freeze(['SS 304', 'SS 316', 'SS 316L (Pharma)', 'SS 202', 'PCGI / GI', 'MS CRCA']);
export const SS_FINISHES = Object.freeze([
  'Matt / Satin (#4 · Ra <= 0.8µm)',
  'Pharma Mirror (#8 · Ra <= 0.4µm)',
  '2B Mill Finish',
  'Electro-Polished (GMP)',
  'Powder Coated (60–80µm)',
]);
export const SS_WELD_TYPES = Object.freeze(['TIG / Argon Purged (Sanitary)', 'TIG Standard', 'MIG', 'Spot / Projection']);
export const CLEANROOM_CLASSES = Object.freeze([
  'ISO Class 5 (Class 100 / GMP A)',
  'ISO Class 6 (Class 1,000)',
  'ISO Class 7 (Class 10,000 / GMP B-C)',
  'ISO Class 8 (Class 100,000 / GMP D)',
]);
export const HEPA_GRADES = Object.freeze([
  'H14 Mini-Pleat (99.995% @ 0.3µm)',
  'H13 Mini-Pleat (99.95% @ 0.3µm)',
  'ULPA U15 (99.9995% @ 0.12µm)',
  'Pre-Filter G4 + Fine F7/F9',
]);

/** End-to-end 8-department SS Material & Clean Room manufacturing blueprint for National Enterprises. */
export const NATIONAL_MANUFACTURING_FLOW = Object.freeze([
  { step: 1, key: 'sales', dept: 'Sales & Marketing', title: 'Order Punch & Technical Spec', route: '/sales/orders', desc: 'Capture SS Grade (304/316L), Gauge SWG, ISO Class, dimensions, PI & advance terms.' },
  { step: 2, key: 'design', dept: 'Design & Engineering', title: 'GA Drawings & 3D Approval', route: '/design/home', desc: 'Prepare GA / fabrication drawings, airflow schematic, and freeze client approval.' },
  { step: 3, key: 'bom', dept: 'BOM & Sheet Nesting', title: 'AI BOM & Raw Material Plan', route: '/production/boms', desc: 'Explode SS sheets, tubular frames, HEPA H14, blowers, Magnehelic gauges & hardware.' },
  { step: 4, key: 'store', dept: 'Store & Inventory', title: 'Stock Verify & Signed MIS Issue', route: '/inventory/balances', desc: 'Verify SS sheet heat/grade lot, issue via Store MIS, and log punching sheet scrap returns.' },
  { step: 5, key: 'purchase', dept: 'Purchase (3-Day SLA)', title: 'Indent, RFQ & Vendor PO', route: '/purchase/desk', desc: 'Source short SS sheets, HEPA filters, blowers & gauges within the mandatory 3-day SLA.' },
  { step: 6, key: 'production', dept: 'SS & Clean Room Floor', title: 'Laser/Cut, Bend, TIG Weld & Assemble', route: '/sop/fabrication', desc: 'Execute cutting, CNC punching/bending, Argon TIG welding, buffing, passivation & cleanroom assembly.' },
  { step: 7, key: 'quality', dept: 'ISO / GMP Quality & FAT', title: 'PAO/DOP, Velocity, DQ/IQ/OQ & 4-Way QC', route: '/sop/qc-dispatch', desc: 'Verify HEPA PAO (<0.01%), 0.45 m/s velocity, particle count, Ra finish & 4-Stakeholder QC sign-off.' },
  { step: 8, key: 'dispatch', dept: 'Packing, Dispatch & Accounts', title: 'Crating, Balance PI & Shipment', route: '/dispatch/desk', desc: 'Apply protective film, wooden crating, Packing List, verify Against-PI payment & dispatch.' },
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

const ssSpecSchema = new Schema({
  grade: { type: String, default: 'SS 304', maxlength: 50 },
  gaugeSwg: { type: String, default: '16 SWG (1.6mm)', maxlength: 60 },
  finish: { type: String, default: 'Matt / Satin (#4 · Ra <= 0.8µm)', maxlength: 90 },
  weldType: { type: String, default: 'TIG / Argon Purged (Sanitary)', maxlength: 80 },
  surfaceRoughnessRa: { type: String, default: '', maxlength: 40 },
  sheetNestingYieldPct: { type: Number, min: 0, max: 100 },
  passivationDone: { type: Boolean, default: false },
  dimensionalCheckPassed: { type: Boolean, default: false },
  inspectorNote: { type: String, default: '', maxlength: 400 },
}, { _id: false });

const cleanRoomSpecSchema = new Schema({
  isoClass: { type: String, default: 'ISO Class 5 (Class 100 / GMP A)', maxlength: 80 },
  hepaFilterGrade: { type: String, default: 'H14 Mini-Pleat (99.995% @ 0.3µm)', maxlength: 90 },
  hepaSerialNo: { type: String, default: '', maxlength: 80 },
  airVelocityMs: { type: String, default: '', maxlength: 40 },
  dopPaoLeakPct: { type: String, default: '', maxlength: 40 },
  diffPressurePa: { type: String, default: '', maxlength: 40 },
  noiseDb: { type: String, default: '', maxlength: 40 },
  luxLevel: { type: String, default: '', maxlength: 40 },
  particleCountPassed: { type: Boolean, default: false },
  validationPack: {
    dq: { type: Boolean, default: false },
    iq: { type: Boolean, default: false },
    oq: { type: Boolean, default: false },
    pq: { type: Boolean, default: false },
    calibrationCerts: { type: Boolean, default: false },
  },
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
  ssSpec: { type: ssSpecSchema, default: () => ({}) },
  cleanRoomSpec: { type: cleanRoomSpecSchema, default: () => ({}) },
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

/** Pure progress, SLA & SS/Clean Room technical validation calculator for National Order SOP records. */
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

  // SS Fabrication Engineering Readiness
  const ss = sop?.ssSpec || {};
  const ssChecks = [
    Boolean(ss.grade),
    Boolean(ss.gaugeSwg),
    Boolean(ss.finish),
    Boolean(ss.passivationDone),
    Boolean(ss.dimensionalCheckPassed),
  ];
  const ssChecksDone = ssChecks.filter(Boolean).length;
  const ssQcReady = Boolean(ss.passivationDone && ss.dimensionalCheckPassed);

  // Clean Room ISO / GMP FAT & Validation Pack Readiness
  const cr = sop?.cleanRoomSpec || {};
  const vp = cr.validationPack || {};
  const crChecks = [
    Boolean(cr.hepaSerialNo),
    Boolean(cr.airVelocityMs),
    Boolean(cr.dopPaoLeakPct),
    Boolean(cr.particleCountPassed),
    Boolean(vp.dq),
    Boolean(vp.iq),
    Boolean(vp.oq),
    Boolean(vp.calibrationCerts),
  ];
  const cleanRoomChecksDone = crChecks.filter(Boolean).length;
  const cleanRoomValidationPct = Math.round((cleanRoomChecksDone / crChecks.length) * 100);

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
    ssChecksDone,
    ssChecksTotal: ssChecks.length,
    ssQcReady,
    cleanRoomChecksDone,
    cleanRoomChecksTotal: crChecks.length,
    cleanRoomValidationPct,
    dispatchReady,
  };
}

export const NationalOrderSop = mongoose.models.NationalOrderSop || mongoose.model('NationalOrderSop', nationalOrderSopSchema);
