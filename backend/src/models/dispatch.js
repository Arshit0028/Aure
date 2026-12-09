import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, approvalStateField } from './base.js';

const { Schema } = mongoose;

export const Shipment = model('Shipment', makeSchema({
  number: { type: String, unique: true, required: true },
  deliveryChallans: [{ type: Schema.Types.ObjectId, ref: 'DeliveryChallan' }],
  customer: { type: Schema.Types.ObjectId, ref: 'Customer' },
  date: { type: Date, default: Date.now },
  transporter: String,
  vehicleNumber: String,
  driverName: String,
  driverPhone: String,
  lrNumber: String,
  freightCost: { type: Number, default: 0 },
  packages: [{ packageNo: String, weightKg: Number, dimensions: String, contents: String }],
  checklist: [{ label: String, done: { type: Boolean, default: false }, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date }],
  dispatchedAt: Date,
  deliveredAt: Date,
  acknowledgement: { name: String, at: Date, remarks: String },
  status: docStatusField('DRAFT'),
  attachments: attachmentRef(),

  /* ---- Sales-order dispatch (services/soDispatch.js). Additive: the older
     single-work-order shipments keep reading the fields above. ----
     Lifecycle on `status`: DRAFT (planned) → PENDING_APPROVAL → APPROVED →
     POSTED (left the gate; stock issued from FG) → COMPLETED (delivered).
     CANCELLED only before POSTED; REJECTED by an approver. */
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  salesOrderNumber: String,
  productSerials: [{ type: Schema.Types.ObjectId, ref: 'ProductSerial' }],
  serialRequiresGateOut: Boolean,
  serialSelectionLockedAt: Date,
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder', index: true },
  workOrderNumber: String,
  plant: { type: Schema.Types.ObjectId, ref: 'Plant', index: true },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  lines: [{
    salesOrderLine: { type: Schema.Types.ObjectId, required: true },
    item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
    sku: String,
    name: String,
    uom: String,
    quantity: { type: Number, required: true, min: 0 },
    /* Which work orders' released output this quantity is, so each work
       order's dispatched figure is exact rather than inferred. */
    allocations: [{ workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder' }, workOrderNumber: String, quantity: Number }],
  }],
  plannedDate: Date,
  mode: { type: String, enum: ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'] },
  lrDate: Date,
  ewayBillNumber: String,
  ewayExemptReason: String,
  remarks: String,
  approval: approvalStateField(),
  /* A client key per "Plan dispatch" click: the second identical POST returns the first shipment. */
  requestKey: { type: String },
  postedAt: Date,
  dispatchedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  dispatchedByName: String,
  stockMovements: [{ type: Schema.Types.ObjectId, ref: 'StockLedgerEntry' }],
  transitStatus: { type: String, enum: ['NOT_STARTED', 'IN_TRANSIT', 'DELAYED', 'AT_DESTINATION', 'DELIVERED'], default: 'NOT_STARTED' },
  tracking: [{
    status: String, location: String, note: String, at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String,
  }],
  documents: [{
    file: { type: Schema.Types.ObjectId, ref: 'FileAsset' }, kind: { type: String, enum: ['LR', 'EWAY_BILL', 'INVOICE', 'PACKING_LIST', 'PDI', 'POD', 'PHOTO', 'OTHER'], default: 'OTHER' },
    name: String, at: { type: Date, default: Date.now }, by: { type: Schema.Types.ObjectId, ref: 'User' },
  }],
  cancelledAt: Date,
  cancelReason: String,

  /* ---- Order-to-cash control points (services/o2c/logistics.js) ----
     O2C-505 packing, O2C-601 dispatch clearance, O2C-602 delivery challan and
     outward gate pass (numbered when the shipment is posted), O2C-604 gate-out. */
  packing: {
    packingListNo: String, note: String,
    by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String, at: Date,
  },
  clearance: {
    status: { type: String, enum: ['CLEARED'] },
    checks: [{ _id: false, key: String, label: String, result: { type: String, enum: ['OK', 'NOT_OK', 'NA'] }, remark: String, auto: Boolean }],
    note: String,
    by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String, at: Date,
  },
  challanNumber: { type: String, index: true },
  gatePass: { number: String, at: Date },
  gateOut: {
    at: Date, vehicleNumber: String, remarks: String,
    by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String,
  },
  /* Written by the invoicing service when Finance raises the tax invoice for this shipment. */
  salesInvoice: { type: Schema.Types.ObjectId, ref: 'SalesInvoice' },
  salesInvoiceNumber: String,
  /* Round 122: the mail telling the customer the goods were delivered — sent when the delivery is
     confirmed, or later with "Send delivery mail". SKIPPED / FAILED say why, so it can be sent. */
  deliveryMail: {
    status: { type: String, enum: ['SENT', 'SKIPPED', 'FAILED'] },
    reason: String, auto: Boolean, at: Date, to: [String],
    emailLog: { type: Schema.Types.ObjectId, ref: 'EmailLog' },
    by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String,
  },

  /* ---- Step reminders (services/shipmentProcess.js, round 109) ----
     The step the shipment is waiting on, how many reminders went for it and when the next may
     go; claimed with one conditional update so two processes never send the same reminder. */
  stepReminder: {
    step: String, count: Number, lastAt: Date, nextAt: Date,
  },
  /* Every reminder sent — when, for which step, after how long, to how many, escalated or not. */
  reminderLog: [{
    _id: false, at: Date, step: String, label: String, waitedHours: Number, recipients: Number, escalated: Boolean,
    kind: { type: String, enum: ['AUTO', 'MANUAL'], default: 'AUTO' }, byName: String,
  }],
}));

Shipment.schema.index({ requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string' } } });
Shipment.schema.index({ salesOrder: 1, status: 1 });
