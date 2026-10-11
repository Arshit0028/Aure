import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField } from './base.js';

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
  attachments: attachmentRef()
}));
