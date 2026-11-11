import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

/**
 * A document transmittal — documents one department sends the other on an order inquiry or a sales
 * order, and the receiving department's answer on each: Accepted, Not accepted or On hold, with a
 * remark and the history of every answer.
 *
 *   SALES → DESIGN   the customer's enquiry, specification, PO… (sent when the record goes to Design,
 *                    or any time after); Design accepts what it can design from
 *   DESIGN → SALES   drawings, GTP, datasheets for Sales; a customer-approval round is a transmittal
 *                    too, answered with the customer's decision
 *
 * The documents themselves stay where they are (BusinessDocument, versioned); a transmittal points at
 * the exact versions sent. A newer version goes in a new transmittal.
 */

export const TRANSMITTAL_SIDES = ['SALES', 'DESIGN'];
export const TRANSMITTAL_PURPOSES = ['INPUTS', 'FOR_REVIEW', 'CUSTOMER_APPROVAL', 'RELEASE'];
export const ITEM_STATUSES = ['PENDING', 'ACCEPTED', 'NOT_ACCEPTED', 'ON_HOLD'];

const answer = new Schema({
  status: { type: String, enum: ITEM_STATUSES, required: true },
  remark: { type: String, maxlength: 1000 },
  by: oid('User'), byName: String, at: { type: Date, default: Date.now },
}, { _id: false });

const itemSchema = new Schema({
  doc: { ...oid('BusinessDocument'), required: true },
  docType: String,
  title: String,
  version: Number,
  fileName: String,
  status: { type: String, enum: ITEM_STATUSES, default: 'PENDING' },
  remark: { type: String, maxlength: 1000 },
  reviewedBy: oid('User'), reviewedByName: String, reviewedAt: Date,
  history: { type: [answer], default: [] },
}, { _id: true });

const transmittalSchema = makeSchema({
  number: { type: String, required: true, unique: true },
  entityType: { type: String, enum: ['OrderInquiry', 'SalesOrder'], required: true },
  entityId: { type: Schema.Types.ObjectId, required: true },
  entityNumber: String,
  from: { type: String, enum: TRANSMITTAL_SIDES, required: true },
  to: { type: String, enum: TRANSMITTAL_SIDES, required: true },
  purpose: { type: String, enum: TRANSMITTAL_PURPOSES, default: 'FOR_REVIEW' },
  /** For a customer-approval transmittal: the design work's round number. */
  round: Number,
  note: { type: String, maxlength: 2000 },
  sentBy: oid('User'), sentByName: String, sentAt: { type: Date, default: Date.now },
  items: { type: [itemSchema], default: [] },
  /** OPEN while any document is pending or on hold; CLOSED once every one is answered. */
  status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN', index: true },
});
transmittalSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
transmittalSchema.index({ to: 1, status: 1, createdAt: -1 });

export const DocumentTransmittal = model('DocumentTransmittal', transmittalSchema);
export default DocumentTransmittal;
