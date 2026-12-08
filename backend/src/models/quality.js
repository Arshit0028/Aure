import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, approvalStateField } from './base.js';

const { Schema } = mongoose;

const characteristic = new Schema({
  name: { type: String, required: true },
  method: String,
  unit: String,
  nominal: Number,
  lowerLimit: Number,
  upperLimit: Number,
  isCritical: { type: Boolean, default: false }
}, { _id: false });

export const InspectionPlan = model('InspectionPlan', makeSchema({
  code: { type: String, required: true, unique: true },
  name: String,
  item: { type: Schema.Types.ObjectId, ref: 'Item', index: true },
  stage: { type: String, enum: ['INCOMING', 'IN_PROCESS', 'FINAL'], required: true },
  sampleSize: { type: Number, default: 1 },
  samplePlan: String,
  characteristics: { type: [characteristic], default: [] },
  isActive: { type: Boolean, default: true }
}));

export const Inspection = model('Inspection', makeSchema({
  number: { type: String, unique: true, required: true },
  stage: { type: String, enum: ['INCOMING', 'IN_PROCESS', 'FINAL'], required: true, index: true },
  plan: { type: Schema.Types.ObjectId, ref: 'InspectionPlan' },

  /* ------------------------------ Reports ------------------------------- *
   * An inspection already carried `attachments`, but nothing said what any of
   * them were. On a transformer the difference matters: a PDI report is the
   * document the customer's inspector signs and the one dispatch has to carry,
   * a routine test certificate is a statutory record, and a photo of the
   * nameplate is neither.
   *
   * Typed, so dispatch can ask "is there a PDI on this" and get an answer
   * rather than a list of files somebody has to open.
   * --------------------------------------------------------------------- */
  reports: [{
    type: {
      type: String,
      enum: ['PDI', 'ROUTINE_TEST', 'TYPE_TEST', 'ROUTINE_TEST_CERT', 'GUARANTEE', 'PACKING_LIST', 'OTHER'],
      default: 'OTHER'
    },
    file: { type: Schema.Types.ObjectId, ref: 'FileAsset' },
    name: String,
    mimeType: String,
    size: Number,
    /** Customer-facing reports travel with the dispatch; internal ones do not. */
    shareWithCustomer: { type: Boolean, default: false },
    number: String,
    productSerials: [{type:Schema.Types.ObjectId,ref:'ProductSerial'}],
    serialNumbers:[String],
    issuedAt: Date,
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    uploadedAt: Date,
    notes: String
  }],
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
  referenceType: { type: String, enum: ['Grn', 'WorkOrder', 'ProductionEntry', 'SalesReturn'] },
  referenceId: { type: Schema.Types.ObjectId, index: true },
  referenceNumber: String,
  /* Stage (IN_PROCESS) inspections: the routing operation they inspect (services/o2c/quality.js). */
  operationSeq: Number,
  operationName: String,
  /* A re-inspection after rework: the rework order whose result it is. */
  reworkOrder: { type: Schema.Types.ObjectId, ref: 'ReworkOrder', index: true },
  batchNo: String,
  date: { type: Date, default: Date.now },
  inspectedQty: Number,
  sampleSize: Number,
  acceptedQty: { type: Number, default: 0 },
  rejectedQty: { type: Number, default: 0 },
  reworkQty: { type: Number, default: 0 },
  /*
   * One row per parameter tested.
   *
   * `verdict` used to default to PASS, so a parameter nobody measured started
   * life as passed — and an inspection saved with half its rows untouched
   * reported a clean result. That is the one thing an inspection record exists
   * to prevent. Rows now start PENDING and `recorded` says whether anybody
   * actually took the reading.
   *
   * `kind` separates a measurement from a check. Insulation resistance has a
   * number and limits; a separate-source withstand either held for a minute or
   * it did not, and forcing that into `observed: 1` with limits [1,1] is the
   * kind of encoding nobody reading the record later can undo.
   */
  results: [{
    characteristic: String,
    kind: { type: String, enum: ['NUMERIC', 'CHECK'], default: 'NUMERIC' },
    method: String,
    unit: String,
    nominal: Number,
    lowerLimit: Number,
    upperLimit: Number,
    observed: Number,
    isCritical: { type: Boolean, default: false },
    recorded: { type: Boolean, default: false },
    verdict: { type: String, enum: ['PENDING', 'PASS', 'FAIL'], default: 'PENDING' },
    remarks: String
  }],
  verdict: { type: String, enum: ['PENDING', 'PASS', 'FAIL', 'PARTIAL'], default: 'PENDING', index: true },
  inspector: { type: Schema.Types.ObjectId, ref: 'User' },
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  attachments: attachmentRef(),
  remarks: String
}));

export const Ncr = model('Ncr', makeSchema({
  number: { type: String, unique: true, required: true },
  inspection: { type: Schema.Types.ObjectId, ref: 'Inspection' },
  item: { type: Schema.Types.ObjectId, ref: 'Item' },
  supplier: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder' },
  quantity: Number,
  severity: { type: String, enum: ['MINOR', 'MAJOR', 'CRITICAL'], default: 'MINOR' },
  defect: String,
  rootCause: String,
  containment: String,
  correctiveAction: String,
  preventiveAction: String,
  disposition: { type: String, enum: ['PENDING', 'REWORK', 'REJECT', 'USE_AS_IS', 'RETURN_TO_SUPPLIER'], default: 'PENDING' },
  owner: { type: Schema.Types.ObjectId, ref: 'User' },
  dueDate: Date,
  closedAt: Date,
  status: docStatusField('DRAFT'),
  attachments: attachmentRef()
}));

/**
 * Rework / rectification after a stage or final inspection failed (O2C-504).
 *
 * Raised automatically when an inspection on a work order is recorded FAIL (or PARTIAL with
 * quantity for rework or rejected). Production records what was done; that raises the
 * re-inspection; a passing re-inspection closes it, a failing one opens the next round.
 */
export const ReworkOrder = model('ReworkOrder', makeSchema({
  number: { type: String, unique: true, required: true },
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder', required: true, index: true },
  woNumber: String,
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  item: { type: Schema.Types.ObjectId, ref: 'Item' },
  stage: { type: String, enum: ['IN_PROCESS', 'FINAL'], required: true },
  operationSeq: Number,
  operationName: String,
  inspection: { type: Schema.Types.ObjectId, ref: 'Inspection', required: true, index: true },
  inspectionNumber: String,
  round: { type: Number, default: 1 },
  previous: { type: Schema.Types.ObjectId, ref: 'ReworkOrder' },
  quantity: Number,
  defects: [{ _id: false, characteristic: String, observed: Number, remarks: String }],
  instructions: String,
  status: { type: String, enum: ['OPEN', 'IN_PROGRESS', 'AWAITING_REINSPECTION', 'CLOSED', 'CANCELLED'], default: 'OPEN', index: true },
  startedBy: { type: Schema.Types.ObjectId, ref: 'User' }, startedAt: Date,
  actionTaken: String, rootCause: String,
  doneBy: { type: Schema.Types.ObjectId, ref: 'User' }, doneByName: String, doneAt: Date,
  reinspection: { type: Schema.Types.ObjectId, ref: 'Inspection' },
  reinspectionNumber: String,
  closedAt: Date, closeNote: String,
  cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' }, cancelReason: String,
  /* When rework does not go ahead: scrapped, or accepted as is (quality's concession). */
  disposition: { type: String, enum: ['SCRAP', 'USE_AS_IS'] },
  history: [{ _id: false, event: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String, at: Date, note: String }],
}));
