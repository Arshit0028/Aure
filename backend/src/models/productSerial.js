import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';
const ref = (name, extra = {}) => ({ type: mongoose.Schema.Types.ObjectId, ref: name, ...extra });
const schema = makeSchema({
  number: { type: String, required: true, unique: true, immutable: true },
  plant: ref('Plant', { required: true, index: true, immutable: true }),
  salesOrder: ref('SalesOrder', { required: true, index: true, immutable: true }),
  salesOrderLine: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  item: ref('Item', { required: true, immutable: true }),
  customer: ref('Customer', { required: true, immutable: true }),
  ordinal: { type: Number, required: true, immutable: true },
  productName: String, salesOrderNumber: String,
  numberingVersion: Number, serialPrefix: String, orderSequence: Number,
  previousNumber: String, renumberedAt: Date,
  workOrder: ref('WorkOrder', { index: true }), shipment: ref('Shipment', { index: true }),
  state: { type: String, enum: ['ALLOCATED','ASSIGNED','SHIPPED','VOID'], default: 'ALLOCATED', index: true },
  assignedAt: Date, assignedBy: ref('User'), shippedAt: Date,
  voidedAt: Date, voidReason: String, warrantyReminderAt: Date,
  historicalEvidence: String,
});
schema.index({ salesOrder: 1, salesOrderLine: 1, ordinal: 1 }, { unique: true });
schema.index({ salesOrder: 1, state: 1, salesOrderLine: 1 });
schema.index({salesOrder:1,orderSequence:1},{unique:true,partialFilterExpression:{numberingVersion:2}});
schema.index({previousNumber:1},{sparse:true});
export const ProductSerial = model('ProductSerial', schema);
